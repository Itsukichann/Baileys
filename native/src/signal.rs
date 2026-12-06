//! R-4: Signal protocol (Double Ratchet + Sender Keys) and LID mapping,
//! backed by `wacore-libsignal` 0.7.0 (MIT, whatsapp-rust workspace) —
//! adopted after a wire-interop spike proved bidirectional compatibility
//! with Baileys' JS `libsignal` 6.x (see IMPLEMENTATION_LOG.md Phase 5).
//! The official signalapp libsignal is NOT used (AGPL-3.0, incompatible
//! records — design §10).
//!
//! State lives inside the ConnectionCore (B2). Every op crosses the
//! bridge once with a JSON header buffer + one raw data buffer (B1) and
//! answers with the same envelope shape. Nothing in this module logs
//! (§11 / GHSA-26m9-5cgg-jg63: no session key material in logs, ever —
//! this module contains no logging calls at all).
//!
//! Persistence is TS batch write-back (B3, §12: the TS store stays the
//! portable source of truth): ops mutate in-core state and record the
//! touched keys; `export` renders the pending batch in Baileys store
//! formats (session = libsignal v1 record JSON, sender-key =
//! SenderKeyStateStructure[], identity-key = raw bytes, pre-key
//! deletions = null, lid-mapping = pn->lid strings) and `ack` clears
//! it. Session records cross the boundary through wacore-libsignal's
//! `legacy-session-interop` layer, which models exactly the v1 layout
//! Baileys' JS libsignal persists.

use async_trait::async_trait;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use bytes::Bytes;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use wacore_libsignal::protocol::error::Result as SResult;
use wacore_libsignal::protocol::*;

fn err<T>(msg: impl Into<String>) -> Result<T, String> {
    Err(msg.into())
}

fn b64(bytes: &[u8]) -> String {
    B64.encode(bytes)
}

fn unb64(value: &Value, what: &str) -> Result<Vec<u8>, String> {
    let s = value
        .as_str()
        .ok_or_else(|| format!("SIGNAL_BAD_INPUT: {what} must be a base64 string"))?;
    B64.decode(s)
        .map_err(|_| format!("SIGNAL_BAD_INPUT: {what} is not valid base64"))
}

fn req_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a str, String> {
    obj.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("SIGNAL_BAD_INPUT: missing string field {key}"))
}

fn req_u32(obj: &Map<String, Value>, key: &str) -> Result<u32, String> {
    obj.get(key)
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .ok_or_else(|| format!("SIGNAL_BAD_INPUT: missing numeric field {key}"))
}

fn key_pair_from_json(v: &Value, what: &str) -> Result<KeyPair, String> {
    let obj = v
        .as_object()
        .ok_or_else(|| format!("SIGNAL_BAD_INPUT: {what} must be an object"))?;
    let public = PublicKey::deserialize(&unb64(
        obj.get("publicKey").ok_or("SIGNAL_BAD_INPUT: publicKey")?,
        what,
    )?)
    .map_err(|e| format!("SIGNAL_BAD_KEY: {what}: {e}"))?;
    let private = PrivateKey::deserialize(&unb64(
        obj.get("privateKey").ok_or("SIGNAL_BAD_INPUT: privateKey")?,
        what,
    )?)
    .map_err(|e| format!("SIGNAL_BAD_KEY: {what}: {e}"))?;
    Ok(KeyPair::new(public, private))
}

fn address_from_json(v: &Value) -> Result<ProtocolAddress, String> {
    let obj = v
        .as_object()
        .ok_or_else(|| "SIGNAL_BAD_INPUT: address must be an object".to_string())?;
    let name = req_str(obj, "name")?;
    let device = req_u32(obj, "device")?;
    Ok(ProtocolAddress::new(name, device.into()))
}

fn addr_string(address: &ProtocolAddress) -> String {
    format!("{}.{}", address.name(), u32::from(address.device_id()))
}

// ---------------------------------------------------------------------------
// Stores (wacore traits over in-core maps; each records its touched keys
// so `export` can render exactly the pending mutation batch, B3).
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct IdStore {
    pair: IdentityKeyPair,
    registration_id: u32,
    identities: HashMap<ProtocolAddress, IdentityKey>,
    touched: HashSet<String>,
}

#[async_trait]
impl IdentityKeyStore for IdStore {
    async fn get_identity_key_pair(&self) -> SResult<IdentityKeyPair> {
        Ok(self.pair.clone())
    }
    async fn get_local_registration_id(&self) -> SResult<u32> {
        Ok(self.registration_id)
    }
    async fn save_identity(
        &mut self,
        address: &ProtocolAddress,
        identity: &IdentityKey,
    ) -> SResult<IdentityChange> {
        let changed = self.identities.get(address).is_some_and(|prev| prev != identity);
        self.identities.insert(address.clone(), *identity);
        self.touched.insert(addr_string(address));
        Ok(IdentityChange::from_changed(changed))
    }
    async fn is_trusted_identity(
        &self,
        _: &ProtocolAddress,
        _: &IdentityKey,
        _: Direction,
    ) -> SResult<bool> {
        Ok(true) // TOFU, exactly as Baileys' signalStorage
    }
    async fn get_identity(&self, address: &ProtocolAddress) -> SResult<Option<IdentityKey>> {
        Ok(self.identities.get(address).cloned())
    }
}

#[derive(Default)]
struct PreKeyStoreImpl {
    keys: HashMap<u32, PreKeyRecord>,
    consumed: HashSet<u32>,
}

#[async_trait]
impl PreKeyStore for PreKeyStoreImpl {
    async fn get_pre_key(&self, id: PreKeyId) -> SResult<PreKeyRecord> {
        self.keys
            .get(&u32::from(id))
            .cloned()
            .ok_or(SignalProtocolError::InvalidPreKeyId)
    }
    async fn save_pre_key(&mut self, id: PreKeyId, record: &PreKeyRecord) -> SResult<()> {
        self.keys.insert(u32::from(id), record.clone());
        Ok(())
    }
    async fn remove_pre_key(&mut self, id: PreKeyId) -> SResult<()> {
        let id = u32::from(id);
        self.keys.remove(&id);
        self.consumed.insert(id);
        Ok(())
    }
}

#[derive(Default)]
struct SignedPreKeyStoreImpl {
    keys: HashMap<u32, SignedPreKeyRecord>,
}

#[async_trait]
impl SignedPreKeyStore for SignedPreKeyStoreImpl {
    async fn get_signed_pre_key(&self, id: SignedPreKeyId) -> SResult<SignedPreKeyRecord> {
        self.keys
            .get(&u32::from(id))
            .cloned()
            .ok_or(SignalProtocolError::InvalidSignedPreKeyId)
    }
    async fn save_signed_pre_key(
        &mut self,
        id: SignedPreKeyId,
        record: &SignedPreKeyRecord,
    ) -> SResult<()> {
        self.keys.insert(u32::from(id), record.clone());
        Ok(())
    }
}

#[derive(Default)]
struct SessionStoreImpl {
    sessions: HashMap<ProtocolAddress, SessionRecord>,
    touched: HashSet<String>,
}

#[async_trait]
impl SessionStore for SessionStoreImpl {
    async fn load_session(&self, address: &ProtocolAddress) -> SResult<Option<SessionRecord>> {
        Ok(self.sessions.get(address).cloned())
    }
    async fn has_session(&self, address: &ProtocolAddress) -> SResult<bool> {
        Ok(self.sessions.contains_key(address))
    }
    async fn store_session(
        &mut self,
        address: &ProtocolAddress,
        record: SessionRecord,
    ) -> SResult<()> {
        self.sessions.insert(address.clone(), record);
        self.touched.insert(addr_string(address));
        Ok(())
    }
}

/// Sender keys are keyed internally by the Baileys store id
/// (`group::user::device`, SenderKeyName::toString in src/Signal/Group)
/// so mutation batches name exactly what the TS store names.
#[derive(Default)]
struct SenderKeyStoreImpl {
    records: HashMap<String, SenderKeyRecord>,
    touched: HashSet<String>,
}

fn baileys_sender_name(name: &SenderKeyName) -> String {
    let sender = name.sender_id(); // "user.device"
    match sender.rsplit_once('.') {
        Some((user, device)) => format!("{}::{user}::{device}", name.group_id()),
        None => format!("{}::{sender}::0", name.group_id()),
    }
}

#[async_trait]
impl SenderKeyStore for SenderKeyStoreImpl {
    async fn store_sender_key(
        &mut self,
        name: &SenderKeyName,
        record: SenderKeyRecord,
    ) -> SResult<()> {
        let key = baileys_sender_name(name);
        self.records.insert(key.clone(), record);
        self.touched.insert(key);
        Ok(())
    }
    async fn load_sender_key(&self, name: &SenderKeyName) -> SResult<Option<SenderKeyRecord>> {
        Ok(self.records.get(&baileys_sender_name(name)).cloned())
    }
}

// ---------------------------------------------------------------------------
// LID cache: hard-bounded, no timers (issue #2090's TTL-per-entry caches
// are the anti-pattern). FIFO eviction at `lid_max` entries.
// ---------------------------------------------------------------------------

pub const LID_CACHE_DEFAULT_MAX: usize = 10_000;

#[derive(Default)]
struct LidCache {
    pn_to_lid: HashMap<String, String>,
    lid_to_pn: HashMap<String, String>,
    order: VecDeque<String>,
    touched: HashMap<String, Option<String>>,
    max: usize,
}

impl LidCache {
    fn learn(&mut self, pn_user: &str, lid_user: &str) {
        if let Some(old_lid) = self.pn_to_lid.get(pn_user).cloned() {
            if old_lid == lid_user {
                return;
            }
            self.lid_to_pn.remove(&old_lid);
        }
        if self.lid_to_pn.get(lid_user).is_some_and(|p| p != pn_user) {
            let old_pn = self.lid_to_pn.get(lid_user).cloned().expect("checked");
            self.pn_to_lid.remove(&old_pn);
            self.order.retain(|p| p != &old_pn);
        }
        let is_new = !self.pn_to_lid.contains_key(pn_user);
        self.pn_to_lid.insert(pn_user.to_string(), lid_user.to_string());
        self.lid_to_pn.insert(lid_user.to_string(), pn_user.to_string());
        if is_new {
            self.order.push_back(pn_user.to_string());
        }
        self.touched
            .insert(pn_user.to_string(), Some(lid_user.to_string()));
        while self.pn_to_lid.len() > self.max {
            match self.order.pop_front() {
                Some(evicted) => {
                    if let Some(lid) = self.pn_to_lid.remove(&evicted) {
                        self.lid_to_pn.remove(&lid);
                    }
                }
                None => break,
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Signal state held by the ConnectionCore.
// ---------------------------------------------------------------------------

pub struct SignalState {
    id_store: Option<IdStore>,
    prekeys: PreKeyStoreImpl,
    signed_prekeys: SignedPreKeyStoreImpl,
    sessions: SessionStoreImpl,
    sender_keys: SenderKeyStoreImpl,
    lid: LidCache,
}

impl SignalState {
    pub fn new() -> Self {
        let lid_max = std::env::var("BAILEYS_HYBRID_SIGNAL_LID_MAX")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|&v| v >= 1)
            .unwrap_or(LID_CACHE_DEFAULT_MAX);
        Self {
            id_store: None,
            prekeys: PreKeyStoreImpl::default(),
            signed_prekeys: SignedPreKeyStoreImpl::default(),
            sessions: SessionStoreImpl::default(),
            sender_keys: SenderKeyStoreImpl::default(),
            lid: LidCache {
                max: lid_max,
                ..Default::default()
            },
        }
    }

    fn id_store_mut(&mut self) -> Result<&mut IdStore, String> {
        self.id_store
            .as_mut()
            .ok_or_else(|| "SIGNAL_NOT_BOOTSTRAPPED: call bootstrap first".to_string())
    }

    fn rng() -> rand::rngs::StdRng {
        rand::make_rng::<rand::rngs::StdRng>()
    }
}

// ---------------------------------------------------------------------------
// v1 session record <-> legacy interop model <-> JSON (Baileys store shape)
// ---------------------------------------------------------------------------

fn legacy_from_v1_json(v: &Value) -> Result<LegacySessionRecordV1, String> {
    let root = v
        .as_object()
        .ok_or("SIGNAL_BAD_INPUT: session record must be an object")?;
    let sessions_obj = root
        .get("_sessions")
        .and_then(Value::as_object)
        .ok_or("SIGNAL_BAD_INPUT: session record missing _sessions")?;
    let mut indexed = Vec::new();
    for (key_b64, entry) in sessions_obj {
        let entry = entry
            .as_object()
            .ok_or("SIGNAL_BAD_INPUT: session entry must be an object")?;
        let ratchet = entry
            .get("currentRatchet")
            .and_then(Value::as_object)
            .ok_or("SIGNAL_BAD_INPUT: missing currentRatchet")?;
        let kp = ratchet
            .get("ephemeralKeyPair")
            .and_then(Value::as_object)
            .ok_or("SIGNAL_BAD_INPUT: missing ephemeralKeyPair")?;
        let index = entry
            .get("indexInfo")
            .and_then(Value::as_object)
            .ok_or("SIGNAL_BAD_INPUT: missing indexInfo")?;
        let mut chains = Vec::new();
        if let Some(chains_obj) = entry.get("_chains").and_then(Value::as_object) {
            for (chain_key_b64, c) in chains_obj {
                let c = c
                    .as_object()
                    .ok_or("SIGNAL_BAD_INPUT: chain must be an object")?;
                let ck = c
                    .get("chainKey")
                    .and_then(Value::as_object)
                    .ok_or("SIGNAL_BAD_INPUT: missing chainKey")?;
                let counter = ck
                    .get("counter")
                    .and_then(Value::as_i64)
                    .ok_or("SIGNAL_BAD_INPUT: missing chain counter")?;
                let key = match ck.get("key") {
                    Some(Value::Null) | None => None,
                    Some(v) => Some(Bytes::from(unb64(v, "chain key")?)),
                };
                let mut message_keys: Vec<(u32, Vec<u8>)> = Vec::new();
                if let Some(mk) = c.get("messageKeys").and_then(Value::as_object) {
                    for (idx, seed) in mk {
                        let idx: u32 = idx
                            .parse()
                            .map_err(|_| "SIGNAL_BAD_INPUT: bad message key index".to_string())?;
                        message_keys.push((idx, unb64(seed, "message key seed")?));
                    }
                }
                message_keys.sort_by_key(|(i, _)| *i);
                chains.push(LegacySessionChainV1 {
                    ratchet_key: Bytes::from(unb64(&Value::String(chain_key_b64.clone()), "chain id")?),
                    role: LegacySessionChainRoleV1::try_from(req_u32(c, "chainType")?)
                        .map_err(|e| format!("SIGNAL_BAD_INPUT: {e}"))?,
                    chain_key: LegacySessionChainKeyV1 {
                        counter: LegacySessionChainCounterV1::new(counter)
                            .map_err(|e| format!("SIGNAL_BAD_INPUT: {e}"))?,
                        key,
                    },
                    message_keys: message_keys
                        .into_iter()
                        .map(|(index, seed)| LegacySessionMessageKeyV1 {
                            index,
                            seed: Bytes::from(seed),
                        })
                        .collect(),
                });
            }
        }
        let pending_pre_key = match entry.get("pendingPreKey") {
            Some(Value::Object(p)) => Some(LegacySessionPendingPreKeyV1 {
                pre_key_id: p.get("preKeyId").and_then(Value::as_u64).map(|v| v as u32),
                signed_pre_key_id: req_u32(p, "signedPreKeyId")?,
                base_key: Bytes::from(unb64(
                    p.get("baseKey").ok_or("SIGNAL_BAD_INPUT: pendingPreKey.baseKey")?,
                    "pending base key",
                )?),
            }),
            _ => None,
        };
        indexed.push(LegacyIndexedSessionV1 {
            index_key: Bytes::from(B64.decode(key_b64).map_err(|_| "SIGNAL_BAD_INPUT: bad session index key")?),
            session: LegacySessionV1 {
                registration_id: req_u32(entry, "registrationId")?,
                ratchet: LegacySessionRatchetV1 {
                    key_pair: LegacySessionKeyPairV1 {
                        public: Bytes::from(unb64(
                            kp.get("pubKey").ok_or("SIGNAL_BAD_INPUT: pubKey")?,
                            "ratchet pub",
                        )?),
                        private: Bytes::from(unb64(
                            kp.get("privKey").ok_or("SIGNAL_BAD_INPUT: privKey")?,
                            "ratchet priv",
                        )?),
                    },
                    last_remote_ephemeral_key: Bytes::from(unb64(
                        ratchet.get("lastRemoteEphemeralKey").ok_or("SIGNAL_BAD_INPUT")?,
                        "last remote ephemeral",
                    )?),
                    previous_counter: ratchet
                        .get("previousCounter")
                        .and_then(Value::as_i64)
                        .ok_or("SIGNAL_BAD_INPUT: missing previousCounter")?,
                    root_key: Bytes::from(unb64(
                        ratchet.get("rootKey").ok_or("SIGNAL_BAD_INPUT")?,
                        "root key",
                    )?),
                },
                index: LegacySessionIndexV1 {
                    base_key: Bytes::from(unb64(
                        index.get("baseKey").ok_or("SIGNAL_BAD_INPUT")?,
                        "base key",
                    )?),
                    base_key_role: LegacySessionBaseKeyRoleV1::try_from(req_u32(index, "baseKeyType")?)
                        .map_err(|e| format!("SIGNAL_BAD_INPUT: {e}"))?,
                    disposition: LegacySessionDispositionV1::from_closed_timestamp(
                        index
                            .get("closed")
                            .and_then(Value::as_i64)
                            .ok_or("SIGNAL_BAD_INPUT: missing closed")?,
                    )
                    .map_err(|e| format!("SIGNAL_BAD_INPUT: {e}"))?,
                    used_at_ms: index.get("used").and_then(Value::as_u64).unwrap_or(0),
                    created_at_ms: index.get("created").and_then(Value::as_u64).unwrap_or(0),
                    remote_identity_key: Bytes::from(unb64(
                        index.get("remoteIdentityKey").ok_or("SIGNAL_BAD_INPUT")?,
                        "remote identity",
                    )?),
                },
                chains,
                pending_pre_key,
            },
        });
    }
    LegacySessionRecordV1::from_indexed_sessions(indexed)
        .map_err(|e| format!("SIGNAL_BAD_RECORD: {e}"))
}

fn v1_json_from_legacy(record: LegacySessionRecordV1) -> Value {
    let mut sessions = Map::new();
    for indexed in record.into_indexed_sessions() {
        let s = indexed.session;
        let mut chains = Map::new();
        for chain in &s.chains {
            let mut message_keys = Map::new();
            for mk in &chain.message_keys {
                message_keys.insert(mk.index.to_string(), Value::String(b64(&mk.seed)));
            }
            chains.insert(
                b64(&chain.ratchet_key),
                json!({
                    "chainKey": {
                        "counter": chain.chain_key.counter.value(),
                        "key": chain.chain_key.key.as_ref().map(|k| b64(k)),
                    },
                    "chainType": match chain.role {
                        LegacySessionChainRoleV1::Sending => 1,
                        LegacySessionChainRoleV1::Receiving => 2,
                    },
                    "messageKeys": message_keys,
                }),
            );
        }
        let mut entry = json!({
            "registrationId": s.registration_id,
            "currentRatchet": {
                "ephemeralKeyPair": {
                    "pubKey": b64(&s.ratchet.key_pair.public),
                    "privKey": b64(&s.ratchet.key_pair.private),
                },
                "lastRemoteEphemeralKey": b64(&s.ratchet.last_remote_ephemeral_key),
                "previousCounter": s.ratchet.previous_counter,
                "rootKey": b64(&s.ratchet.root_key),
            },
            "indexInfo": {
                "baseKey": b64(&s.index.base_key),
                "baseKeyType": match s.index.base_key_role {
                    LegacySessionBaseKeyRoleV1::Local => 1,
                    LegacySessionBaseKeyRoleV1::Remote => 2,
                },
                "closed": s.index.disposition.closed_timestamp(),
                "used": s.index.used_at_ms,
                "created": s.index.created_at_ms,
                "remoteIdentityKey": b64(&s.index.remote_identity_key),
            },
            "_chains": chains,
        });
        if let Some(p) = &s.pending_pre_key {
            entry["pendingPreKey"] = json!({
                "preKeyId": p.pre_key_id,
                "signedPreKeyId": p.signed_pre_key_id,
                "baseKey": b64(&p.base_key),
            });
        }
        sessions.insert(b64(&indexed.index_key), entry);
    }
    json!({ "_sessions": sessions, "version": "v1" })
}

// ---------------------------------------------------------------------------
// Sender-key record <-> Baileys SenderKeyStateStructure[] (base64 in JSON)
// ---------------------------------------------------------------------------

// Sender-key records cross the bridge in the TS store's structure
// shape. The conversion goes through SenderKeyRecord::serialize() /
// deserialize() plus a minimal protobuf wire walk of
// SenderKeyRecordStructure — deliberately NOT into_components():
// into_components() fast-forwards the sender chain to the counter-lease
// ceiling (a wacore persistence optimisation), which would export a
// chain iteration far ahead of the next message and make TS peers
// reject subsequent messages as "old counter". serialize() preserves
// the true next iteration (the lease ceiling rides along as a skipped
// local field). Ruling recorded in IMPLEMENTATION_LOG (Phase 5).
fn pb_varint(buf: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut result: u64 = 0;
    let mut shift = 0u32;
    loop {
        let byte = *buf.get(*pos).ok_or("SIGNAL_SENDERKEY_WIRE: truncated varint")?;
        *pos += 1;
        result |= ((byte & 0x7f) as u64) << shift;
        if byte & 0x80 == 0 {
            return Ok(result);
        }
        shift += 7;
        if shift > 63 {
            return Err("SIGNAL_SENDERKEY_WIRE: varint too long".into());
        }
    }
}

fn pb_bytes<'a>(buf: &'a [u8], pos: &mut usize) -> Result<&'a [u8], String> {
    let len = pb_varint(buf, pos)? as usize;
    let end = pos.checked_add(len).ok_or("SIGNAL_SENDERKEY_WIRE: overflow")?;
    let slice = buf.get(*pos..end).ok_or("SIGNAL_SENDERKEY_WIRE: truncated bytes")?;
    *pos = end;
    Ok(slice)
}

fn pb_skip(buf: &[u8], pos: &mut usize, wire: u64) -> Result<(), String> {
    match wire {
        0 => {
            pb_varint(buf, pos)?;
        }
        1 => {
            *pos = pos.checked_add(8).ok_or("SIGNAL_SENDERKEY_WIRE: overflow")?;
            if *pos > buf.len() {
                return Err("SIGNAL_SENDERKEY_WIRE: truncated fixed64".into());
            }
        }
        2 => {
            pb_bytes(buf, pos)?;
        }
        5 => {
            *pos = pos.checked_add(4).ok_or("SIGNAL_SENDERKEY_WIRE: overflow")?;
            if *pos > buf.len() {
                return Err("SIGNAL_SENDERKEY_WIRE: truncated fixed32".into());
            }
        }
        _ => return Err(format!("SIGNAL_SENDERKEY_WIRE: bad wire type {wire}")),
    }
    Ok(())
}

/// (field, wire, payload) triples; payload is the raw field body.
fn pb_fields(buf: &[u8]) -> Result<Vec<(u64, u64, &[u8])>, String> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < buf.len() {
        let tag = pb_varint(buf, &mut pos)?;
        let (field, wire) = (tag >> 3, tag & 7);
        if wire == 2 {
            let bytes = pb_bytes(buf, &mut pos)?;
            out.push((field, wire, bytes));
        } else {
            let start = pos;
            pb_skip(buf, &mut pos, wire)?;
            out.push((field, wire, &buf[start..pos]));
        }
    }
    Ok(out)
}

fn pb_varint_value(payload: &[u8]) -> Result<u64, String> {
    let mut pos = 0usize;
    pb_varint(payload, &mut pos)
}

fn sender_state_wire_to_json(bytes: &[u8]) -> Result<Value, String> {
    let mut key_id = 0u64;
    let (mut chain_iter, mut chain_seed) = (0u64, Vec::new());
    let (mut sign_pub, mut sign_priv) = (Vec::new(), None);
    let mut message_keys = Vec::new();
    for (field, wire, payload) in pb_fields(bytes)? {
        match (field, wire) {
            (1, 0) => key_id = pb_varint_value(payload)?,
            (2, 2) => {
                for (f2, w2, p2) in pb_fields(payload)? {
                    match (f2, w2) {
                        (1, 0) => chain_iter = pb_varint_value(p2)?,
                        (2, 2) => chain_seed = p2.to_vec(),
                        _ => {}
                    }
                }
            }
            (3, 2) => {
                for (f2, w2, p2) in pb_fields(payload)? {
                    match (f2, w2) {
                        (1, 2) => sign_pub = p2.to_vec(),
                        (2, 2) => sign_priv = Some(p2.to_vec()),
                        _ => {}
                    }
                }
            }
            (4, 2) => {
                let (mut iter, mut seed) = (0u64, Vec::new());
                for (f2, w2, p2) in pb_fields(payload)? {
                    match (f2, w2) {
                        (1, 0) => iter = pb_varint_value(p2)?,
                        (2, 2) => seed = p2.to_vec(),
                        _ => {}
                    }
                }
                message_keys.push(json!({ "iteration": iter, "seed": b64(&seed) }));
            }
            _ => {}
        }
    }
    let mut signing = json!({ "public": b64(&sign_pub) });
    if let Some(priv_key) = sign_priv {
        signing["private"] = json!(b64(&priv_key));
    }
    Ok(json!({
        "senderKeyId": key_id,
        "senderChainKey": { "iteration": chain_iter, "seed": b64(&chain_seed) },
        "senderSigningKey": signing,
        "senderMessageKeys": message_keys,
    }))
}

fn structures_from_sender_record(record: &SenderKeyRecord) -> Result<Value, String> {
    let bytes = record.serialize().map_err(|e| format!("SIGNAL_SENDERKEY_EXPORT: {e}"))?;
    let mut states = Vec::new();
    for (field, wire, payload) in pb_fields(&bytes)? {
        if field == 1 && wire == 2 {
            states.push(sender_state_wire_to_json(payload)?);
        }
    }
    Ok(Value::Array(states))
}

fn pb_push_varint(out: &mut Vec<u8>, value: u64) {
    let mut v = value;
    loop {
        let byte = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}

fn pb_push_bytes(out: &mut Vec<u8>, field: u64, bytes: &[u8]) {
    pb_push_varint(out, (field << 3) | 2);
    pb_push_varint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

fn pb_push_u32(out: &mut Vec<u8>, field: u64, value: u64) {
    pb_push_varint(out, field << 3);
    pb_push_varint(out, value);
}

fn sender_state_json_to_wire(structure: &Value) -> Result<Vec<u8>, String> {
    let mut state = Vec::new();
    pb_push_u32(&mut state, 1, structure["senderKeyId"].as_u64().unwrap_or(0));
    let chain = &structure["senderChainKey"];
    let mut chain_bytes = Vec::new();
    pb_push_u32(&mut chain_bytes, 1, chain["iteration"].as_u64().unwrap_or(0));
    pb_push_bytes(&mut chain_bytes, 2, &unb64(&chain["seed"], "sender chain seed")?);
    pb_push_bytes(&mut state, 2, &chain_bytes);
    let signing = &structure["senderSigningKey"];
    let mut signing_bytes = Vec::new();
    pb_push_bytes(&mut signing_bytes, 1, &unb64(&signing["public"], "sender signing public")?);
    if !signing["private"].is_null() {
        pb_push_bytes(&mut signing_bytes, 2, &unb64(&signing["private"], "sender signing private")?);
    }
    pb_push_bytes(&mut state, 3, &signing_bytes);
    if let Some(keys) = structure["senderMessageKeys"].as_array() {
        for key in keys {
            let mut key_bytes = Vec::new();
            pb_push_u32(&mut key_bytes, 1, key["iteration"].as_u64().unwrap_or(0));
            pb_push_bytes(&mut key_bytes, 2, &unb64(&key["seed"], "sender message key seed")?);
            pb_push_bytes(&mut state, 4, &key_bytes);
        }
    }
    Ok(state)
}

fn sender_record_from_structures(v: &Value) -> Result<SenderKeyRecord, String> {
    let arr = v
        .as_array()
        .ok_or("SIGNAL_BAD_INPUT: sender key structures must be an array")?;
    let mut bytes = Vec::new();
    for structure in arr {
        let state = sender_state_json_to_wire(structure)?;
        pb_push_bytes(&mut bytes, 1, &state);
    }
    SenderKeyRecord::deserialize(&bytes).map_err(|e| format!("SIGNAL_SENDERKEY_IMPORT: {e}"))
}

pub struct SignalOutput {
    pub header: Value,
    pub data: Vec<u8>,
}

fn out(header: Value, data: Vec<u8>) -> Result<SignalOutput, String> {
    Ok(SignalOutput { header, data })
}

pub fn signal_call(
    state: &mut SignalState,
    op: &str,
    header: &Value,
    data: &[u8],
) -> Result<SignalOutput, String> {
    let header_obj = header
        .as_object()
        .ok_or("SIGNAL_BAD_INPUT: header must be a JSON object")?;
    match op {
        "bootstrap" => op_bootstrap(state, header_obj),
        "import" => op_import(state, header_obj),
        "bundle" => op_bundle(state, header_obj),
        "encrypt" => op_encrypt(state, header_obj, data),
        "decrypt" => op_decrypt(state, header_obj, data),
        "skdm_create" => op_skdm_create(state, header_obj),
        "group_encrypt" => op_group_encrypt(state, header_obj, data),
        "skdm_process" => op_skdm_process(state, header_obj, data),
        "group_decrypt" => op_group_decrypt(state, header_obj, data),
        "export" => op_export(state),
        "ack" => {
            state.sessions.touched.clear();
            state.sender_keys.touched.clear();
            state.prekeys.consumed.clear();
            state.lid.touched.clear();
            if let Some(id) = &mut state.id_store {
                id.touched.clear();
            }
            out(json!({}), Vec::new())
        }
        "lid_learn" => op_lid_learn(state, header_obj),
        "lid_resolve" => op_lid_resolve(state, header_obj, false),
        "lid_resolve_rev" => op_lid_resolve(state, header_obj, true),
        other => err(format!("SIGNAL_UNKNOWN_OP: {other}")),
    }
}

fn op_bootstrap(state: &mut SignalState, header: &Map<String, Value>) -> Result<SignalOutput, String> {
    let pair = key_pair_from_json(
        header.get("identityKeyPair").ok_or("SIGNAL_BAD_INPUT: identityKeyPair")?,
        "identity key pair",
    )?;
    let identity_pair = IdentityKeyPair::new(IdentityKey::new(pair.public_key), pair.private_key);
    let registration_id = req_u32(header, "registrationId")?;
    let spk = header
        .get("signedPreKey")
        .and_then(Value::as_object)
        .ok_or("SIGNAL_BAD_INPUT: signedPreKey")?;
    let spk_id = req_u32(spk, "keyId")?;
    let spk_pair = key_pair_from_json(spk.get("keyPair").ok_or("SIGNAL_BAD_INPUT: keyPair")?, "signed prekey")?;
    let spk_sig = unb64(spk.get("signature").ok_or("SIGNAL_BAD_INPUT: signature")?, "signed prekey signature")?;
    let mut signed = SignedPreKeyStoreImpl::default();
    futures::executor::block_on(signed.save_signed_pre_key(
        spk_id.into(),
        &SignedPreKeyRecord::new(spk_id.into(), Timestamp::from_epoch_millis(0), &spk_pair, &spk_sig),
    ))
    .map_err(|e| format!("SIGNAL_STORE: {e}"))?;
    state.signed_prekeys = signed;
    let mut prekeys = PreKeyStoreImpl::default();
    if let Some(list) = header.get("preKeys").and_then(Value::as_array) {
        for item in list {
            let item = item
                .as_object()
                .ok_or("SIGNAL_BAD_INPUT: preKeys entries must be objects")?;
            let key_id = req_u32(item, "keyId")?;
            let kp = key_pair_from_json(item.get("keyPair").ok_or("SIGNAL_BAD_INPUT: keyPair")?, "prekey")?;
            futures::executor::block_on(
                prekeys.save_pre_key(key_id.into(), &PreKeyRecord::new(key_id.into(), &kp)),
            )
            .map_err(|e| format!("SIGNAL_STORE: {e}"))?;
        }
    }
    state.prekeys = prekeys;
    state.id_store = Some(IdStore {
        pair: identity_pair,
        registration_id,
        identities: HashMap::new(),
        touched: HashSet::new(),
    });
    out(json!({}), Vec::new())
}

fn op_import(state: &mut SignalState, header: &Map<String, Value>) -> Result<SignalOutput, String> {
    let id_store = state.id_store_mut()?.clone();
    if let Some(sessions) = header.get("sessions").and_then(Value::as_object) {
        for (addr_str, record_json) in sessions {
            let address = parse_addr_string(addr_str)?;
            let legacy = legacy_from_v1_json(record_json)?;
            let record = legacy
                .into_session_record(LegacySessionLocalContext {
                    identity_key: *id_store.pair.identity_key(),
                    registration_id: id_store.registration_id,
                })
                .map_err(|e| format!("SIGNAL_BAD_RECORD: {e}"))?;
            state.sessions.sessions.insert(address, record);
        }
    }
    if let Some(identities) = header.get("identities").and_then(Value::as_object) {
        for (addr_str, key_json) in identities {
            let address = parse_addr_string(addr_str)?;
            let key = IdentityKey::new(
                PublicKey::deserialize(&unb64(key_json, "identity key")?)
                    .map_err(|e| format!("SIGNAL_BAD_KEY: {e}"))?,
            );
            state
                .id_store_mut()?
                .identities
                .insert(address, key);
        }
    }
    // Fase 10 addition: one-time pre-keys can also arrive via import.
    // Bootstrap seeds the initial set, but WhatsApp replenishes pre-keys
    // during a connection's life (uploadPreKeys), and a peer's pkmsg can
    // reference one the core has never seen; the repository imports it
    // from the TS store on demand instead of failing the decrypt.
    // Saving an id that already exists overwrites it with the same key
    // (the store is the source of truth), so imports are idempotent.
    if let Some(list) = header.get("preKeys").and_then(Value::as_array) {
        for item in list {
            let item = item
                .as_object()
                .ok_or("SIGNAL_BAD_INPUT: preKeys entries must be objects")?;
            let key_id = req_u32(item, "keyId")?;
            let kp = key_pair_from_json(item.get("keyPair").ok_or("SIGNAL_BAD_INPUT: keyPair")?, "prekey")?;
            futures::executor::block_on(
                state
                    .prekeys
                    .save_pre_key(key_id.into(), &PreKeyRecord::new(key_id.into(), &kp)),
            )
            .map_err(|e| format!("SIGNAL_STORE: {e}"))?;
        }
    }
    if let Some(sender_keys) = header.get("senderKeys").and_then(Value::as_object) {
        for (name, structures) in sender_keys {
            let record = sender_record_from_structures(structures)?;
            state.sender_keys.records.insert(name.clone(), record);
        }
    }
    out(json!({}), Vec::new())
}

fn parse_addr_string(s: &str) -> Result<ProtocolAddress, String> {
    let (name, device) = s
        .rsplit_once('.')
        .ok_or_else(|| format!("SIGNAL_BAD_INPUT: bad address {s}"))?;
    let device: u32 = device
        .parse()
        .map_err(|_| format!("SIGNAL_BAD_INPUT: bad address {s}"))?;
    Ok(ProtocolAddress::new(name, device.into()))
}

fn op_bundle(state: &mut SignalState, header: &Map<String, Value>) -> Result<SignalOutput, String> {
    let address = address_from_json(header.get("address").ok_or("SIGNAL_BAD_INPUT: address")?)?;
    let bundle_json = header
        .get("bundle")
        .and_then(Value::as_object)
        .ok_or("SIGNAL_BAD_INPUT: bundle")?;
    let identity_key = IdentityKey::new(
        PublicKey::deserialize(&unb64(
            bundle_json.get("identityKey").ok_or("SIGNAL_BAD_INPUT: identityKey")?,
            "bundle identity key",
        )?)
        .map_err(|e| format!("SIGNAL_BAD_KEY: {e}"))?,
    );
    let spk = bundle_json
        .get("signedPreKey")
        .and_then(Value::as_object)
        .ok_or("SIGNAL_BAD_INPUT: signedPreKey")?;
    let spk_pub = PublicKey::deserialize(&unb64(
        spk.get("publicKey").ok_or("SIGNAL_BAD_INPUT: publicKey")?,
        "bundle signed prekey",
    )?)
    .map_err(|e| format!("SIGNAL_BAD_KEY: {e}"))?;
    let pre_key = match bundle_json.get("preKey") {
        Some(Value::Object(pk)) => {
            let pubkey = PublicKey::deserialize(&unb64(
                pk.get("publicKey").ok_or("SIGNAL_BAD_INPUT: publicKey")?,
                "bundle prekey",
            )?)
            .map_err(|e| format!("SIGNAL_BAD_KEY: {e}"))?;
            Some((req_u32(pk, "keyId")?.into(), pubkey))
        }
        _ => None,
    };
    let bundle = PreKeyBundle::new(
        req_u32(bundle_json, "registrationId")?,
        address.device_id(),
        pre_key,
        req_u32(spk, "keyId")?.into(),
        spk_pub,
        unb64(spk.get("signature").ok_or("SIGNAL_BAD_INPUT: signature")?, "bundle signature")?,
        identity_key,
    )
    .map_err(|e| format!("SIGNAL_BAD_BUNDLE: {e}"))?;
    let mut rng = SignalState::rng();
    let SignalState { id_store, sessions, .. } = state;
    let id_store = id_store
        .as_mut()
        .ok_or_else(|| "SIGNAL_NOT_BOOTSTRAPPED: call bootstrap first".to_string())?;
    futures::executor::block_on(process_prekey_bundle(
        &address,
        sessions,
        id_store,
        &bundle,
        &mut rng,
        UsePQRatchet::No,
    ))
    .map_err(|e| format!("SIGNAL_PROCESS_BUNDLE: {e}"))?;
    out(json!({}), Vec::new())
}

fn op_encrypt(
    state: &mut SignalState,
    header: &Map<String, Value>,
    data: &[u8],
) -> Result<SignalOutput, String> {
    let address = address_from_json(header.get("address").ok_or("SIGNAL_BAD_INPUT: address")?)?;
    let SignalState { id_store, sessions, .. } = state;
    let id_store = id_store
        .as_mut()
        .ok_or_else(|| "SIGNAL_NOT_BOOTSTRAPPED: call bootstrap first".to_string())?;
    let ct = futures::executor::block_on(message_encrypt(data, &address, sessions, id_store))
    .map_err(|e| format!("SIGNAL_ENCRYPT: {e}"))?;
    let (kind, body) = match &ct {
        CiphertextMessage::PreKeySignalMessage(m) => ("pkmsg", m.serialized().to_vec()),
        CiphertextMessage::SignalMessage(m) => ("msg", m.serialized().to_vec()),
        _ => return err("SIGNAL_ENCRYPT: unexpected ciphertext type"),
    };
    out(json!({ "type": kind }), body)
}

fn op_decrypt(
    state: &mut SignalState,
    header: &Map<String, Value>,
    data: &[u8],
) -> Result<SignalOutput, String> {
    let address = address_from_json(header.get("address").ok_or("SIGNAL_BAD_INPUT: address")?)?;
    let kind = req_str(header, "type")?;
    let mut identity_changed = false;
    let result = match kind {
        "pkmsg" => {
            let msg = PreKeySignalMessage::try_from(data)
                .map_err(|e| format!("SIGNAL_DECRYPT: {e}"))?;
            // Baileys semantics (decryptMessage in src/Signal/libsignal.ts):
            // the sender identity is saved BEFORE decryption; a changed
            // identity wipes the existing session for the address. TOFU
            // otherwise — a first-seen identity is simply trusted.
            let their = *msg.identity_key();
            if let Some(id_store) = &state.id_store {
                if let Some(existing) = id_store.identities.get(&address) {
                    if *existing != their {
                        identity_changed = true;
                        state.sessions.sessions.remove(&address);
                    }
                }
            }
            let SignalState {
                id_store,
                sessions,
                prekeys,
                signed_prekeys,
                ..
            } = state;
            let id_store = id_store
                .as_mut()
                .ok_or_else(|| "SIGNAL_NOT_BOOTSTRAPPED: call bootstrap first".to_string())?;
            futures::executor::block_on(message_decrypt_prekey(
                &msg,
                &address,
                sessions,
                id_store,
                prekeys,
                signed_prekeys,
                &mut SignalState::rng(),
                UsePQRatchet::No,
            ))
            .map_err(|e| format!("SIGNAL_DECRYPT: {e}"))?
        }
        "msg" => {
            let msg = SignalMessage::try_from(data).map_err(|e| format!("SIGNAL_DECRYPT: {e}"))?;
            let SignalState { id_store, sessions, .. } = state;
            let id_store = id_store
                .as_mut()
                .ok_or_else(|| "SIGNAL_NOT_BOOTSTRAPPED: call bootstrap first".to_string())?;
            futures::executor::block_on(message_decrypt_signal(
                &msg,
                &address,
                sessions,
                id_store,
                &mut SignalState::rng(),
            ))
            .map_err(|e| format!("SIGNAL_DECRYPT: {e}"))?
        }
        other => return err(format!("SIGNAL_BAD_INPUT: unknown decrypt type {other}")),
    };
    if let Some(consumed) = result.consumed_prekey_id {
        // The decrypt deliberately does not delete the consumed pre-key
        // (wacore contract); the core does it here and records the
        // deletion for the mutation batch.
        let id = u32::from(consumed);
        state.prekeys.keys.remove(&id);
        state.prekeys.consumed.insert(id);
    }
    // If wacore's own identity handling replaced the identity during a
    // pkmsg decrypt (e.g. no session existed to wipe), surface it too.
    if matches!(result.identity_change, IdentityChange::ReplacedExisting) {
        identity_changed = true;
    }
    out(
        json!({ "identityChanged": identity_changed }),
        result.plaintext,
    )
}

fn sender_key_name(header: &Map<String, Value>) -> Result<SenderKeyName, String> {
    let group = req_str(header, "groupId")?;
    let author = address_from_json(header.get("author").ok_or("SIGNAL_BAD_INPUT: author")?)?;
    Ok(SenderKeyName::new(
        group.to_string(),
        addr_string(&author),
    ))
}

fn op_skdm_create(state: &mut SignalState, header: &Map<String, Value>) -> Result<SignalOutput, String> {
    let name = sender_key_name(header)?;
    let skdm = futures::executor::block_on(create_sender_key_distribution_message(
        &name,
        &mut state.sender_keys,
        &mut SignalState::rng(),
    ))
    .map_err(|e| format!("SIGNAL_SKDM: {e}"))?;
    out(json!({}), skdm.serialized().to_vec())
}

fn op_group_encrypt(
    state: &mut SignalState,
    header: &Map<String, Value>,
    data: &[u8],
) -> Result<SignalOutput, String> {
    let name = sender_key_name(header)?;
    let msg = futures::executor::block_on(group_encrypt(
        &mut state.sender_keys,
        &name,
        data,
        &mut SignalState::rng(),
    ))
    .map_err(|e| format!("SIGNAL_GROUP_ENCRYPT: {e}"))?;
    out(json!({}), msg.serialized().to_vec())
}

fn op_skdm_process(
    state: &mut SignalState,
    header: &Map<String, Value>,
    data: &[u8],
) -> Result<SignalOutput, String> {
    let name = sender_key_name(header)?;
    let group = req_str(header, "groupId")?;
    // Mirror Baileys: a sender-controlled group id becomes part of a
    // store key (and a file name in useMultiFileAuthState), so only
    // well-formed group/broadcast ids are accepted (§11, GHSA-6v5f).
    if !is_valid_sender_key_group_id(group) {
        return err("SIGNAL_BAD_INPUT: Invalid group ID in sender key distribution message");
    }
    let skdm = SenderKeyDistributionMessage::try_from(data)
        .map_err(|e| format!("SIGNAL_SKDM: {e}"))?;
    futures::executor::block_on(process_sender_key_distribution_message(
        &name,
        &skdm,
        &mut state.sender_keys,
    ))
    .map_err(|e| format!("SIGNAL_SKDM: {e}"))?;
    out(json!({}), Vec::new())
}

fn is_valid_sender_key_group_id(group: &str) -> bool {
    // Mirrors SENDER_KEY_GROUP_ID in src/Signal/libsignal.ts:
    // ^(?:\d+(?:-\d+)?@g\.us|(?:status|\d+)@broadcast)$
    let (user, server) = match group.rsplit_once('@') {
        Some(parts) => parts,
        None => return false,
    };
    match server {
        "g.us" => {
            let digits = user.split('-').collect::<Vec<_>>();
            (digits.len() == 1 || digits.len() == 2)
                && digits.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        }
        "broadcast" => {
            user == "status" || (!user.is_empty() && user.chars().all(|c| c.is_ascii_digit()))
        }
        _ => false,
    }
}

fn op_group_decrypt(
    state: &mut SignalState,
    header: &Map<String, Value>,
    data: &[u8],
) -> Result<SignalOutput, String> {
    let name = sender_key_name(header)?;
    let pt = futures::executor::block_on(group_decrypt(data, &mut state.sender_keys, &name))
        .map_err(|e| format!("SIGNAL_GROUP_DECRYPT: {e}"))?;
    out(json!({}), pt)
}

fn op_export(state: &mut SignalState) -> Result<SignalOutput, String> {
    let mut sessions = Map::new();
    let touched: Vec<String> = state.sessions.touched.iter().cloned().collect();
    for addr_str in &touched {
        let address = parse_addr_string(addr_str)?;
        match state.sessions.sessions.get(&address) {
            Some(record) => {
                let legacy = record
                    .clone()
                    .into_legacy_session_v1_operational()
                    .map_err(|e| format!("SIGNAL_EXPORT: {e}"))?;
                sessions.insert(addr_str.clone(), v1_json_from_legacy(legacy));
            }
            None => {
                sessions.insert(addr_str.clone(), Value::Null);
            }
        }
    }
    let mut sender_keys = Map::new();
    let sender_touched: Vec<String> = state.sender_keys.touched.iter().cloned().collect();
    for name in &sender_touched {
        match state.sender_keys.records.get(name) {
            Some(record) => {
                sender_keys.insert(name.clone(), structures_from_sender_record(&record)?);
            }
            None => {
                sender_keys.insert(name.clone(), Value::Null);
            }
        }
    }
    let mut identities = Map::new();
    if let Some(id_store) = &state.id_store {
        for addr_str in &id_store.touched {
            let address = parse_addr_string(addr_str)?;
            match id_store.identities.get(&address) {
                Some(key) => {
                    identities.insert(addr_str.clone(), Value::String(b64(&key.serialize())));
                }
                None => {
                    identities.insert(addr_str.clone(), Value::Null);
                }
            }
        }
    }
    let mut pre_keys = Map::new();
    for id in &state.prekeys.consumed {
        pre_keys.insert(id.to_string(), Value::Null);
    }
    let mut lid_mappings = Map::new();
    for (pn, lid) in &state.lid.touched {
        lid_mappings.insert(
            pn.clone(),
            lid.as_ref().map(|l| Value::String(l.clone())).unwrap_or(Value::Null),
        );
    }
    out(
        json!({
            "sessions": sessions,
            "senderKeys": sender_keys,
            "identities": identities,
            "preKeys": pre_keys,
            "lidMappings": lid_mappings,
        }),
        Vec::new(),
    )
}

// ---------------------------------------------------------------------------
// LID ops. JIDs cross as full JIDs; storage is by user part, mirroring
// src/Signal/lid-mapping.ts (device suffix is re-applied on resolve).
// ---------------------------------------------------------------------------

fn split_jid(jid: &str) -> Option<(String, u32, String)> {
    let (user_part, server) = jid.rsplit_once('@')?;
    let (user, device) = match user_part.split_once(':') {
        Some((u, d)) => (u.to_string(), d.parse().ok()?),
        None => (user_part.to_string(), 0),
    };
    Some((user, device, server.to_string()))
}

fn op_lid_learn(state: &mut SignalState, header: &Map<String, Value>) -> Result<SignalOutput, String> {
    let pairs = header
        .get("pairs")
        .and_then(Value::as_array)
        .ok_or("SIGNAL_BAD_INPUT: pairs")?;
    for pair in pairs {
        let pair = pair
            .as_object()
            .ok_or("SIGNAL_BAD_INPUT: pair must be an object")?;
        let pn = req_str(pair, "pn")?;
        let lid = req_str(pair, "lid")?;
        if let (Some((pn_user, _, _)), Some((lid_user, _, _))) = (split_jid(pn), split_jid(lid)) {
            state.lid.learn(&pn_user, &lid_user);
        }
    }
    out(json!({}), Vec::new())
}

fn op_lid_resolve(
    state: &mut SignalState,
    header: &Map<String, Value>,
    reverse: bool,
) -> Result<SignalOutput, String> {
    let key = if reverse { "lids" } else { "pns" };
    let list = header
        .get(key)
        .and_then(Value::as_array)
        .ok_or(format!("SIGNAL_BAD_INPUT: {key}"))?;
    let mut resolved = Vec::new();
    let mut unknown = Vec::new();
    for item in list {
        let jid = item
            .as_str()
            .ok_or("SIGNAL_BAD_INPUT: jid must be a string")?;
        let resolved_pair = (|| {
            let (user, device, server) = split_jid(jid)?;
            if reverse {
                let pn_user = state.lid.lid_to_pn.get(&user)?;
                let pn_server = if server == "hosted.lid" { "hosted" } else { "s.whatsapp.net" };
                let pn = if device != 0 {
                    format!("{pn_user}:{device}@{pn_server}")
                } else {
                    format!("{pn_user}@{pn_server}")
                };
                Some(json!({ "pn": pn, "lid": jid }))
            } else {
                let lid_user = state.lid.pn_to_lid.get(&user)?;
                let lid_server = if device == 99 { "hosted.lid" } else { "lid" };
                let lid = if device != 0 {
                    format!("{lid_user}:{device}@{lid_server}")
                } else {
                    format!("{lid_user}@{lid_server}")
                };
                Some(json!({ "pn": jid, "lid": lid }))
            }
        })();
        match resolved_pair {
            Some(pair) => resolved.push(pair),
            None => unknown.push(Value::String(jid.to_string())),
        }
    }
    out(json!({ "resolved": resolved, "unknown": unknown }), Vec::new())
}
