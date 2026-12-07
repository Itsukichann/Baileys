//! App-state sync engine — LTHash arithmetic, patch/snapshot MAC
//! verification and Syncd patch/snapshot application, reproducing the
//! semantics of `src/Utils/chat-utils.ts` (decodeSyncdMutations /
//! decodeSyncdPatch / decodePatches / decodeSyncdSnapshot) exactly,
//! including its failure classes:
//!
//! - a value-MAC mismatch skips just that record;
//! - a patch-MAC mismatch applies nothing (the caller-visible state
//!   keeps the old hash/map with the version advanced, as
//!   `decodePatches` leaves it);
//! - an index-MAC mismatch aborts the patch, keeping the mutations
//!   emitted before the bad record and discarding the LTHash result;
//! - a post-apply snapshot-MAC mismatch keeps the new state and
//!   raises `resync_required` (TS: warn + stop processing the
//!   collection's remaining patches);
//! - a snapshot-MAC mismatch returns the computed (partial) state
//!   with `snapshot_mac_valid = false` and `resync_required` (TS
//!   `decodeSyncdSnapshot` warns and continues with partial state;
//!   the bridge surfaces it as an explicit signal the caller cannot
//!   miss);
//! - a missing app-state key is its own status (TS throws a Boom
//!   flagged `isMissingKey`; the chats layer parks the collection —
//!   it is NOT a resync and NOT masked by a fallback).
//!
//! Library evaluation: `wacore-appstate` (=0.7.0, MIT,
//! the design's named crate for this module) was evaluated and NOT
//! adopted. It drags the whole waproto/buffa codegen tree (~5 min
//! compile on this VM, and its build exhausted a 512 MiB /tmp) to
//! provide exactly two primitives this module needs — key expansion
//! and LTHash — both of which are small, fully specified in that
//! crate's source (read during the evaluation), and provable byte-for-byte
//! against the reference: the TS pipeline itself calls the same
//! project's WASM builds (`expandAppStateKeys`,
//! `LTHashAntiTampering`) and the parity harness compares end-to-end
//! against TS. The two primitives are therefore implemented here on
//! the hkdf/sha2/hmac crates already in the tree:
//!   expansion = HKDF-SHA256 (no salt, info "WhatsApp Mutation Keys",
//!               160 bytes, split 5 x 32) — verified identical to the
//!               WASM export from Node before this file was written;
//!   LTHash    = per element HKDF-SHA256 (no salt, info
//!               "WhatsApp Patch Integrity", 128 bytes), pointwise
//!               wrapping add/subtract over little-endian u16 lanes,
//!               subtract-then-add — likewise verified.
//! No other crate was needed: AES-256-CBC reuses the `aes` block
//! cipher (as in the media module), wire decoding is a small local reader in
//! the history processor's style, JSON validation is serde_json (already a dep).
//!
//! No key material is ever placed in an error or a log line (§11).

use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use aes::Aes256;
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use sha2::{Sha256, Sha512};
use std::collections::HashMap;

type HmacSha256 = Hmac<Sha256>;
type HmacSha512 = Hmac<Sha512>;

pub const OP_SET: u64 = 0;
pub const OP_REMOVE: u64 = 1;

// ---------------------------------------------------------------------------
// Key expansion (1:1 with wacore-appstate's expand_app_state_keys and
// with the whatsapp-rust-bridge WASM export used by TS).
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct ExpandedKeys {
    pub index: [u8; 32],
    pub value_encryption: [u8; 32],
    pub value_mac: [u8; 32],
    pub snapshot_mac: [u8; 32],
    pub patch_mac: [u8; 32],
}

pub fn expand_keys(key_data: &[u8]) -> ExpandedKeys {
    let hk = Hkdf::<Sha256>::new(None, key_data);
    let mut okm = [0u8; 160];
    hk.expand(b"WhatsApp Mutation Keys", &mut okm)
        .expect("160 is a valid HKDF-SHA256 output length");
    let take = |start: usize| {
        let mut a = [0u8; 32];
        a.copy_from_slice(&okm[start..start + 32]);
        a
    };
    ExpandedKeys {
        index: take(0),
        value_encryption: take(32),
        value_mac: take(64),
        snapshot_mac: take(96),
        patch_mac: take(128),
    }
}

// ---------------------------------------------------------------------------
// MACs (1:1 with chat-utils.ts generateMac / generateSnapshotMac /
// generatePatchMac and the index HMAC).
// ---------------------------------------------------------------------------

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    let out = mac.finalize().into_bytes();
    let mut r = [0u8; 32];
    r.copy_from_slice(&out);
    r
}

/// generateMac: HMAC-SHA512 over (opByte || keyId || data ||
/// 8-byte trailer whose last byte is the keyData length), cut to 32.
fn generate_mac(operation: u64, data: &[u8], key_id: &[u8], key: &[u8]) -> [u8; 32] {
    let op_byte: u8 = if operation == OP_SET { 0x01 } else { 0x02 };
    let key_data_len = 1 + key_id.len();
    let mut mac = <HmacSha512 as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(&[op_byte]);
    mac.update(key_id);
    mac.update(data);
    let mut trailer = [0u8; 8];
    trailer[7] = (key_data_len & 0xff) as u8;
    mac.update(&trailer);
    let out = mac.finalize().into_bytes();
    let mut r = [0u8; 32];
    r.copy_from_slice(&out[..32]);
    r
}

fn u64be(v: u64) -> [u8; 8] {
    v.to_be_bytes()
}

/// generateSnapshotMac: HMAC-SHA256(lthash || u64be(version) || name).
fn snapshot_mac(lthash: &[u8], version: u64, name: &str, key: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(lthash);
    mac.update(&u64be(version));
    mac.update(name.as_bytes());
    let out = mac.finalize().into_bytes();
    let mut r = [0u8; 32];
    r.copy_from_slice(&out);
    r
}

/// generatePatchMac: HMAC-SHA256(snapshotMac || valueMacs... ||
/// u64be(version) || name).
fn patch_mac(snapshot_mac: &[u8], value_macs: &[&[u8]], version: u64, name: &str, key: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(snapshot_mac);
    for vm in value_macs {
        mac.update(vm);
    }
    mac.update(&u64be(version));
    mac.update(name.as_bytes());
    let out = mac.finalize().into_bytes();
    let mut r = [0u8; 32];
    r.copy_from_slice(&out);
    r
}

// ---------------------------------------------------------------------------
// LTHash (1:1 with wacore's LTHash / the WASM LTHashAntiTampering).
// ---------------------------------------------------------------------------

fn lt_expand(item: &[u8], out: &mut [u8; 128]) {
    let hk = Hkdf::<Sha256>::new(None, item);
    hk.expand(b"WhatsApp Patch Integrity", out)
        .expect("128 is a valid HKDF-SHA256 output length");
}

fn lt_subtract_then_add(base: &[u8], subs: &[Vec<u8>], adds: &[Vec<u8>]) -> [u8; 128] {
    let mut acc = [0u8; 128];
    acc.copy_from_slice(&base[..128]);
    let mut derived = [0u8; 128];
    for item in subs {
        lt_expand(item, &mut derived);
        for i in 0..64 {
            let a = u16::from_le_bytes([acc[2 * i], acc[2 * i + 1]]);
            let b = u16::from_le_bytes([derived[2 * i], derived[2 * i + 1]]);
            let v = a.wrapping_sub(b).to_le_bytes();
            acc[2 * i] = v[0];
            acc[2 * i + 1] = v[1];
        }
    }
    for item in adds {
        lt_expand(item, &mut derived);
        for i in 0..64 {
            let a = u16::from_le_bytes([acc[2 * i], acc[2 * i + 1]]);
            let b = u16::from_le_bytes([derived[2 * i], derived[2 * i + 1]]);
            let v = a.wrapping_add(b).to_le_bytes();
            acc[2 * i] = v[0];
            acc[2 * i + 1] = v[1];
        }
    }
    acc
}

/// makeLtHashGenerator's Rust mirror: collects adds/subs and the new
/// index map while records are processed. The map is kept in
/// insertion order (as the TS object is) with a hash index on the
/// side — a linear scan per record would make large patches O(n^2),
/// which the app-state bench caught at 3000 mutations (0.82x before this
/// index existed, >1x after). Removed entries become tombstones
/// (empty key) and are filtered out at finish.
struct LtGen {
    map: Vec<(Vec<u8>, Vec<u8>)>,
    alive: Vec<bool>,
    pos: HashMap<Vec<u8>, usize>,
    adds: Vec<Vec<u8>>,
    subs: Vec<Vec<u8>>,
}

impl LtGen {
    fn new(map: Vec<(Vec<u8>, Vec<u8>)>) -> Self {
        let pos = map.iter().enumerate().map(|(i, (k, _))| (k.clone(), i)).collect();
        let alive = vec![true; map.len()];
        LtGen { map, alive, pos, adds: Vec::new(), subs: Vec::new() }
    }

    fn mix(&mut self, index_mac: &[u8], value_mac: &[u8], operation: u64) {
        let pos = self.pos.get(index_mac).copied();
        if operation == OP_REMOVE {
            // TS: a REMOVE of an unknown index is a no-op (WA Web logs
            // and skips); a known one deletes and subtracts the old.
            if let Some(p) = pos {
                let prev = std::mem::take(&mut self.map[p].1);
                self.alive[p] = false;
                self.pos.remove(index_mac);
                self.subs.push(prev);
            }
        } else {
            self.adds.push(value_mac.to_vec());
            if let Some(p) = pos {
                let prev = std::mem::replace(&mut self.map[p].1, value_mac.to_vec());
                self.subs.push(prev);
            } else {
                self.pos.insert(index_mac.to_vec(), self.map.len());
                self.alive.push(true);
                self.map.push((index_mac.to_vec(), value_mac.to_vec()));
            }
        }
    }

    fn finish(self, base_hash: &[u8]) -> ([u8; 128], Vec<(Vec<u8>, Vec<u8>)>) {
        let map = self
            .map
            .into_iter()
            .zip(self.alive)
            .filter(|(_, alive)| *alive)
            .map(|(entry, _)| entry)
            .collect();
        (lt_subtract_then_add(base_hash, &self.subs, &self.adds), map)
    }
}

// ---------------------------------------------------------------------------
// AES-256-CBC decrypt (chat-utils' aesDecrypt: IV is the first 16
// bytes, PKCS7 padding). Any failure is a per-record skip in TS, so
// this returns None instead of an error.
// ---------------------------------------------------------------------------

fn aes_cbc_decrypt(blob: &[u8], key: &[u8]) -> Option<Vec<u8>> {
    if blob.len() < 16 || key.len() != 32 {
        return None;
    }
    let (iv, ct) = blob.split_at(16);
    if ct.is_empty() || ct.len() % 16 != 0 {
        return None;
    }
    let cipher = Aes256::new_from_slice(key).ok()?;
    let mut out = Vec::with_capacity(ct.len());
    let mut prev = iv.to_vec();
    for chunk in ct.chunks_exact(16) {
        let mut block = aes::Block::clone_from_slice(chunk);
        cipher.decrypt_block(&mut block);
        for i in 0..16 {
            out.push(block[i] ^ prev[i]);
        }
        prev = chunk.to_vec();
    }
    let pad = *out.last()? as usize;
    if pad == 0 || pad > 16 || pad > out.len() {
        return None;
    }
    if out[out.len() - pad..].iter().any(|&b| b as usize != pad) {
        return None;
    }
    out.truncate(out.len() - pad);
    Some(out)
}

// ---------------------------------------------------------------------------
// Minimal protobuf wire reader (history-processor style): just enough for the Syncd
// family and for extracting the index from a SyncActionData. Unknown
// fields are skipped per protobuf semantics; groups are skipped with
// a depth cap. Any framing violation is a hard parse failure.
// ---------------------------------------------------------------------------

struct Rd<'a> {
    b: &'a [u8],
    p: usize,
}

impl<'a> Rd<'a> {
    fn new(b: &'a [u8]) -> Self {
        Rd { b, p: 0 }
    }

    fn done(&self) -> bool {
        self.p >= self.b.len()
    }

    fn varint(&mut self) -> Option<u64> {
        let mut result: u64 = 0;
        let mut shift = 0u32;
        loop {
            if self.p >= self.b.len() || shift >= 70 {
                return None;
            }
            let byte = self.b[self.p];
            self.p += 1;
            if shift == 63 {
                // 10th byte: only bit 0 may be set for a u64 varint.
                if byte > 1 {
                    return None;
                }
                result |= (byte as u64) << shift;
                return Some(result);
            }
            result |= ((byte & 0x7f) as u64) << shift;
            if byte & 0x80 == 0 {
                return Some(result);
            }
            shift += 7;
        }
    }

    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        if self.b.len() - self.p < n {
            return None;
        }
        let s = &self.b[self.p..self.p + n];
        self.p += n;
        Some(s)
    }

    fn bytes(&mut self) -> Option<&'a [u8]> {
        let len = self.varint()? as usize;
        self.take(len)
    }

    fn tag(&mut self) -> Option<(u64, u32)> {
        let v = self.varint()?;
        Some((v >> 3, (v & 7) as u32))
    }

    fn skip(&mut self, wt: u32) -> Option<()> {
        match wt {
            0 => {
                self.varint()?;
            }
            1 => {
                self.take(8)?;
            }
            2 => {
                self.bytes()?;
            }
            3 => {
                // start-group: skip to the matching end-group.
                let mut depth = 1usize;
                while depth > 0 {
                    let (_, w) = self.tag()?;
                    if w == 4 {
                        depth -= 1;
                    } else if w == 3 {
                        depth += 1;
                        if depth > 100 {
                            return None;
                        }
                    } else {
                        self.skip(w)?;
                    }
                }
            }
            4 => return None, // end-group without start
            5 => {
                self.take(4)?;
            }
            _ => return None,
        }
        Some(())
    }
}

#[derive(Default, Clone)]
pub struct Record {
    pub index_blob: Option<Vec<u8>>,
    pub value_blob: Option<Vec<u8>>,
    pub key_id: Option<Vec<u8>>,
}

#[derive(Default)]
pub struct Mutation {
    pub operation: u64,
    pub record: Option<Record>,
}

#[derive(Default)]
pub struct Patch {
    pub version: Option<u64>,
    pub mutations: Vec<Mutation>,
    pub snapshot_mac: Option<Vec<u8>>,
    pub patch_mac: Option<Vec<u8>>,
    pub key_id: Option<Vec<u8>>,
}

#[derive(Default)]
pub struct Snapshot {
    pub version: Option<u64>,
    pub records: Vec<Record>,
    pub mac: Option<Vec<u8>>,
    pub key_id: Option<Vec<u8>>,
}

fn dec_key_id(wire: &[u8]) -> Result<Option<Vec<u8>>, String> {
    let mut rd = Rd::new(wire);
    let mut id = None;
    while !rd.done() {
        let (field, wt) = rd.tag().ok_or("APPSTATE_MALFORMED: bad tag in KeyId")?;
        match (field, wt) {
            (1, 2) => id = Some(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated KeyId.id")?.to_vec()),
            _ => rd.skip(wt).ok_or("APPSTATE_MALFORMED: bad field in KeyId")?,
        }
    }
    Ok(id)
}

fn dec_blob(wire: &[u8], what: &str) -> Result<Option<Vec<u8>>, String> {
    let mut rd = Rd::new(wire);
    let mut blob = None;
    while !rd.done() {
        let (field, wt) = rd.tag().ok_or_else(|| format!("APPSTATE_MALFORMED: bad tag in {what}"))?;
        match (field, wt) {
            (1, 2) => blob = Some(rd.bytes().ok_or_else(|| format!("APPSTATE_MALFORMED: truncated {what}.blob"))?.to_vec()),
            _ => rd.skip(wt).ok_or_else(|| format!("APPSTATE_MALFORMED: bad field in {what}"))?,
        }
    }
    Ok(blob)
}

fn dec_version(wire: &[u8]) -> Result<Option<u64>, String> {
    let mut rd = Rd::new(wire);
    let mut version = None;
    while !rd.done() {
        let (field, wt) = rd.tag().ok_or("APPSTATE_MALFORMED: bad tag in SyncdVersion")?;
        match (field, wt) {
            (1, 0) => version = Some(rd.varint().ok_or("APPSTATE_MALFORMED: truncated SyncdVersion.version")?),
            _ => rd.skip(wt).ok_or("APPSTATE_MALFORMED: bad field in SyncdVersion")?,
        }
    }
    Ok(version)
}

fn dec_record(wire: &[u8]) -> Result<Record, String> {
    let mut rd = Rd::new(wire);
    let mut rec = Record::default();
    while !rd.done() {
        let (field, wt) = rd.tag().ok_or("APPSTATE_MALFORMED: bad tag in SyncdRecord")?;
        match (field, wt) {
            (1, 2) => rec.index_blob = dec_blob(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdRecord.index")?, "SyncdIndex")?,
            (2, 2) => rec.value_blob = dec_blob(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdRecord.value")?, "SyncdValue")?,
            (3, 2) => rec.key_id = dec_key_id(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdRecord.keyId")?)?,
            _ => rd.skip(wt).ok_or("APPSTATE_MALFORMED: bad field in SyncdRecord")?,
        }
    }
    Ok(rec)
}

fn dec_mutation(wire: &[u8]) -> Result<Mutation, String> {
    let mut rd = Rd::new(wire);
    let mut m = Mutation::default();
    while !rd.done() {
        let (field, wt) = rd.tag().ok_or("APPSTATE_MALFORMED: bad tag in SyncdMutation")?;
        match (field, wt) {
            (1, 0) => m.operation = rd.varint().ok_or("APPSTATE_MALFORMED: truncated SyncdMutation.operation")?,
            (2, 2) => m.record = Some(dec_record(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdMutation.record")?)?),
            _ => rd.skip(wt).ok_or("APPSTATE_MALFORMED: bad field in SyncdMutation")?,
        }
    }
    Ok(m)
}

pub fn dec_patch(wire: &[u8]) -> Result<Patch, String> {
    let mut rd = Rd::new(wire);
    let mut patch = Patch::default();
    while !rd.done() {
        let (field, wt) = rd.tag().ok_or("APPSTATE_MALFORMED: bad tag in SyncdPatch")?;
        match (field, wt) {
            (1, 2) => patch.version = dec_version(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdPatch.version")?)?,
            (2, 2) => patch.mutations.push(dec_mutation(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdPatch.mutations")?)?),
            (4, 2) => patch.snapshot_mac = Some(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdPatch.snapshotMac")?.to_vec()),
            (5, 2) => patch.patch_mac = Some(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdPatch.patchMac")?.to_vec()),
            (6, 2) => patch.key_id = dec_key_id(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdPatch.keyId")?)?,
            _ => rd.skip(wt).ok_or("APPSTATE_MALFORMED: bad field in SyncdPatch")?,
        }
    }
    Ok(patch)
}

pub fn dec_snapshot(wire: &[u8]) -> Result<Snapshot, String> {
    let mut rd = Rd::new(wire);
    let mut snap = Snapshot::default();
    while !rd.done() {
        let (field, wt) = rd.tag().ok_or("APPSTATE_MALFORMED: bad tag in SyncdSnapshot")?;
        match (field, wt) {
            (1, 2) => snap.version = dec_version(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdSnapshot.version")?)?,
            (2, 2) => snap.records.push(dec_record(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdSnapshot.records")?)?),
            (3, 2) => snap.mac = Some(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdSnapshot.mac")?.to_vec()),
            (4, 2) => snap.key_id = dec_key_id(rd.bytes().ok_or("APPSTATE_MALFORMED: truncated SyncdSnapshot.keyId")?)?,
            _ => rd.skip(wt).ok_or("APPSTATE_MALFORMED: bad field in SyncdSnapshot")?,
        }
    }
    Ok(snap)
}

/// Extract field 1 (index) from a SyncActionData, validating the
/// top-level framing of every field on the way (protobufjs decode
/// would throw on malformed framing; nested message contents are
/// validated by the TS-side SyncActionData.decode of the returned
/// wire, exactly as in the history processor).
fn sync_action_index(wire: &[u8]) -> Option<&[u8]> {
    let mut rd = Rd::new(wire);
    let mut index = None;
    while !rd.done() {
        let (field, wt) = rd.tag()?;
        match (field, wt) {
            (1, 2) => index = Some(rd.bytes()?),
            _ => rd.skip(wt)?,
        }
    }
    index
}

// ---------------------------------------------------------------------------
// The mutations processor: decodeSyncdMutations, line for line.
// ---------------------------------------------------------------------------

pub struct StateIn {
    pub version: u64,
    pub hash: Vec<u8>,
    pub map: Vec<(Vec<u8>, Vec<u8>)>,
}

pub struct MutationOut {
    pub index_json: String,
    pub sync_action_wire: Vec<u8>,
}

pub enum ProcessResult {
    Done {
        mutations: Vec<MutationOut>,
        hash: [u8; 128],
        map: Vec<(Vec<u8>, Vec<u8>)>,
    },
    IndexMacInvalid(Vec<MutationOut>),
    Malformed(Vec<MutationOut>),
    MissingKey,
}

fn process_records(
    records: &[(u64, Option<&Record>)],
    state: &StateIn,
    keys: &HashMap<Vec<u8>, ExpandedKeys>,
    validate_macs: bool,
    collect: bool,
) -> ProcessResult {
    let mut gen = LtGen::new(state.map.clone());
    let mut mutations: Vec<MutationOut> = Vec::new();

    for (operation, record) in records {
        let operation = *operation;
        // A SyncdMutation without a record falls back (in TS) to the
        // mutation object itself read as a record — which has no
        // keyId, so it is skipped by the getKey path below.
        let Some(record) = record else { continue };
        // TS: record.keyId missing -> getKey throws a TypeError that
        // is not a missing-key error -> the record is skipped.
        let Some(key_id) = record.key_id.as_deref() else { continue };
        let Some(key) = keys.get(key_id) else {
            return ProcessResult::MissingKey;
        };
        // TS: record.value.blob missing throws OUTSIDE the per-record
        // guards and aborts the whole mutations decode.
        let Some(content) = record.value_blob.as_deref() else {
            return ProcessResult::Malformed(mutations);
        };
        let (enc, og_mac): (&[u8], &[u8]) = if content.len() >= 32 {
            content.split_at(content.len() - 32)
        } else {
            (&[][..], content)
        };
        if validate_macs {
            let computed = generate_mac(operation, enc, key_id, &key.value_mac);
            if og_mac.len() != 32 || computed[..] != og_mac[..] {
                continue; // value-MAC mismatch: skip this record only
            }
        }
        let Some(plain) = aes_cbc_decrypt(enc, &key.value_encryption) else {
            continue; // decrypt failure: skip this record only
        };
        let Some(index) = sync_action_index(&plain) else {
            return ProcessResult::Malformed(mutations);
        };
        if validate_macs {
            let Some(index_blob) = record.index_blob.as_deref() else {
                return ProcessResult::Malformed(mutations);
            };
            let computed = hmac_sha256(&key.index, index);
            if index_blob.len() != 32 || computed[..] != index_blob[..] {
                return ProcessResult::IndexMacInvalid(mutations);
            }
        }
        // TS parses the index JSON here; a parse failure aborts the
        // patch with the mutations emitted so far kept.
        let index_str = String::from_utf8_lossy(index).into_owned();
        if serde_json::from_str::<serde_json::Value>(&index_str).is_err() {
            return ProcessResult::Malformed(mutations);
        }
        if collect {
            mutations.push(MutationOut { index_json: index_str, sync_action_wire: plain.clone() });
        }
        // mix() runs after the mutation is emitted in TS; a missing
        // index blob at this point is a TypeError there.
        let Some(index_blob) = record.index_blob.as_deref() else {
            return ProcessResult::Malformed(mutations);
        };
        gen.mix(index_blob, og_mac, operation);
    }

    let (hash, map) = gen.finish(&state.hash);
    ProcessResult::Done { mutations, hash, map }
}

// ---------------------------------------------------------------------------
// The two bridge operations.
// ---------------------------------------------------------------------------

pub struct OpInput {
    pub name: String,
    pub validate_macs: bool,
    pub collect: bool,
    pub state: Option<StateIn>,
    pub keys: HashMap<Vec<u8>, ExpandedKeys>,
    pub wire: Vec<u8>,
}

pub struct OpOutput {
    pub status: &'static str,
    pub resync_required: bool,
    pub snapshot_mac_valid: Option<bool>,
    pub state: Option<StateIn>,
    pub mutations: Vec<MutationOut>,
}

fn out(
    status: &'static str,
    resync_required: bool,
    snapshot_mac_valid: Option<bool>,
    state: Option<StateIn>,
    mutations: Vec<MutationOut>,
) -> OpOutput {
    OpOutput { status, resync_required, snapshot_mac_valid, state, mutations }
}

pub fn apply_patch(input: &OpInput) -> Result<OpOutput, String> {
    let state = input.state.as_ref().ok_or("APPSTATE_BAD_INPUT: patch op needs a state")?;
    if state.hash.len() != 128 {
        return Err("APPSTATE_BAD_INPUT: state hash must be 128 bytes".to_string());
    }
    let patch = match dec_patch(&input.wire) {
        Ok(p) => p,
        Err(_) => {
            return Ok(out("malformed", true, None, None, Vec::new()));
        }
    };
    let version = patch.version.unwrap_or(0);
    // The state decodePatches is left holding when a patch fails
    // before or during decode: version advanced, hash/map untouched.
    let failed_state = StateIn { version, hash: state.hash.clone(), map: state.map.clone() };

    let mut main_key: Option<&ExpandedKeys> = None;
    if input.validate_macs {
        let Some(key_id) = patch.key_id.as_deref() else {
            return Ok(out("malformed", true, None, Some(failed_state), Vec::new()));
        };
        let Some(key) = input.keys.get(key_id) else {
            return Ok(out("missing-key", false, None, None, Vec::new()));
        };
        main_key = Some(key);
        // The patch MAC covers every mutation's value MAC, read
        // before any record is processed; a structurally missing
        // record/value aborts here (TS: TypeError in the map()).
        let mut value_macs: Vec<&[u8]> = Vec::with_capacity(patch.mutations.len());
        for m in &patch.mutations {
            let (Some(rec), Some(blob)) = (m.record.as_ref(), m.record.as_ref().and_then(|r| r.value_blob.as_ref())) else {
                return Ok(out("malformed", true, None, Some(failed_state), Vec::new()));
            };
            let _ = rec;
            value_macs.push(if blob.len() >= 32 { &blob[blob.len() - 32..] } else { &blob[..] });
        }
        let (Some(snap_mac), Some(patch_mac_field)) = (patch.snapshot_mac.as_deref(), patch.patch_mac.as_deref()) else {
            return Ok(out("malformed", true, None, Some(failed_state), Vec::new()));
        };
        let computed = patch_mac(snap_mac, &value_macs, version, &input.name, &key.patch_mac);
        if patch_mac_field.len() != 32 || computed[..] != patch_mac_field[..] {
            return Ok(out("patch-mac-invalid", true, None, Some(failed_state), Vec::new()));
        }
    }

    let records: Vec<(u64, Option<&Record>)> =
        patch.mutations.iter().map(|m| (m.operation, m.record.as_ref())).collect();
    match process_records(&records, state, &input.keys, input.validate_macs, input.collect) {
        ProcessResult::Done { mutations, hash, map } => {
            let new_state = StateIn { version, hash: hash.to_vec(), map };
            if input.validate_macs {
                let key = main_key.expect("validated above");
                let computed = snapshot_mac(&hash, version, &input.name, &key.snapshot_mac);
                let valid = patch.snapshot_mac.as_deref().map(|m| m.len() == 32 && computed[..] == m[..]).unwrap_or(false);
                if !valid {
                    return Ok(out("applied-snapshot-mac-mismatch", true, Some(false), Some(new_state), mutations));
                }
                Ok(out("applied", false, Some(true), Some(new_state), mutations))
            } else {
                Ok(out("applied", false, None, Some(new_state), mutations))
            }
        }
        ProcessResult::IndexMacInvalid(mutations) => {
            Ok(out("index-mac-invalid", true, None, Some(failed_state), mutations))
        }
        ProcessResult::Malformed(mutations) => Ok(out("malformed", true, None, Some(failed_state), mutations)),
        ProcessResult::MissingKey => Ok(out("missing-key", false, None, None, Vec::new())),
    }
}

// ---------------------------------------------------------------------------
// AES-256-CBC encrypt (chat-utils' aesEncrypt: IV prefixed, PKCS7
// padding). The IV is an input, not drawn here: TS draws it with
// randomBytes per call, which is encodeSyncdPatch's only
// nondeterminism — the caller (bridge) owns the draw so the engine
// stays a pure function of its frame.
// ---------------------------------------------------------------------------

fn aes_cbc_encrypt(plain: &[u8], key: &[u8], iv: &[u8; 16]) -> Vec<u8> {
    let cipher = Aes256::new_from_slice(key).expect("value encryption key is 32 bytes");
    let pad = 16 - (plain.len() % 16);
    let mut data = Vec::with_capacity(plain.len() + pad);
    data.extend_from_slice(plain);
    data.extend(std::iter::repeat_n(pad as u8, pad));
    let mut out = Vec::with_capacity(16 + data.len());
    out.extend_from_slice(iv);
    let mut prev = *iv;
    for chunk in data.chunks_exact(16) {
        let mut block = [0u8; 16];
        for i in 0..16 {
            block[i] = chunk[i] ^ prev[i];
        }
        let mut b = aes::Block::clone_from_slice(&block);
        cipher.encrypt_block(&mut b);
        out.extend_from_slice(&b);
        prev.copy_from_slice(&b);
    }
    out
}

// ---------------------------------------------------------------------------
// Minimal protobuf wire writer for the SyncdPatch the encoder emits
// (field numbers mirror the decoders above; field order mirrors
// protobufjs, which writes in ascending field order, and the
// mutation's operation varint is always written — protobufjs writes
// it because the property is present on the TS encoder's object,
// including SET=0).
// ---------------------------------------------------------------------------

fn w_varint(out: &mut Vec<u8>, mut v: u64) {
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

fn w_bytes(out: &mut Vec<u8>, field: u64, bytes: &[u8]) {
    w_varint(out, (field << 3) | 2);
    w_varint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

fn enc_blob(blob: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(blob.len() + 3);
    w_bytes(&mut v, 1, blob);
    v
}

fn enc_patch_wire(
    operation: u64,
    index_mac: &[u8],
    value_blob: &[u8],
    key_id: &[u8],
    snapshot_mac: &[u8],
    patch_mac: &[u8],
) -> Vec<u8> {
    let key_id_msg = enc_blob(key_id);
    let mut record = Vec::new();
    w_bytes(&mut record, 1, &enc_blob(index_mac));
    w_bytes(&mut record, 2, &enc_blob(value_blob));
    w_bytes(&mut record, 3, &key_id_msg);
    let mut mutation = Vec::new();
    w_varint(&mut mutation, 1 << 3);
    w_varint(&mut mutation, operation);
    w_bytes(&mut mutation, 2, &record);
    let mut patch = Vec::new();
    w_bytes(&mut patch, 2, &mutation);
    w_bytes(&mut patch, 4, snapshot_mac);
    w_bytes(&mut patch, 5, patch_mac);
    w_bytes(&mut patch, 6, &key_id_msg);
    patch
}

// ---------------------------------------------------------------------------
// The encoder: encodeSyncdPatch, line for line. The plaintext
// SyncActionData wire crosses in the frame (the bridge builds it with
// protobufjs exactly as chat-utils does, following the object-shaping
// precedent used for history and app-state); the index is read back out of that wire, so the
// encrypted payload and the index MAC can never disagree. All crypto
// reuses this module's primitives — expansion, generate_mac,
// snapshot_mac, patch_mac, LtGen — no parallel implementation.
// ---------------------------------------------------------------------------

pub struct EncodeInput {
    pub name: String,
    pub operation: u64,
    pub key_id: Vec<u8>,
    pub key_data: Option<Vec<u8>>,
    pub iv: [u8; 16],
    pub state: StateIn,
    pub plain: Vec<u8>,
}

pub struct EncodeOutput {
    pub status: &'static str,
    pub state: Option<StateIn>,
    pub patch_wire: Vec<u8>,
    pub index_mac: Option<[u8; 32]>,
    pub value_mac: Option<[u8; 32]>,
    pub snapshot_mac: Option<[u8; 32]>,
    pub patch_mac: Option<[u8; 32]>,
}

pub fn encode_patch(input: &EncodeInput) -> Result<EncodeOutput, String> {
    let missing = EncodeOutput {
        status: "missing-key",
        state: None,
        patch_wire: Vec::new(),
        index_mac: None,
        value_mac: None,
        snapshot_mac: None,
        patch_mac: None,
    };
    let Some(key_data) = input.key_data.as_deref() else {
        return Ok(missing);
    };
    if input.state.hash.len() != 128 {
        return Err("APPSTATE_BAD_INPUT: state hash must be 128 bytes".to_string());
    }
    let keys = expand_keys(key_data);
    let Some(index) = sync_action_index(&input.plain) else {
        return Err("APPSTATE_BAD_INPUT: SyncActionData wire has no index".to_string());
    };
    let index = index.to_vec();
    let index_mac = hmac_sha256(&keys.index, &index);
    let enc_value = aes_cbc_encrypt(&input.plain, &keys.value_encryption, &input.iv);
    let value_mac = generate_mac(input.operation, &enc_value, &input.key_id, &keys.value_mac);

    let mut gen = LtGen::new(input.state.map.clone());
    gen.mix(&index_mac, &value_mac, input.operation);
    let (hash, mut map) = gen.finish(&input.state.hash);
    // The TS encoder's quirk, preserved exactly: after the LTHash
    // mix it unconditionally (re)writes this index's entry into its
    // own state map — for a REMOVE of a present index the mix deleted
    // the entry, so the assignment re-adds it (at the end of the
    // map, matching JS delete-then-assign key order); for a SET the
    // entry is already there with this valueMac. This is why an
    // encoder-chained state's snapshotMac can diverge from every
    // decoder's — both decoders agree with each other; the encoder
    // is the odd one out, and byte parity requires reproducing it.
    if let Some(entry) = map.iter_mut().find(|(k, _)| k[..] == index_mac[..]) {
        entry.1 = value_mac.to_vec();
    } else {
        map.push((index_mac.to_vec(), value_mac.to_vec()));
    }

    let version = input.state.version + 1;
    let snap_mac = snapshot_mac(&hash, version, &input.name, &keys.snapshot_mac);
    let p_mac = patch_mac(&snap_mac, &[&value_mac], version, &input.name, &keys.patch_mac);

    let mut value_blob = enc_value;
    value_blob.extend_from_slice(&value_mac);
    let patch_wire = enc_patch_wire(input.operation, &index_mac, &value_blob, &input.key_id, &snap_mac, &p_mac);

    Ok(EncodeOutput {
        status: "encoded",
        state: Some(StateIn { version, hash: hash.to_vec(), map }),
        patch_wire,
        index_mac: Some(index_mac),
        value_mac: Some(value_mac),
        snapshot_mac: Some(snap_mac),
        patch_mac: Some(p_mac),
    })
}

// ---------------------------------------------------------------------------
// ASE1 framing for the encode op: one buffer in, one buffer out
// (B1). Input:
//   'ASE1' + u32be headerLen + header JSON + SyncActionData wire
//   header: { name, operation, keyId (b64), keyData (b64, absent =
//             missing key), iv (b64, 16 bytes),
//             state: { version, hash (b64), indexValueMap:
//                      [[indexMacB64, valueMacB64], ...] } }
// Output:
//   u32be headerLen + header JSON + SyncdPatch wire bytes
//   header: { status, state: {...} | null, indexMac, valueMac,
//             snapshotMac, patchMac (all b64 | null) }
// ---------------------------------------------------------------------------

fn parse_state_json(s: &serde_json::Value) -> Result<StateIn, String> {
    let version = s["version"].as_u64().ok_or("APPSTATE_BAD_INPUT: state.version must be a number")?;
    let hash = b64dec(s["hash"].as_str().ok_or("APPSTATE_BAD_INPUT: state.hash must be base64")?)?;
    let mut map = Vec::new();
    if let Some(entries) = s["indexValueMap"].as_array() {
        for entry in entries {
            let (Some(k), Some(v)) = (entry[0].as_str(), entry[1].as_str()) else {
                return Err("APPSTATE_BAD_INPUT: state.indexValueMap entries must be [indexMacB64, valueMacB64]".to_string());
            };
            map.push((b64dec(k)?, b64dec(v)?));
        }
    }
    Ok(StateIn { version, hash, map })
}

pub fn parse_encode_input(input: &[u8]) -> Result<EncodeInput, String> {
    if input.len() < 8 || &input[..4] != b"ASE1" {
        return Err("APPSTATE_BAD_INPUT: missing ASE1 magic".to_string());
    }
    let header_len = u32::from_be_bytes([input[4], input[5], input[6], input[7]]) as usize;
    if input.len() < 8 + header_len {
        return Err("APPSTATE_BAD_INPUT: truncated ASE1 header".to_string());
    }
    let header: serde_json::Value = serde_json::from_slice(&input[8..8 + header_len])
        .map_err(|e| format!("APPSTATE_BAD_INPUT: header is not valid JSON: {e}"))?;
    let plain = input[8 + header_len..].to_vec();

    let name = header["name"].as_str().ok_or("APPSTATE_BAD_INPUT: header.name must be a string")?.to_string();
    let operation = header["operation"].as_u64().ok_or("APPSTATE_BAD_INPUT: header.operation must be a number")?;
    let key_id = b64dec(header["keyId"].as_str().ok_or("APPSTATE_BAD_INPUT: header.keyId must be base64")?)?;
    let key_data = match header.get("keyData") {
        Some(k) if !k.is_null() => Some(b64dec(k.as_str().ok_or("APPSTATE_BAD_INPUT: header.keyData must be base64")?)?),
        _ => None,
    };
    let iv_bytes = b64dec(header["iv"].as_str().ok_or("APPSTATE_BAD_INPUT: header.iv must be base64")?)?;
    if iv_bytes.len() != 16 {
        return Err("APPSTATE_BAD_INPUT: iv must be 16 bytes".to_string());
    }
    let mut iv = [0u8; 16];
    iv.copy_from_slice(&iv_bytes);
    let state = parse_state_json(&header["state"])?;

    Ok(EncodeInput { name, operation, key_id, key_data, iv, state, plain })
}

pub fn run_encode_patch(input: &[u8]) -> Result<Vec<u8>, String> {
    let parsed = parse_encode_input(input)?;
    let output = encode_patch(&parsed)?;
    let state_json = match &output.state {
        Some(s) => serde_json::json!({
            "version": s.version,
            "hash": b64enc(&s.hash),
            "indexValueMap": s.map.iter().map(|(k, v)| vec![b64enc(k), b64enc(v)]).collect::<Vec<_>>(),
        }),
        _ => serde_json::Value::Null,
    };
    let mac_json = |m: &Option<[u8; 32]>| match m {
        Some(bytes) => serde_json::Value::String(b64enc(bytes)),
        _ => serde_json::Value::Null,
    };
    let header = serde_json::json!({
        "status": output.status,
        "state": state_json,
        "indexMac": mac_json(&output.index_mac),
        "valueMac": mac_json(&output.value_mac),
        "snapshotMac": mac_json(&output.snapshot_mac),
        "patchMac": mac_json(&output.patch_mac),
    });
    let header_bytes = serde_json::to_vec(&header).map_err(|e| format!("APPSTATE_INTERNAL: header encode: {e}"))?;
    let mut envelope = Vec::with_capacity(4 + header_bytes.len() + output.patch_wire.len());
    envelope.extend_from_slice(&(header_bytes.len() as u32).to_be_bytes());
    envelope.extend_from_slice(&header_bytes);
    envelope.extend_from_slice(&output.patch_wire);
    Ok(envelope)
}

// ---------------------------------------------------------------------------
// ASF1 framing: one buffer in, one buffer out (B1). Input:
//   'ASF1' + u32be headerLen + header JSON + Syncd wire bytes
//   header: { name, validateMacs, collectMutations,
//             state?: { version, hash (b64), indexValueMap:
//                       [[indexMacB64, valueMacB64], ...] },
//             keys: [[keyIdB64, keyDataB64], ...] }
// Output:
//   u32be headerLen + header JSON
//   header: { status, resyncRequired, snapshotMacValid,
//             state: { version, hash (b64), indexValueMap } | null,
//             mutations: [{ indexJson, syncAction (b64) }] }
// ---------------------------------------------------------------------------

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;

fn b64enc(b: &[u8]) -> String {
    B64.encode(b)
}

fn b64dec(s: &str) -> Result<Vec<u8>, String> {
    B64.decode(s).map_err(|e| format!("APPSTATE_BAD_INPUT: invalid base64: {e}"))
}

pub fn parse_input(input: &[u8]) -> Result<OpInput, String> {
    if input.len() < 8 || &input[..4] != b"ASF1" {
        return Err("APPSTATE_BAD_INPUT: missing ASF1 magic".to_string());
    }
    let header_len = u32::from_be_bytes([input[4], input[5], input[6], input[7]]) as usize;
    if input.len() < 8 + header_len {
        return Err("APPSTATE_BAD_INPUT: truncated ASF1 header".to_string());
    }
    let header: serde_json::Value = serde_json::from_slice(&input[8..8 + header_len])
        .map_err(|e| format!("APPSTATE_BAD_INPUT: header is not valid JSON: {e}"))?;
    let wire = input[8 + header_len..].to_vec();

    let name = header["name"].as_str().ok_or("APPSTATE_BAD_INPUT: header.name must be a string")?.to_string();
    let validate_macs = header["validateMacs"].as_bool().unwrap_or(true);
    let collect = header["collectMutations"].as_bool().unwrap_or(true);

    let mut keys = HashMap::new();
    if let Some(entries) = header["keys"].as_array() {
        for entry in entries {
            let (Some(id), Some(data)) = (entry[0].as_str(), entry[1].as_str()) else {
                return Err("APPSTATE_BAD_INPUT: header.keys entries must be [keyIdB64, keyDataB64]".to_string());
            };
            keys.insert(b64dec(id)?, expand_keys(&b64dec(data)?));
        }
    }

    let state = match header.get("state") {
        Some(s) if !s.is_null() => {
            let version = s["version"].as_u64().ok_or("APPSTATE_BAD_INPUT: state.version must be a number")?;
            let hash = b64dec(s["hash"].as_str().ok_or("APPSTATE_BAD_INPUT: state.hash must be base64")?)?;
            let mut map = Vec::new();
            if let Some(entries) = s["indexValueMap"].as_array() {
                for entry in entries {
                    let (Some(k), Some(v)) = (entry[0].as_str(), entry[1].as_str()) else {
                        return Err("APPSTATE_BAD_INPUT: state.indexValueMap entries must be [indexMacB64, valueMacB64]".to_string());
                    };
                    map.push((b64dec(k)?, b64dec(v)?));
                }
            }
            Some(StateIn { version, hash, map })
        }
        _ => None,
    };

    Ok(OpInput { name, validate_macs, collect, state, keys, wire })
}

fn serialize_output(output: &OpOutput) -> Result<Vec<u8>, String> {
    let state_json = match &output.state {
        Some(s) => serde_json::json!({
            "version": s.version,
            "hash": b64enc(&s.hash),
            "indexValueMap": s.map.iter().map(|(k, v)| vec![b64enc(k), b64enc(v)]).collect::<Vec<_>>(),
        }),
        _ => serde_json::Value::Null,
    };
    let header = serde_json::json!({
        "status": output.status,
        "resyncRequired": output.resync_required,
        "snapshotMacValid": output.snapshot_mac_valid,
        "state": state_json,
        "mutations": output.mutations.iter().map(|m| serde_json::json!({
            "indexJson": m.index_json,
            "syncAction": b64enc(&m.sync_action_wire),
        })).collect::<Vec<_>>(),
    });
    let header_bytes = serde_json::to_vec(&header).map_err(|e| format!("APPSTATE_INTERNAL: header encode: {e}"))?;
    let mut envelope = Vec::with_capacity(4 + header_bytes.len());
    envelope.extend_from_slice(&(header_bytes.len() as u32).to_be_bytes());
    envelope.extend_from_slice(&header_bytes);
    Ok(envelope)
}

pub fn run_patch(input: &[u8]) -> Result<Vec<u8>, String> {
    let parsed = parse_input(input)?;
    serialize_output(&apply_patch(&parsed)?)
}

pub fn run_snapshot(input: &[u8]) -> Result<Vec<u8>, String> {
    let parsed = parse_input(input)?;
    serialize_output(&apply_snapshot(&parsed)?)
}

pub fn apply_snapshot(input: &OpInput) -> Result<OpOutput, String> {
    let snap = match dec_snapshot(&input.wire) {
        Ok(s) => s,
        Err(_) => {
            return Ok(out("malformed", true, None, None, Vec::new()));
        }
    };
    let version = snap.version.unwrap_or(0);
    let state0 = StateIn { version, hash: vec![0u8; 128], map: Vec::new() };
    let records: Vec<(u64, Option<&Record>)> = snap.records.iter().map(|r| (OP_SET, Some(r))).collect();
    match process_records(&records, &state0, &input.keys, input.validate_macs, input.collect) {
        ProcessResult::Done { mutations, hash, map } => {
            let new_state = StateIn { version, hash: hash.to_vec(), map };
            if input.validate_macs {
                // TS resolves the snapshot key only after the records
                // are decoded; a missing one throws and the whole
                // result is lost.
                let Some(key_id) = snap.key_id.as_deref() else {
                    return Ok(out("malformed", true, None, None, Vec::new()));
                };
                let Some(key) = input.keys.get(key_id) else {
                    return Ok(out("missing-key", false, None, None, Vec::new()));
                };
                let Some(mac_field) = snap.mac.as_deref() else {
                    return Ok(out("malformed", true, None, None, Vec::new()));
                };
                let computed = snapshot_mac(&hash, version, &input.name, &key.snapshot_mac);
                let valid = mac_field.len() == 32 && computed[..] == mac_field[..];
                if !valid {
                    return Ok(out("snapshot-mac-invalid", true, Some(false), Some(new_state), mutations));
                }
                Ok(out("applied", false, Some(true), Some(new_state), mutations))
            } else {
                Ok(out("applied", false, None, Some(new_state), mutations))
            }
        }
        // A throw out of decodeSyncdMutations loses the snapshot
        // result entirely (decodeSyncdSnapshot never returns).
        ProcessResult::IndexMacInvalid(_) => Ok(out("index-mac-invalid", true, None, None, Vec::new())),
        ProcessResult::Malformed(_) => Ok(out("malformed", true, None, None, Vec::new())),
        ProcessResult::MissingKey => Ok(out("missing-key", false, None, None, Vec::new())),
    }
}
