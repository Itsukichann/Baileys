//! R-6: history-sync processor — streaming zlib inflate + streaming
//! HistorySync wire parse + the extraction `processHistoryMessage`
//! (src/Utils/history.ts) performs, without ever materialising the
//! inflated blob or the decoded HistorySync tree.
//!
//! Shape of the pipeline inside one session:
//!   compressed chunks (feed)
//!     -> flate2 streaming inflate (total inflated bytes capped —
//!        the zip-bomb guard)
//!     -> incremental top-level wire parser (a field is processed as
//!        soon as its bytes are complete; the parse buffer holds at
//!        most one top-level field at a time)
//!     -> extraction records queued under a byte cap (B7
//!        backpressure: feed fails with HISTORY_BACKPRESSURE when
//!        the queue is full — the bridge drains batches between
//!        feeds, so a draining caller never sees it)
//!     -> batches pulled by TS (record-count AND byte caps enforced
//!        at batch build), one flat frame per batch.
//!
//! Record payloads are the ORIGINAL wire bytes of each submessage
//! (Conversation with its `messages` field stripped at wire level,
//! WebMessageInfo, PastParticipants), so the TS side decodes them
//! with the same protobufjs decoders the TS pipeline uses and the
//! resulting objects are identical by construction. Everything the
//! extraction derives (contacts are built TS-side from the decoded
//! conversation; LID mappings, lastMessageRecvTimestamp, stub
//! contacts) travels as small JSON meta in the batch header.
//!
//! Errors are structured codes (B5): HISTORY_INFLATE,
//! HISTORY_TOO_LARGE, HISTORY_PROTO, HISTORY_BACKPRESSURE,
//! HISTORY_STATE. A failed session is poisoned: later calls re-report
//! the same error; destroy always works. No panics on adversarial
//! input — every slice access is length-checked, and the parser
//! never recurses into message content (nesting depth is fixed by
//! the field walk, so deeply nested payloads cannot stack-overflow).

use crate::codecutil::ZlibDecompressor;
use std::collections::VecDeque;

pub use crate::codecutil::DEFAULT_MAX_INFLATED_BYTES;
pub const DEFAULT_BATCH_MAX_RECORDS: usize = 500;
pub const DEFAULT_BATCH_MAX_BYTES: usize = 1024 * 1024;
pub const DEFAULT_QUEUE_MAX_BYTES: usize = 16 * 1024 * 1024;

const REC_CONVERSATION: u8 = 0;
const REC_MESSAGE: u8 = 1;
const REC_PAST_PARTICIPANTS: u8 = 2;
const REC_LID_MAPPING: u8 = 3;
const REC_PUSHNAME: u8 = 4;

// HistorySync.HistorySyncType values whose conversations TS processes.
const SYNC_INITIAL_BOOTSTRAP: u64 = 0;
const SYNC_FULL: u64 = 2;
const SYNC_RECENT: u64 = 3;
const SYNC_PUSH_NAME: u64 = 4;
const SYNC_ON_DEMAND: u64 = 6;

// WebMessageInfo.StubType BIZ_PRIVACY_MODE_TO_FB / _TO_BSP.
const STUB_BIZ_PRIVACY_TO_FB: u64 = 128;
const STUB_BIZ_PRIVACY_TO_BSP: u64 = 129;

struct Record {
    kind: u8,
    /// Pre-serialised JSON object for the batch header, if any.
    meta: Option<String>,
    payload: Vec<u8>,
    cost: usize,
}

pub struct HistorySession {
    decompress: ZlibDecompressor,
    inflate_ended: bool,
    total_inflated: u64,
    max_inflated: u64,
    batch_max_records: usize,
    batch_max_bytes: usize,
    queue_max_bytes: usize,
    /// Inflated bytes not yet consumed by the field parser. Bounded
    /// by the largest single top-level field (a field is processed
    /// whole once complete) plus one inflate chunk.
    pending: Vec<u8>,
    sync_type: Option<u64>,
    progress: Option<u64>,
    /// Conversations / pushnames seen before `syncType` (wire order
    /// puts field 1 first in practice, but protobuf does not promise
    /// it; TS decodes the whole message before switching on the type,
    /// so early fields must wait for the type to be known).
    deferred_conversations: Vec<Vec<u8>>,
    deferred_pushnames: Vec<Vec<u8>>,
    records: VecDeque<Record>,
    queued_bytes: usize,
    finished: bool,
    end_frame_queued: bool,
    error: Option<String>,
}

impl HistorySession {
    pub fn new(
        max_inflated: u64,
        batch_max_records: usize,
        batch_max_bytes: usize,
        queue_max_bytes: usize,
    ) -> Self {
        HistorySession {
            decompress: ZlibDecompressor::new(),
            inflate_ended: false,
            total_inflated: 0,
            max_inflated: if max_inflated == 0 {
                DEFAULT_MAX_INFLATED_BYTES
            } else {
                max_inflated
            },
            batch_max_records: if batch_max_records == 0 {
                DEFAULT_BATCH_MAX_RECORDS
            } else {
                batch_max_records
            },
            batch_max_bytes: if batch_max_bytes == 0 {
                DEFAULT_BATCH_MAX_BYTES
            } else {
                batch_max_bytes
            },
            queue_max_bytes: if queue_max_bytes == 0 {
                DEFAULT_QUEUE_MAX_BYTES
            } else {
                queue_max_bytes
            },
            pending: Vec::new(),
            sync_type: None,
            progress: None,
            deferred_conversations: Vec::new(),
            deferred_pushnames: Vec::new(),
            records: VecDeque::new(),
            queued_bytes: 0,
            finished: false,
            end_frame_queued: false,
            error: None,
        }
    }

    fn fail<T>(&mut self, err: String) -> Result<T, String> {
        self.error = Some(err.clone());
        Err(err)
    }

    fn check_live(&self) -> Result<(), String> {
        match &self.error {
            Some(e) => Err(e.clone()),
            None => Ok(()),
        }
    }

    /// Feed one compressed chunk. Returns true once the zlib stream
    /// has ended. Inflated output is parsed (and records queued)
    /// before this returns, so backpressure errors surface here.
    pub fn feed(&mut self, chunk: &[u8]) -> Result<bool, String> {
        self.check_live()?;
        match self.feed_inner(chunk) {
            Ok(v) => Ok(v),
            Err(e) => self.fail(e),
        }
    }

    fn feed_inner(&mut self, chunk: &[u8]) -> Result<bool, String> {
        if self.finished {
            return Err("HISTORY_STATE: feed after finish".to_string());
        }
        if self.inflate_ended {
            // Trailing bytes after the zlib stream end are ignored
            // (the TS streaming inflater would reject some of these;
            // never a crash either way).
            return Ok(true);
        }
        let mut input = chunk;
        let mut out = vec![0u8; 64 * 1024];
        loop {
            let (consumed, produced, stream_end) = self
                .decompress
                .run(input, &mut out, false)
                .map_err(|e| format!("HISTORY_INFLATE: {e}"))?;
            input = &input[consumed..];
            if produced > 0 {
                self.total_inflated += produced as u64;
                if self.total_inflated > self.max_inflated {
                    return Err(format!(
                        "HISTORY_TOO_LARGE: inflated size exceeds the {} byte cap",
                        self.max_inflated
                    ));
                }
                self.pending.extend_from_slice(&out[..produced]);
                self.parse_available()?;
            }
            if stream_end {
                self.inflate_ended = true;
                break;
            }
            if input.is_empty() && produced < out.len() {
                break;
            }
            if consumed == 0 && produced == 0 {
                break;
            }
        }
        Ok(self.inflate_ended)
    }

    /// Signal end of input: finish the zlib stream, parse the tail,
    /// resolve a never-seen syncType to its protobuf default (0,
    /// INITIAL_BOOTSTRAP — the value TS's decode would produce).
    pub fn finish(&mut self) -> Result<bool, String> {
        self.check_live()?;
        match self.finish_inner() {
            Ok(v) => Ok(v),
            Err(e) => self.fail(e),
        }
    }

    fn finish_inner(&mut self) -> Result<bool, String> {
        if self.finished {
            return Ok(true);
        }
        if !self.inflate_ended {
            let mut out = vec![0u8; 64 * 1024];
            loop {
                let (_consumed, produced, stream_end) = self
                    .decompress
                    .run(&[], &mut out, true)
                    .map_err(|e| format!("HISTORY_INFLATE: {e}"))?;
                if produced > 0 {
                    self.total_inflated += produced as u64;
                    if self.total_inflated > self.max_inflated {
                        return Err(format!(
                            "HISTORY_TOO_LARGE: inflated size exceeds the {} byte cap",
                            self.max_inflated
                        ));
                    }
                    self.pending.extend_from_slice(&out[..produced]);
                    self.parse_available()?;
                }
                if stream_end {
                    self.inflate_ended = true;
                    break;
                }
                if produced == 0 {
                    return Err(
                        "HISTORY_INFLATE: truncated zlib stream (no stream end)".to_string(),
                    );
                }
            }
        }
        self.parse_available()?;
        if !self.pending.is_empty() {
            return Err(
                "HISTORY_PROTO: incomplete field at end of HistorySync stream".to_string(),
            );
        }
        if self.sync_type.is_none() {
            self.sync_type = Some(SYNC_INITIAL_BOOTSTRAP);
            self.flush_deferred()?;
        }
        self.finished = true;
        Ok(true)
    }

    /// Build the next batch frame, if one is available: queued
    /// records, or — once finished and drained — the final frame
    /// carrying syncType/progress. Frame layout:
    /// `u32be headerLen + header JSON + record payloads in order`.
    pub fn next_frame(&mut self) -> Result<Option<Vec<u8>>, String> {
        self.check_live()?;
        if self.records.is_empty() {
            if self.finished && !self.end_frame_queued {
                self.end_frame_queued = true;
                let header = format!(
                    "{{\"v\":1,\"final\":true,\"syncType\":{},\"progress\":{},\"records\":[]}}",
                    opt_u64(self.sync_type),
                    opt_u64(self.progress)
                );
                return Ok(Some(frame(&header, &[])));
            }
            return Ok(None);
        }
        let mut batch: Vec<Record> = Vec::new();
        let mut cost = 96usize; // frame + header base
        while let Some(front) = self.records.front() {
            if !batch.is_empty()
                && (batch.len() >= self.batch_max_records || cost + front.cost > self.batch_max_bytes)
            {
                break;
            }
            let rec = self.records.pop_front().expect("front checked");
            cost += rec.cost;
            self.queued_bytes -= rec.cost;
            batch.push(rec);
        }
        let mut header = String::from("{\"v\":1,\"final\":false,\"records\":[");
        let mut payloads: Vec<&[u8]> = Vec::with_capacity(batch.len());
        for (i, rec) in batch.iter().enumerate() {
            if i > 0 {
                header.push(',');
            }
            header.push_str(&format!("{{\"k\":{},\"len\":{}", rec.kind, rec.payload.len()));
            if let Some(meta) = &rec.meta {
                header.push_str(",\"meta\":");
                header.push_str(meta);
            }
            header.push('}');
            payloads.push(&rec.payload);
        }
        header.push_str("]}");
        Ok(Some(frame(&header, &payloads)))
    }

    /// Re-report a poisoning error, if any (used by the status call).
    pub fn check_status(&self) -> Result<(), String> {
        self.check_live()
    }

    /// `{ready, drained}` as JSON for the bridge's drain loop.
    pub fn status_json(&self) -> String {
        let ready = !self.records.is_empty() || (self.finished && !self.end_frame_queued);
        let drained = self.finished && self.records.is_empty() && self.end_frame_queued;
        format!("{{\"ready\":{},\"drained\":{}}}", ready, drained)
    }

    fn queue_record(
        &mut self,
        kind: u8,
        meta: Option<String>,
        payload: Vec<u8>,
    ) -> Result<(), String> {
        let cost = payload.len() + meta.as_ref().map_or(0, |m| m.len()) + 24;
        self.queued_bytes += cost;
        if self.queued_bytes > self.queue_max_bytes {
            return Err(format!(
                "HISTORY_BACKPRESSURE: queued record bytes exceed the {} byte cap; drain batches before feeding more",
                self.queue_max_bytes
            ));
        }
        self.records.push_back(Record {
            kind,
            meta,
            payload,
            cost,
        });
        Ok(())
    }

    // -- top-level incremental wire parser --------------------------------

    fn parse_available(&mut self) -> Result<(), String> {
        let mut pos = 0usize;
        loop {
            // parse_one_field borrows `pending`; the handled value is
            // materialised (byte fields we care about are copied out)
            // before handle_top_field takes &mut self. Skipped fields
            // are never copied.
            let parsed = {
                match parse_one_field(&self.pending[pos..])? {
                    None => break,
                    Some((consumed, field, value)) => {
                        let owned = match value {
                            FieldValue::Varint(v) => OwnedValue::Varint(v),
                            FieldValue::Bytes(b) if matches!(field, 2 | 7 | 12 | 15) => {
                                OwnedValue::Bytes(b.to_vec())
                            }
                            _ => OwnedValue::Other,
                        };
                        (consumed, field, owned)
                    }
                }
            };
            let (consumed, field, owned) = parsed;
            pos += consumed;
            self.handle_top_field(field, owned)?;
        }
        if pos > 0 {
            self.pending.drain(..pos);
        }
        Ok(())
    }

    fn handle_top_field(&mut self, field: u64, value: OwnedValue) -> Result<(), String> {
        match (field, value) {
            (1, OwnedValue::Varint(v)) => {
                let first = self.sync_type.is_none();
                self.sync_type = Some(v);
                if first {
                    self.flush_deferred()?;
                }
                Ok(())
            }
            (6, OwnedValue::Varint(v)) => {
                self.progress = Some(v);
                Ok(())
            }
            (2, OwnedValue::Bytes(bytes)) => match self.sync_type {
                None => {
                    self.deferred_conversations.push(bytes);
                    Ok(())
                }
                Some(t) if processes_conversations(t) => self.process_conversation(&bytes),
                _ => Ok(()),
            },
            (7, OwnedValue::Bytes(bytes)) => match self.sync_type {
                None => {
                    self.deferred_pushnames.push(bytes);
                    Ok(())
                }
                Some(SYNC_PUSH_NAME) => self.process_pushname(&bytes),
                _ => Ok(()),
            },
            (12, OwnedValue::Bytes(bytes)) => {
                self.queue_record(REC_PAST_PARTICIPANTS, None, bytes)
            }
            (15, OwnedValue::Bytes(bytes)) => self.process_mapping(&bytes),
            _ => Ok(()),
        }
    }

    fn flush_deferred(&mut self) -> Result<(), String> {
        let convs = std::mem::take(&mut self.deferred_conversations);
        let names = std::mem::take(&mut self.deferred_pushnames);
        if let Some(t) = self.sync_type {
            if processes_conversations(t) {
                for c in &convs {
                    self.process_conversation(c)?;
                }
            }
            if t == SYNC_PUSH_NAME {
                for p in &names {
                    self.process_pushname(p)?;
                }
            }
        }
        Ok(())
    }

    fn process_mapping(&mut self, bytes: &[u8]) -> Result<(), String> {
        let mut pn: Option<String> = None;
        let mut lid: Option<String> = None;
        for f in Fields::new(bytes) {
            let (num, val) = f?;
            match (num, val) {
                (1, FieldValue::Bytes(b)) => pn = Some(lossy(b)),
                (2, FieldValue::Bytes(b)) => lid = Some(lossy(b)),
                _ => {}
            }
        }
        // TS: `if (m.lidJid && m.pnJid)` on decoded strings ('' when absent).
        if let (Some(lid), Some(pn)) = (lid, pn) {
            if !lid.is_empty() && !pn.is_empty() {
                let meta = serde_json::json!({ "lid": lid, "pn": pn }).to_string();
                return self.queue_record(REC_LID_MAPPING, Some(meta), Vec::new());
            }
        }
        Ok(())
    }

    fn process_pushname(&mut self, bytes: &[u8]) -> Result<(), String> {
        let mut id = String::new();
        let mut pushname = String::new();
        for f in Fields::new(bytes) {
            let (num, val) = f?;
            match (num, val) {
                (1, FieldValue::Bytes(b)) => id = lossy(b),
                (2, FieldValue::Bytes(b)) => pushname = lossy(b),
                _ => {}
            }
        }
        let meta = serde_json::json!({ "id": id, "pushname": pushname }).to_string();
        self.queue_record(REC_PUSHNAME, Some(meta), Vec::new())
    }

    // -- conversation extraction (mirrors processHistoryMessage) ----------

    fn process_conversation(&mut self, bytes: &[u8]) -> Result<(), String> {
        let mut id: Option<String> = None;
        let mut lid_jid: Option<String> = None;
        let mut pn_jid: Option<String> = None;
        let mut stripped: Vec<u8> = Vec::with_capacity(bytes.len());
        let mut messages: Vec<MsgFacts> = Vec::new();
        for f in Fields::new(bytes) {
            let (num, val) = f?;
            match (num, val) {
                (2, FieldValue::Bytes(msg_bytes)) => {
                    messages.push(parse_history_msg(msg_bytes)?);
                }
                _ => {
                    // Keep the raw field for the stripped conversation
                    // payload; only the scalar JIDs are also read out.
                    match (num, val) {
                        (1, FieldValue::Bytes(b)) => id = Some(lossy(b)),
                        (39, FieldValue::Bytes(b)) => pn_jid = Some(lossy(b)),
                        (42, FieldValue::Bytes(b)) => lid_jid = Some(lossy(b)),
                        _ => {}
                    }
                    append_raw_field(&mut stripped, num, val);
                }
            }
        }

        let chat_id = id.unwrap_or_default();
        let lid_mapping = extract_lid_mapping(&chat_id, &pn_jid, &lid_jid, &messages);
        // TS: `if (!message.key.fromMe && !chat.lastMessageRecvTimestamp)`
        // — a 0 timestamp is falsy, so a later incoming message can
        // still overwrite it; replicate exactly.
        let mut last_recv: Option<u64> = None;
        for m in &messages {
            if !m.from_me && last_recv.map_or(true, |v| v == 0) {
                last_recv = Some(m.timestamp);
            }
        }
        let mut stubs: Vec<String> = Vec::new();
        for m in &messages {
            if (m.stub_type == Some(STUB_BIZ_PRIVACY_TO_FB)
                || m.stub_type == Some(STUB_BIZ_PRIVACY_TO_BSP))
                && m.stub_param0.as_ref().map_or(false, |s| !s.is_empty())
            {
                // TS: participant || remoteJid (decoded '' is falsy).
                let cid = match &m.key_participant {
                    Some(p) if !p.is_empty() => Some(p.clone()),
                    _ => m.key_remote.clone(),
                };
                stubs.push(
                    serde_json::json!({ "id": cid, "verifiedName": m.stub_param0 })
                        .to_string(),
                );
            }
        }
        let meta = format!(
            "{{\"lidMapping\":{},\"lastRecv\":{},\"stubs\":[{}],\"msgs\":{}}}",
            match &lid_mapping {
                Some((lid, pn)) =>
                    serde_json::json!({ "lid": lid, "pn": pn }).to_string(),
                None => "null".to_string(),
            },
            opt_u64(last_recv),
            stubs.join(","),
            messages.len()
        );
        self.queue_record(REC_CONVERSATION, Some(meta), stripped)?;
        for m in messages {
            self.queue_record(REC_MESSAGE, None, m.raw)?;
        }
        Ok(())
    }
}

fn processes_conversations(t: u64) -> bool {
    t == SYNC_INITIAL_BOOTSTRAP || t == SYNC_RECENT || t == SYNC_FULL || t == SYNC_ON_DEMAND
}

fn is_lid_user(jid: &str) -> bool {
    jid.ends_with("@lid")
}
fn is_hosted_lid_user(jid: &str) -> bool {
    jid.ends_with("@hosted.lid")
}
fn is_pn_user(jid: &str) -> bool {
    jid.ends_with("@s.whatsapp.net")
}
fn is_hosted_pn_user(jid: &str) -> bool {
    jid.ends_with("@hosted")
}

/// The per-chat LID<->PN derivation of processHistoryMessage,
/// including the userReceipt fallback for LID chats with no pnJid.
fn extract_lid_mapping(
    chat_id: &str,
    pn_jid: &Option<String>,
    lid_jid: &Option<String>,
    messages: &[MsgFacts],
) -> Option<(String, String)> {
    let is_lid = is_lid_user(chat_id) || is_hosted_lid_user(chat_id);
    let is_pn = is_pn_user(chat_id) || is_hosted_pn_user(chat_id);
    let pn_nonempty = pn_jid.as_ref().filter(|s| !s.is_empty());
    let lid_nonempty = lid_jid.as_ref().filter(|s| !s.is_empty());
    if is_lid {
        if let Some(pn) = pn_nonempty {
            return Some((chat_id.to_string(), pn.clone()));
        }
        if pn_jid.as_ref().map_or(true, |s| s.is_empty()) {
            // Fallback: first outgoing message whose first userReceipt
            // names a PN user.
            for m in messages {
                if m.from_me {
                    if let Some(u) = &m.first_receipt_user {
                        if is_pn_user(u) || is_hosted_pn_user(u) {
                            return Some((chat_id.to_string(), u.clone()));
                        }
                    }
                }
            }
        }
    } else if is_pn {
        if let Some(lid) = lid_nonempty {
            return Some((lid.clone(), chat_id.to_string()));
        }
    }
    None
}

struct MsgFacts {
    raw: Vec<u8>,
    from_me: bool,
    timestamp: u64,
    stub_type: Option<u64>,
    stub_param0: Option<String>,
    key_participant: Option<String>,
    key_remote: Option<String>,
    first_receipt_user: Option<String>,
}

/// Parse one HistorySyncMsg: keep the inner WebMessageInfo's raw
/// bytes as the record payload and extract the few fields the
/// history logic reads. A HistorySyncMsg with no message field makes
/// the TS pipeline throw (it dereferences item.message.key); here it
/// is a structured HISTORY_PROTO error instead of a crash.
fn parse_history_msg(bytes: &[u8]) -> Result<MsgFacts, String> {
    let mut inner: Option<&[u8]> = None;
    for f in Fields::new(bytes) {
        let (num, val) = f?;
        if let (1, FieldValue::Bytes(b)) = (num, val) {
            inner = Some(b);
        }
    }
    let inner = inner
        .ok_or_else(|| "HISTORY_PROTO: HistorySyncMsg without a message field".to_string())?;
    let mut facts = MsgFacts {
        raw: inner.to_vec(),
        from_me: false,
        timestamp: 0,
        stub_type: None,
        stub_param0: None,
        key_participant: None,
        key_remote: None,
        first_receipt_user: None,
    };
    let mut receipt_seen = false;
    for f in Fields::new(inner) {
        let (num, val) = f?;
        match (num, val) {
            (1, FieldValue::Bytes(key_bytes)) => {
                for kf in Fields::new(key_bytes) {
                    let (knum, kval) = kf?;
                    match (knum, kval) {
                        (1, FieldValue::Bytes(b)) => facts.key_remote = Some(lossy(b)),
                        (2, FieldValue::Varint(v)) => facts.from_me = v != 0,
                        (4, FieldValue::Bytes(b)) => facts.key_participant = Some(lossy(b)),
                        _ => {}
                    }
                }
            }
            (3, FieldValue::Varint(v)) => facts.timestamp = v,
            (24, FieldValue::Varint(v)) => facts.stub_type = Some(v),
            (26, FieldValue::Bytes(b)) => {
                if facts.stub_param0.is_none() {
                    facts.stub_param0 = Some(lossy(b));
                }
            }
            (40, FieldValue::Bytes(receipt_bytes)) => {
                if !receipt_seen {
                    receipt_seen = true;
                    for rf in Fields::new(receipt_bytes) {
                        let (rnum, rval) = rf?;
                        if let (1, FieldValue::Bytes(b)) = (rnum, rval) {
                            facts.first_receipt_user = Some(lossy(b));
                        }
                    }
                }
            }
            _ => {}
        }
    }
    Ok(facts)
}

// -- wire primitives ---------------------------------------------------------

/// A top-level field value after materialisation: varints by value,
/// handled byte fields copied out of the parse buffer, everything
/// else dropped (the parser only needed its length to advance).
enum OwnedValue {
    Varint(u64),
    Bytes(Vec<u8>),
    Other,
}

#[derive(Clone, Copy)]
enum FieldValue<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Fixed64(u64),
    Fixed32(u32),
}

/// Iterator over the fields of one COMPLETE message slice. Errors on
/// truncation or malformed wire — the slice was length-checked by
/// its parent, so an error here means corrupt protobuf.
struct Fields<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Fields<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Fields { buf, pos: 0 }
    }
}

impl<'a> Iterator for Fields<'a> {
    type Item = Result<(u64, FieldValue<'a>), String>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.pos >= self.buf.len() {
            return None;
        }
        let start = self.pos;
        let (tag, n) = match read_varint(&self.buf[start..]) {
            Ok(Some(v)) => v,
            Ok(None) => {
                return Some(Err(
                    "HISTORY_PROTO: truncated varint inside message".to_string(),
                ))
            }
            Err(e) => return Some(Err(e)),
        };
        self.pos += n;
        let field = tag >> 3;
        if field == 0 {
            return Some(Err("HISTORY_PROTO: field number 0".to_string()));
        }
        match tag & 7 {
            0 => match read_varint(&self.buf[self.pos..]) {
                Ok(Some((v, n))) => {
                    self.pos += n;
                    Some(Ok((field, FieldValue::Varint(v))))
                }
                Ok(None) => Some(Err(
                    "HISTORY_PROTO: truncated varint value".to_string(),
                )),
                Err(e) => Some(Err(e)),
            },
            1 => {
                if self.buf.len() - self.pos < 8 {
                    return Some(Err("HISTORY_PROTO: truncated fixed64".to_string()));
                }
                let v = u64::from_le_bytes(
                    self.buf[self.pos..self.pos + 8].try_into().expect("8 checked"),
                );
                self.pos += 8;
                Some(Ok((field, FieldValue::Fixed64(v))))
            }
            2 => match read_varint(&self.buf[self.pos..]) {
                Ok(Some((len, n))) => {
                    let len = len as usize;
                    self.pos += n;
                    if self.buf.len() - self.pos < len {
                        return Some(Err(
                            "HISTORY_PROTO: length-delimited field overruns message"
                                .to_string(),
                        ));
                    }
                    let v = &self.buf[self.pos..self.pos + len];
                    self.pos += len;
                    Some(Ok((field, FieldValue::Bytes(v))))
                }
                Ok(None) => Some(Err(
                    "HISTORY_PROTO: truncated length varint".to_string(),
                )),
                Err(e) => Some(Err(e)),
            },
            5 => {
                if self.buf.len() - self.pos < 4 {
                    return Some(Err("HISTORY_PROTO: truncated fixed32".to_string()));
                }
                let v = u32::from_le_bytes(
                    self.buf[self.pos..self.pos + 4].try_into().expect("4 checked"),
                );
                self.pos += 4;
                Some(Ok((field, FieldValue::Fixed32(v))))
            }
            wt => Some(Err(format!(
                "HISTORY_PROTO: invalid wire type {wt}"
            ))),
        }
    }
}

/// Parse ONE field from the head of the incremental top-level
/// buffer. Ok(None) = more bytes needed (never an error for a field
/// that is merely incomplete); malformed wire is an error.
fn parse_one_field(
    buf: &[u8],
) -> Result<Option<(usize, u64, FieldValue<'_>)>, String> {
    if buf.is_empty() {
        return Ok(None);
    }
    let (tag, n) = match read_varint(buf) {
        Ok(Some(v)) => v,
        Ok(None) => return Ok(None),
        Err(e) => return Err(e),
    };
    let field = tag >> 3;
    if field == 0 {
        return Err("HISTORY_PROTO: field number 0".to_string());
    }
    let mut pos = n;
    match tag & 7 {
        0 => match read_varint(&buf[pos..]) {
            Ok(Some((v, m))) => {
                pos += m;
                Ok(Some((pos, field, FieldValue::Varint(v))))
            }
            Ok(None) => Ok(None),
            Err(e) => Err(e),
        },
        1 => {
            if buf.len() - pos < 8 {
                return Ok(None);
            }
            let v = u64::from_le_bytes(buf[pos..pos + 8].try_into().expect("8 checked"));
            Ok(Some((pos + 8, field, FieldValue::Fixed64(v))))
        }
        2 => match read_varint(&buf[pos..]) {
            Ok(Some((len, m))) => {
                let len = len as usize;
                pos += m;
                if buf.len() - pos < len {
                    return Ok(None);
                }
                let v = &buf[pos..pos + len];
                Ok(Some((pos + len, field, FieldValue::Bytes(v))))
            }
            Ok(None) => Ok(None),
            Err(e) => Err(e),
        },
        5 => {
            if buf.len() - pos < 4 {
                return Ok(None);
            }
            let v = u32::from_le_bytes(buf[pos..pos + 4].try_into().expect("4 checked"));
            Ok(Some((pos + 4, field, FieldValue::Fixed32(v))))
        }
        wt => Err(format!("HISTORY_PROTO: invalid wire type {wt}")),
    }
}

/// Read a protobuf varint: Ok(Some((value, bytes))) on success,
/// Ok(None) when the buffer ends mid-varint, Err on overflow
/// (more than 10 bytes, or a 10th byte above 1).
fn read_varint(buf: &[u8]) -> Result<Option<(u64, usize)>, String> {
    let mut value: u64 = 0;
    for i in 0..10 {
        if i >= buf.len() {
            return Ok(None);
        }
        let b = buf[i];
        if i == 9 && b > 1 {
            return Err("HISTORY_PROTO: varint overflow".to_string());
        }
        value |= ((b & 0x7f) as u64) << (7 * i);
        if b & 0x80 == 0 {
            return Ok(Some((value, i + 1)));
        }
    }
    Err("HISTORY_PROTO: varint overflow".to_string())
}

/// Re-emit a field in canonical tag+value form for the stripped
/// conversation payload. The input was produced by a conforming
/// encoder (tag/value verbatim), and varints are re-encoded
/// canonically — protobufjs decodes either form identically.
fn append_raw_field(out: &mut Vec<u8>, field: u64, value: FieldValue<'_>) {
    match value {
        FieldValue::Varint(v) => {
            write_varint(out, (field << 3) | 0);
            write_varint(out, v);
        }
        FieldValue::Bytes(b) => {
            write_varint(out, (field << 3) | 2);
            write_varint(out, b.len() as u64);
            out.extend_from_slice(b);
        }
        FieldValue::Fixed64(v) => {
            write_varint(out, (field << 3) | 1);
            out.extend_from_slice(&v.to_le_bytes());
        }
        FieldValue::Fixed32(v) => {
            write_varint(out, (field << 3) | 5);
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
}

fn write_varint(out: &mut Vec<u8>, mut v: u64) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

fn frame(header: &str, payloads: &[&[u8]]) -> Vec<u8> {
    let total = 4 + header.len() + payloads.iter().map(|p| p.len()).sum::<usize>();
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&(header.len() as u32).to_be_bytes());
    out.extend_from_slice(header.as_bytes());
    for p in payloads {
        out.extend_from_slice(p);
    }
    out
}

fn opt_u64(v: Option<u64>) -> String {
    match v {
        Some(n) => n.to_string(),
        None => "null".to_string(),
    }
}

/// protobufjs decodes string fields with a lossy UTF-8 reader;
/// `from_utf8_lossy` is the closest std equivalent.
fn lossy(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}
