//! R-1: WABinary codec, a faithful port of `src/WABinary/{encode,decode}.ts`
//! (DICT_VERSION 3 token tables in `tokens.rs`, generated from the TS
//! constants — never hand-diverged).
//!
//! Flat format "WBF1" (design R-1: one buffer per stanza, one crossing):
//!   magic: 4 bytes `WBF1`
//!   node := u8 contentKind (0 none, 1 string, 2 bytes, 3 children)
//!           str tag, u32be attrCount, (str key, str value)*
//!           content := str | (u32be len + raw bytes) |
//!                      (u32be childCount + node*)
//!   str  := u32be byteLen + utf8 bytes
//! Encode consumes WBF1 and produces the stanza bytes (with the leading
//! 0x00 prefix byte the TS encoder emits). Decode consumes stanza bytes
//! (same prefix; compressed frames are rejected so the TS side falls back
//! to its inflating decoder) and produces WBF1.

use crate::tokens::{DOUBLE_BYTE_TOKENS, SINGLE_BYTE_TOKENS};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::OnceLock;

// TAGS from src/WABinary/constants.ts
const LIST_EMPTY: u8 = 0;
const DICTIONARY_0: u8 = 236;
const INTEROP_JID: u8 = 245;
const FB_JID: u8 = 246;
const AD_JID: u8 = 247;
const LIST_8: u8 = 248;
const LIST_16: u8 = 249;
const JID_PAIR: u8 = 250;
const HEX_8: u8 = 251;
const BINARY_8: u8 = 252;
const BINARY_20: u8 = 253;
const BINARY_32: u8 = 254;
const NIBBLE_8: u8 = 255;
const PACKED_MAX: usize = 127;

type CResult<T> = Result<T, String>;

// ---------------------------------------------------------------------------
// Flat (WBF1) representation
// ---------------------------------------------------------------------------

struct FlatReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> FlatReader<'a> {
    fn u8(&mut self) -> CResult<u8> {
        let b = *self.buf.get(self.pos).ok_or("INVALID_FLAT: end of buffer")?;
        self.pos += 1;
        Ok(b)
    }
    fn u32be(&mut self) -> CResult<u32> {
        let mut v: u32 = 0;
        for _ in 0..4 {
            v = (v << 8) | self.u8()? as u32;
        }
        Ok(v)
    }
    fn bytes(&mut self, n: usize) -> CResult<&'a [u8]> {
        if self.pos + n > self.buf.len() {
            return Err("INVALID_FLAT: end of buffer".into());
        }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
}

/// Decode-side node: strings are `Cow` — dictionary tokens borrow the
/// 'static tables and valid-utf8 raw strings borrow the input buffer, so
/// a typical stanza decode performs almost no string allocation.
struct DecNode<'a> {
    tag: Cow<'a, str>,
    attrs: Vec<(Cow<'a, str>, Cow<'a, str>)>,
    content: DecContent<'a>,
}

enum DecContent<'a> {
    None,
    Str(Cow<'a, str>),
    Bytes(Vec<u8>),
    Children(Vec<DecNode<'a>>),
}

fn write_dec_node(out: &mut Vec<u8>, node: &DecNode) {
    let kind = match &node.content {
        DecContent::None => 0,
        DecContent::Str(_) => 1,
        DecContent::Bytes(_) => 2,
        DecContent::Children(_) => 3,
    };
    out.push(kind);
    write_flat_string(out, &node.tag);
    out.extend_from_slice(&(node.attrs.len() as u32).to_be_bytes());
    for (k, v) in &node.attrs {
        write_flat_string(out, k);
        write_flat_string(out, v);
    }
    match &node.content {
        DecContent::None => {}
        DecContent::Str(s) => write_flat_string(out, s),
        DecContent::Bytes(b) => {
            out.extend_from_slice(&(b.len() as u32).to_be_bytes());
            out.extend_from_slice(b);
        }
        DecContent::Children(children) => {
            out.extend_from_slice(&(children.len() as u32).to_be_bytes());
            for child in children {
                write_dec_node(out, child);
            }
        }
    }
}

fn write_flat_string(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(&(s.len() as u32).to_be_bytes());
    out.extend_from_slice(s.as_bytes());
}


// Borrowed view of a flat node for the ENCODE path only: strings stay as
// byte slices of the input buffer (zero String allocations per stanza).
enum EncContent<'a> {
    None,
    Str(&'a [u8]),
    Bytes(&'a [u8]),
    Children(Vec<EncNode<'a>>),
}

struct EncNode<'a> {
    tag: &'a [u8],
    attrs: Vec<(&'a [u8], &'a [u8])>,
    content: EncContent<'a>,
}

impl<'a> FlatReader<'a> {
    fn bytes_str(&mut self) -> CResult<&'a [u8]> {
        let n = self.u32be()? as usize;
        self.bytes(n)
    }
    fn enc_node(&mut self) -> CResult<EncNode<'a>> {
        let kind = self.u8()?;
        let tag = self.bytes_str()?;
        let attr_count = self.u32be()? as usize;
        let mut attrs = Vec::with_capacity(attr_count.min(1 << 16));
        for _ in 0..attr_count {
            let k = self.bytes_str()?;
            let v = self.bytes_str()?;
            attrs.push((k, v));
        }
        let content = match kind {
            0 => EncContent::None,
            1 => EncContent::Str(self.bytes_str()?),
            2 => {
                let n = self.u32be()? as usize;
                EncContent::Bytes(self.bytes(n)?)
            }
            3 => {
                let count = self.u32be()? as usize;
                let mut children = Vec::with_capacity(count.min(1 << 16));
                for _ in 0..count {
                    children.push(self.enc_node()?);
                }
                EncContent::Children(children)
            }
            _ => return Err(format!("INVALID_FLAT: unknown content kind {kind}")),
        };
        Ok(EncNode { tag, attrs, content })
    }
}

// ---------------------------------------------------------------------------
// Token map (built exactly like the TS TOKEN_MAP: singles first, then the
// four double-byte dictionaries overwriting earlier entries)
// ---------------------------------------------------------------------------

/// FNV-1a: the std SipHash is needlessly slow for the short token keys.
#[derive(Default)]
struct FnvHasher(u64);

impl std::hash::Hasher for FnvHasher {
    fn write(&mut self, bytes: &[u8]) {
        let mut h = if self.0 == 0 { 0xcbf29ce484222325 } else { self.0 };
        for &b in bytes {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        self.0 = h;
    }
    fn finish(&self) -> u64 {
        self.0
    }
}

type FnvBuild = std::hash::BuildHasherDefault<FnvHasher>;

fn token_map() -> &'static HashMap<&'static str, (Option<u8>, u8), FnvBuild> {
    static MAP: OnceLock<HashMap<&'static str, (Option<u8>, u8), FnvBuild>> = OnceLock::new();
    MAP.get_or_init(|| {
        let mut m = HashMap::with_hasher(FnvBuild::default());
        for (i, tok) in SINGLE_BYTE_TOKENS.iter().enumerate() {
            m.insert(*tok, (None, i as u8));
        }
        for (d, dict) in DOUBLE_BYTE_TOKENS.iter().enumerate() {
            for (j, tok) in dict.iter().enumerate() {
                m.insert(*tok, (Some(d as u8), j as u8));
            }
        }
        m
    })
}

// ---------------------------------------------------------------------------
// Encoder (port of src/WABinary/encode.ts)
// ---------------------------------------------------------------------------

struct Encoder {
    out: Vec<u8>,
}

impl Encoder {
    fn push(&mut self, b: u8) {
        self.out.push(b);
    }
    fn push_bytes(&mut self, bytes: &[u8]) {
        self.out.extend_from_slice(bytes);
    }
    fn push_int16(&mut self, value: usize) {
        self.push_bytes(&[((value >> 8) & 0xff) as u8, (value & 0xff) as u8]);
    }
    fn push_int20(&mut self, value: usize) {
        self.push_bytes(&[
            ((value >> 16) & 0x0f) as u8,
            ((value >> 8) & 0xff) as u8,
            (value & 0xff) as u8,
        ]);
    }

    fn write_byte_length(&mut self, length: usize) -> CResult<()> {
        if length >= 4294967296 {
            return Err(format!("string too large to encode: {length}"));
        }
        if length >= 1 << 20 {
            self.push(BINARY_32);
            self.push_bytes(&(length as u32).to_be_bytes());
        } else if length >= 256 {
            self.push(BINARY_20);
            self.push_int20(length);
        } else {
            self.push(BINARY_8);
            self.push(length as u8);
        }
        Ok(())
    }

    fn write_string_raw(&mut self, bytes: &[u8]) -> CResult<()> {
        self.write_byte_length(bytes.len())?;
        self.push_bytes(bytes);
        Ok(())
    }

    fn write_list_start(&mut self, size: usize) {
        if size == 0 {
            self.push(LIST_EMPTY);
        } else if size < 256 {
            self.push_bytes(&[LIST_8, size as u8]);
        } else {
            self.push(LIST_16);
            self.push_int16(size);
        }
    }

    fn write_packed(&mut self, s: &str, hex: bool) -> CResult<()> {
        // Packed strings are ASCII-only (is_nibble/is_hex gate), so work
        // on bytes directly — a Vec<char> per string cost ~128 allocs on
        // a fanout-64 stanza (every JID user part is nibble-packed).
        let bytes = s.as_bytes();
        if bytes.len() > PACKED_MAX {
            return Err("Too many bytes to pack".into());
        }
        self.push(if hex { HEX_8 } else { NIBBLE_8 });
        let mut rounded = (bytes.len() + 1) / 2;
        if bytes.len() % 2 != 0 {
            rounded |= 128;
        }
        self.push(rounded as u8);
        let pack = |b: u8| -> CResult<u8> {
            // byte 0 is the odd-length pad, i.e. the '\0' pack value 15
            if b == 0 {
                return Ok(15);
            }
            if hex {
                pack_hex(b as char)
            } else {
                pack_nibble(b as char)
            }
        };
        let half = bytes.len() / 2;
        for i in 0..half {
            self.push((pack(bytes[2 * i])? << 4) | pack(bytes[2 * i + 1])?);
        }
        if bytes.len() % 2 != 0 {
            self.push((pack(bytes[bytes.len() - 1])? << 4) | pack(0)?);
        }
        Ok(())
    }

    fn write_jid(&mut self, jid: &FullJid) -> CResult<()> {
        if let Some(device) = jid.device {
            self.push(AD_JID);
            self.push(js_byte(jid.domain_type));
            self.push(js_byte(device));
            self.write_string(Some(jid.user.as_bytes()))?;
        } else {
            self.push(JID_PAIR);
            if !jid.user.is_empty() {
                self.write_string(Some(jid.user.as_bytes()))?;
            } else {
                self.push(LIST_EMPTY);
            }
            self.write_string(Some(jid.server.as_bytes()))?;
        }
        Ok(())
    }

    fn write_string(&mut self, s: Option<&[u8]>) -> CResult<()> {
        let bytes = match s {
            None => {
                self.push(LIST_EMPTY);
                return Ok(());
            }
            Some(b) => b,
        };
        if bytes.is_empty() {
            return self.write_string_raw(bytes);
        }
        let s = std::str::from_utf8(bytes)
            .map_err(|_| "INVALID_FLAT: string is not utf8".to_string())?;
        if let Some((dict, index)) = token_map().get(s) {
            if let Some(d) = dict {
                self.push(DICTIONARY_0 + d);
            }
            self.push(*index);
            return Ok(());
        }
        if is_nibble(s) {
            return self.write_packed(s, false);
        }
        if is_hex(s) {
            return self.write_packed(s, true);
        }
        if let Some(jid) = jid_decode(s) {
            return self.write_jid(&jid);
        }
        self.write_string_raw(bytes)
    }

    fn encode_node(&mut self, node: &EncNode) -> CResult<()> {
        if node.tag.is_empty() {
            return Err("Invalid node: tag cannot be undefined".into());
        }
        let has_content = !matches!(node.content, EncContent::None);
        self.write_list_start(2 * node.attrs.len() + 1 + if has_content { 1 } else { 0 });
        self.write_string(Some(node.tag))?;
        for (k, v) in &node.attrs {
            self.write_string(Some(k))?;
            self.write_string(Some(v))?;
        }
        match &node.content {
            EncContent::None => {}
            EncContent::Str(s) => self.write_string(Some(s))?,
            EncContent::Bytes(b) => {
                self.write_byte_length(b.len())?;
                self.push_bytes(b);
            }
            EncContent::Children(children) => {
                self.write_list_start(children.len());
                for child in children {
                    self.encode_node(child)?;
                }
            }
        }
        Ok(())
    }
}

/// JS `pushByte`: `value & 0xff` after `value || 0` (NaN/0 collapse to 0).
fn js_byte(v: f64) -> u8 {
    if v == 0.0 || v.is_nan() {
        0
    } else {
        (v as i32 & 0xff) as u8
    }
}

fn pack_nibble(c: char) -> CResult<u8> {
    match c {
        '-' => Ok(10),
        '.' => Ok(11),
        '\0' => Ok(15),
        '0'..='9' => Ok(c as u8 - b'0'),
        _ => Err(format!("invalid byte for nibble \"{c}\"")),
    }
}

fn pack_hex(c: char) -> CResult<u8> {
    match c {
        '0'..='9' => Ok(c as u8 - b'0'),
        'A'..='F' => Ok(10 + c as u8 - b'A'),
        'a'..='f' => Ok(10 + c as u8 - b'a'),
        '\0' => Ok(15),
        _ => Err(format!("Invalid hex char \"{c}\"")),
    }
}

fn is_nibble(s: &str) -> bool {
    if s.is_empty() || s.chars().count() > PACKED_MAX {
        return false;
    }
    s.chars().all(|c| c.is_ascii_digit() || c == '-' || c == '.')
}

fn is_hex(s: &str) -> bool {
    if s.is_empty() || s.chars().count() > PACKED_MAX {
        return false;
    }
    s.chars().all(|c| c.is_ascii_digit() || ('A'..='F').contains(&c))
}

// --- JID decode (port of src/WABinary/jid-utils.ts `jidDecode`) -----------

struct FullJid {
    user: String,
    server: String,
    device: Option<f64>,
    domain_type: f64,
}

/// JS `parseInt`: leading optional sign + digits, NaN when none.
fn js_parse_int(s: &str) -> f64 {
    let t = s.trim_start();
    let (sign, rest) = if let Some(r) = t.strip_prefix('-') {
        (-1.0, r)
    } else if let Some(r) = t.strip_prefix('+') {
        (1.0, r)
    } else {
        (1.0, t)
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        f64::NAN
    } else {
        sign * digits.parse::<f64>().unwrap_or(f64::INFINITY)
    }
}

/// JS unary `+` on a string (Number()).
fn js_number(s: &str) -> f64 {
    s.trim().parse::<f64>().unwrap_or(f64::NAN)
}

fn jid_decode(jid: &str) -> Option<FullJid> {
    let sep = jid.find('@')?;
    let server = &jid[sep + 1..];
    let user_combined = &jid[..sep];
    let mut colon = user_combined.split(':');
    let user_agent = colon.next().unwrap_or("");
    let device_part = colon.next();
    let mut under = user_agent.split('_');
    let user = under.next().unwrap_or("");
    let agent = under.next();

    let domain_type = if server == "lid" {
        1.0
    } else if server == "hosted" {
        128.0
    } else if server == "hosted.lid" {
        129.0
    } else if let Some(a) = agent.filter(|a| !a.is_empty()) {
        js_parse_int(a)
    } else {
        0.0
    };
    // TS: `device: device ? +device : undefined` (empty string -> undefined)
    let device = match device_part {
        Some(d) if !d.is_empty() => Some(js_number(d)),
        _ => None,
    };
    Some(FullJid {
        user: user.to_string(),
        server: server.to_string(),
        device,
        domain_type,
    })
}

// ---------------------------------------------------------------------------
// Decoder (port of src/WABinary/decode.ts `decodeDecompressedBinaryNode`)
// ---------------------------------------------------------------------------

struct StanzaReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> StanzaReader<'a> {
    fn read_byte(&mut self) -> CResult<u8> {
        if self.pos + 1 > self.buf.len() {
            return Err("end of stream".into());
        }
        let b = self.buf[self.pos];
        self.pos += 1;
        Ok(b)
    }
    fn read_bytes(&mut self, n: usize) -> CResult<&'a [u8]> {
        if self.pos + n > self.buf.len() {
            return Err("end of stream".into());
        }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
    fn read_int(&mut self, n: usize) -> CResult<u32> {
        let mut val: u32 = 0;
        for i in 0..n {
            let shift = n - 1 - i;
            val |= (self.read_byte()? as u32) << (shift * 8);
        }
        Ok(val)
    }
    fn read_int20(&mut self) -> CResult<u32> {
        Ok(((self.read_byte()? as u32 & 15) << 16)
            + ((self.read_byte()? as u32) << 8)
            + self.read_byte()? as u32)
    }

    fn read_packed8(&mut self, tag: u8) -> CResult<Cow<'a, str>> {
        let start = self.read_byte()?;
        let mut value = String::new();
        for _ in 0..(start & 127) {
            let cur = self.read_byte()?;
            value.push(unpack_byte(tag, (cur & 0xf0) >> 4)?);
            value.push(unpack_byte(tag, cur & 0x0f)?);
        }
        if start >> 7 != 0 {
            value.pop();
        }
        Ok(Cow::Owned(value))
    }

    fn read_list_size(&mut self, tag: u8) -> CResult<usize> {
        match tag {
            LIST_EMPTY => Ok(0),
            LIST_8 => Ok(self.read_byte()? as usize),
            LIST_16 => Ok(self.read_int(2)? as usize),
            _ => Err(format!("invalid tag for list size: {tag}")),
        }
    }

    fn read_string(&mut self, tag: u8) -> CResult<Cow<'a, str>> {
        if tag >= 1 && (tag as usize) < SINGLE_BYTE_TOKENS.len() {
            return Ok(Cow::Borrowed(SINGLE_BYTE_TOKENS[tag as usize]));
        }
        match tag {
            DICTIONARY_0..=239 => {
                let dict_idx = (tag - DICTIONARY_0) as usize;
                let idx = self.read_byte()? as usize;
                let dict = DOUBLE_BYTE_TOKENS
                    .get(dict_idx)
                    .ok_or_else(|| format!("Invalid double token dict ({dict_idx})"))?;
                dict.get(idx)
                    .map(|s| Cow::Borrowed(*s))
                    .ok_or_else(|| format!("Invalid double token ({idx})"))
            }
            LIST_EMPTY => Ok(Cow::Borrowed("")),
            BINARY_8 => {
                let n = self.read_byte()? as usize;
                Ok(String::from_utf8_lossy(self.read_bytes(n)?))
            }
            BINARY_20 => {
                let n = self.read_int20()? as usize;
                Ok(String::from_utf8_lossy(self.read_bytes(n)?))
            }
            BINARY_32 => {
                let n = self.read_int(4)? as usize;
                Ok(String::from_utf8_lossy(self.read_bytes(n)?))
            }
            JID_PAIR => self.read_jid_pair(),
            FB_JID => self.read_fb_jid(),
            INTEROP_JID => self.read_interop_jid(),
            AD_JID => self.read_ad_jid(),
            HEX_8 | NIBBLE_8 => self.read_packed8(tag),
            _ => Err(format!("invalid string with tag: {tag}")),
        }
    }

    fn read_string_next(&mut self) -> CResult<Cow<'a, str>> {
        let tag = self.read_byte()?;
        self.read_string(tag)
    }

    fn read_jid_pair(&mut self) -> CResult<Cow<'a, str>> {
        let i = self.read_string_next()?;
        let j = self.read_string_next()?;
        if !j.is_empty() {
            Ok(Cow::Owned(format!("{i}@{j}")))
        } else {
            Err(format!("invalid jid pair: {i}, {j}"))
        }
    }

    fn read_ad_jid(&mut self) -> CResult<Cow<'a, str>> {
        let domain_type = self.read_byte()?;
        let device = self.read_byte()?;
        let user = self.read_string_next()?;
        let server = match domain_type {
            1 => "lid",
            128 => "hosted",
            129 => "hosted.lid",
            _ => "s.whatsapp.net",
        };
        // TS: jidEncode(user, server, device) — device 0 is omitted.
        if device != 0 {
            Ok(Cow::Owned(format!("{user}:{device}@{server}")))
        } else {
            Ok(Cow::Owned(format!("{user}@{server}")))
        }
    }

    fn read_fb_jid(&mut self) -> CResult<Cow<'a, str>> {
        let user = self.read_string_next()?;
        let device = self.read_int(2)?;
        let server = self.read_string_next()?;
        Ok(Cow::Owned(format!("{user}:{device}@{server}")))
    }

    fn read_interop_jid(&mut self) -> CResult<Cow<'a, str>> {
        let user = self.read_string_next()?;
        let device = self.read_int(2)?;
        let integrator = self.read_int(2)?;
        let mut server = Cow::Borrowed("interop");
        let before = self.pos;
        match self.read_string_next() {
            Ok(s) => server = s,
            Err(_) => self.pos = before,
        }
        Ok(Cow::Owned(format!("{integrator}-{user}:{device}@{server}")))
    }

    fn decode_node(&mut self) -> CResult<DecNode<'a>> {
        let first_tag = self.read_byte()?;
        let list_size = self.read_list_size(first_tag)?;
        let header = self.read_string_next()?;
        if list_size == 0 || header.is_empty() {
            return Err("invalid node".into());
        }
        let attrs_len = (list_size - 1) >> 1;
        let mut attrs = Vec::with_capacity(attrs_len);
        for _ in 0..attrs_len {
            let key = self.read_string_next()?;
            let value = self.read_string_next()?;
            attrs.push((key, value));
        }
        let mut content = DecContent::None;
        if list_size % 2 == 0 {
            let tag = self.read_byte()?;
            if matches!(tag, LIST_EMPTY | LIST_8 | LIST_16) {
                let size = self.read_list_size(tag)?;
                let mut children = Vec::with_capacity(size);
                for _ in 0..size {
                    children.push(self.decode_node()?);
                }
                content = DecContent::Children(children);
            } else {
                match tag {
                    BINARY_8 => {
                        let n = self.read_byte()? as usize;
                        content = DecContent::Bytes(self.read_bytes(n)?.to_vec());
                    }
                    BINARY_20 => {
                        let n = self.read_int20()? as usize;
                        content = DecContent::Bytes(self.read_bytes(n)?.to_vec());
                    }
                    BINARY_32 => {
                        let n = self.read_int(4)? as usize;
                        content = DecContent::Bytes(self.read_bytes(n)?.to_vec());
                    }
                    _ => content = DecContent::Str(self.read_string(tag)?),
                }
            }
        }
        Ok(DecNode {
            tag: header,
            attrs,
            content,
        })
    }
}

fn unpack_byte(tag: u8, value: u8) -> CResult<char> {
    if tag == NIBBLE_8 {
        match value {
            0..=9 => Ok((b'0' + value) as char),
            10 => Ok('-'),
            11 => Ok('.'),
            15 => Ok('\0'),
            _ => Err(format!("invalid nibble: {value}")),
        }
    } else if tag == HEX_8 {
        if value < 10 {
            Ok((b'0' + value) as char)
        } else {
            Ok((b'A' + value - 10) as char)
        }
    } else {
        Err(format!("unknown tag: {tag}"))
    }
}

// ---------------------------------------------------------------------------
// Entry points (called from lib.rs inside the panic guard)
// ---------------------------------------------------------------------------

/// WBF1 flat buffer -> stanza bytes (with leading 0x00 prefix).
pub fn encode_node_stanza(flat: &[u8]) -> CResult<Vec<u8>> {
    if !flat.starts_with(b"WBF1") {
        return Err("INVALID_FLAT: missing WBF1 magic".into());
    }
    let mut reader = FlatReader { buf: flat, pos: 4 };
    let node = reader.enc_node()?;
    let mut enc = Encoder {
        out: Vec::with_capacity(flat.len() / 2 + 64),
    };
    enc.out.push(0);
    enc.encode_node(&node)?;
    Ok(enc.out)
}

/// Stanza bytes (with leading prefix byte) -> WBF1 flat buffer.
pub fn decode_node_stanza(stanza: &[u8]) -> CResult<Vec<u8>> {
    let first = *stanza.first().ok_or("end of stream")?;
    if first & 2 != 0 {
        return Err("COMPRESSED: native codec does not inflate; TS fallback required".into());
    }
    let mut reader = StanzaReader { buf: stanza, pos: 1 };
    let node = reader.decode_node()?;
    let mut out = Vec::with_capacity(stanza.len() + 256);
    out.extend_from_slice(b"WBF1");
    write_dec_node(&mut out, &node);
    Ok(out)
}
