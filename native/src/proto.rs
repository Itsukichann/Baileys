//! R-3: WAProto protobuf encode/decode at the wire level, guided by the
//! generated schema table (`protoschema.rs`).
//!
//! Why not typed prost/waproto structs: both drop unknown fields on
//! decode (waproto documents this as a global policy; prost has no
//! unknown-field retention either), and byte-parity with protobufjs plus
//! unknown-field preservation are hard requirements here. This codec
//! therefore works on the wire format itself: the schema is only used
//! to tell nested messages apart from strings/bytes and to validate
//! wire categories — every field's payload is carried losslessly, and
//! unknown fields round-trip byte-for-byte (canonical varint form).
//!
//! WPF1 flat format (one crossing per message, B1):
//!   header := 'WPF1' + str typeName
//!   entry  := u32be fieldNo + u8 class + payload
//!   class 0 VARINT  : u64be (TS pre-applies zigzag / sign extension)
//!   class 1 LEN     : u32be len + raw bytes (string / bytes fields)
//!   class 2 MSG     : u32be len + nested entry stream (no header)
//!   class 3 FIXED32 : 4 raw bytes (little-endian, as on the wire)
//!   class 4 FIXED64 : 8 raw bytes
//!   class 5 PACKED  : u8 elemClass (0/3/4) + u32be count + values
//!                     (u64be / 4 raw / 8 raw per element)
//!   class 6 UNKNOWN : u8 wireType + payload (0: u64be, 2: u32be len +
//!                     bytes, 5: 4 raw, 1: 8 raw) — decode output only
//!                     (and re-encode input when TS hands unknowns back)
//!   str    := u32be len + utf8 bytes
//! All integers big-endian except fixed payloads, which are wire-order.

use crate::protoschema::{ProtoTypeDef, PROTO_TYPES};

const MAX_DEPTH: usize = 100;

fn type_by_name(name: &str) -> Option<&'static ProtoTypeDef> {
    PROTO_TYPES.iter().find(|t| t.name == name)
}

fn field_by_id(t: &ProtoTypeDef, id: u32) -> Option<&crate::protoschema::ProtoFieldDef> {
    t.fields.iter().find(|f| f.id == id)
}

// ---------------------------------------------------------------------------
// Flat reader / wire writer helpers
// ---------------------------------------------------------------------------

struct FlatReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> FlatReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        FlatReader { buf, pos: 0 }
    }
    fn remaining(&self) -> usize {
        self.buf.len() - self.pos
    }
    fn u8(&mut self) -> Result<u8, String> {
        if self.remaining() < 1 {
            return Err("PROTO_FLAT: truncated u8".into());
        }
        let v = self.buf[self.pos];
        self.pos += 1;
        Ok(v)
    }
    fn u32be(&mut self) -> Result<u32, String> {
        if self.remaining() < 4 {
            return Err("PROTO_FLAT: truncated u32".into());
        }
        let v = u32::from_be_bytes(self.buf[self.pos..self.pos + 4].try_into().unwrap());
        self.pos += 4;
        Ok(v)
    }
    fn u64be(&mut self) -> Result<u64, String> {
        if self.remaining() < 8 {
            return Err("PROTO_FLAT: truncated u64".into());
        }
        let v = u64::from_be_bytes(self.buf[self.pos..self.pos + 8].try_into().unwrap());
        self.pos += 8;
        Ok(v)
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.remaining() < n {
            return Err("PROTO_FLAT: truncated bytes".into());
        }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
    fn len_prefixed(&mut self) -> Result<&'a [u8], String> {
        let n = self.u32be()? as usize;
        self.take(n)
    }
}

fn write_varint(out: &mut Vec<u8>, mut v: u64) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            break;
        }
        out.push(b | 0x80);
    }
}

fn write_tag(out: &mut Vec<u8>, field: u32, wire_type: u32) {
    write_varint(out, ((field as u64) << 3) | wire_type as u64);
}

fn write_u32be(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_be_bytes());
}

fn write_u64be(out: &mut Vec<u8>, v: u64) {
    out.extend_from_slice(&v.to_be_bytes());
}

// ---------------------------------------------------------------------------
// Encode: WPF1 flat -> protobuf wire
// ---------------------------------------------------------------------------

fn encode_entries(
    t: &ProtoTypeDef,
    r: &mut FlatReader,
    out: &mut Vec<u8>,
    depth: usize,
) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err("PROTO_ENCODE: nesting too deep".into());
    }
    while r.remaining() > 0 {
        let field_no = r.u32be()?;
        let class = r.u8()?;
        if class == 6 {
            // UNKNOWN: re-emit raw.
            let wt = r.u8()?;
            match wt {
                0 => {
                    let v = r.u64be()?;
                    write_tag(out, field_no, 0);
                    write_varint(out, v);
                }
                2 => {
                    let bytes = r.len_prefixed()?.to_vec();
                    write_tag(out, field_no, 2);
                    write_varint(out, bytes.len() as u64);
                    out.extend_from_slice(&bytes);
                }
                5 => {
                    let b = r.take(4)?.to_vec();
                    write_tag(out, field_no, 5);
                    out.extend_from_slice(&b);
                }
                1 => {
                    let b = r.take(8)?.to_vec();
                    write_tag(out, field_no, 1);
                    out.extend_from_slice(&b);
                }
                _ => return Err(format!("PROTO_ENCODE: bad unknown wire type {wt}")),
            }
            continue;
        }
        let def = field_by_id(t, field_no)
            .ok_or_else(|| format!("PROTO_ENCODE: field {field_no} not in schema for {}", t.name))?;
        match (class, def.cat) {
            (0, 0) => {
                let v = r.u64be()?;
                write_tag(out, field_no, 0);
                write_varint(out, v);
            }
            (1, 1) => {
                let bytes = r.len_prefixed()?.to_vec();
                write_tag(out, field_no, 2);
                write_varint(out, bytes.len() as u64);
                out.extend_from_slice(&bytes);
            }
            (2, 2) => {
                let nested_flat = r.len_prefixed()?.to_vec();
                let sub = &PROTO_TYPES[def.sub as usize];
                let mut nested = Vec::new();
                let mut nr = FlatReader::new(&nested_flat);
                encode_entries(sub, &mut nr, &mut nested, depth + 1)?;
                if nr.remaining() != 0 {
                    return Err("PROTO_ENCODE: trailing bytes in nested message".into());
                }
                write_tag(out, field_no, 2);
                write_varint(out, nested.len() as u64);
                out.extend_from_slice(&nested);
            }
            (3, 3) => {
                let b = r.take(4)?.to_vec();
                write_tag(out, field_no, 5);
                out.extend_from_slice(&b);
            }
            (4, 4) => {
                let b = r.take(8)?.to_vec();
                write_tag(out, field_no, 1);
                out.extend_from_slice(&b);
            }
            (5, cat) if def.repeated && (cat == 0 || cat == 3 || cat == 4) => {
                let elem_class = r.u8()?;
                if elem_class != cat && !(cat == 0 && elem_class == 0) {
                    return Err(format!(
                        "PROTO_ENCODE: packed element class {elem_class} does not match field category {cat}"
                    ));
                }
                let count = r.u32be()? as usize;
                let mut payload = Vec::new();
                for _ in 0..count {
                    match elem_class {
                        0 => {
                            let v = r.u64be()?;
                            write_varint(&mut payload, v);
                        }
                        3 => {
                            let b = r.take(4)?.to_vec();
                            payload.extend_from_slice(&b);
                        }
                        4 => {
                            let b = r.take(8)?.to_vec();
                            payload.extend_from_slice(&b);
                        }
                        _ => return Err(format!("PROTO_ENCODE: bad packed element class {elem_class}")),
                    }
                }
                write_tag(out, field_no, 2);
                write_varint(out, payload.len() as u64);
                out.extend_from_slice(&payload);
            }
            _ => {
                return Err(format!(
                    "PROTO_ENCODE: class {class} does not match schema category {} for field {field_no} of {}",
                    def.cat, t.name
                ));
            }
        }
    }
    Ok(())
}

pub fn encode_message(flat: &[u8]) -> Result<Vec<u8>, String> {
    let mut r = FlatReader::new(flat);
    if r.take(4)? != b"WPF1" {
        return Err("PROTO_FLAT: missing WPF1 magic".into());
    }
    let name_bytes = r.len_prefixed()?.to_vec();
    let name = String::from_utf8(name_bytes).map_err(|_| "PROTO_FLAT: type name is not utf8".to_string())?;
    let t = type_by_name(&name).ok_or_else(|| format!("PROTO_ENCODE: unknown type {name}"))?;
    let mut out = Vec::new();
    encode_entries(t, &mut r, &mut out, 0)?;
    Ok(out)
}

// ---------------------------------------------------------------------------
// Decode: protobuf wire -> WPF1 flat
// ---------------------------------------------------------------------------

struct WireReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> WireReader<'a> {
    fn remaining(&self) -> usize {
        self.buf.len() - self.pos
    }
    fn varint(&mut self) -> Result<u64, String> {
        let mut result: u64 = 0;
        let mut shift = 0u32;
        loop {
            if self.pos >= self.buf.len() {
                return Err("PROTO_DECODE: truncated varint".into());
            }
            let b = self.buf[self.pos];
            self.pos += 1;
            if shift == 63 {
                // 10th byte: only bit 0 may be set for a u64 varint.
                if b > 1 {
                    return Err("PROTO_DECODE: varint overflow".into());
                }
            }
            result |= ((b & 0x7f) as u64) << shift;
            if b & 0x80 == 0 {
                return Ok(result);
            }
            shift += 7;
            if shift > 63 {
                return Err("PROTO_DECODE: varint too long".into());
            }
        }
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.remaining() < n {
            return Err("PROTO_DECODE: truncated input".into());
        }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
    fn len_delimited(&mut self) -> Result<&'a [u8], String> {
        let n = self.varint()? as usize;
        self.take(n)
    }
}

fn emit_entry_header(out: &mut Vec<u8>, field_no: u32, class: u8) {
    write_u32be(out, field_no);
    out.push(class);
}

fn decode_entries(t: &ProtoTypeDef, r: &mut WireReader, out: &mut Vec<u8>, depth: usize) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err("PROTO_DECODE: nesting too deep".into());
    }
    while r.remaining() > 0 {
        let tag = r.varint()?;
        let wire_type = (tag & 7) as u8;
        let field_no = (tag >> 3) as u32;
        if field_no == 0 {
            return Err("PROTO_DECODE: field number 0".into());
        }
        let def = field_by_id(t, field_no);
        match def {
            None => {
                // Unknown field: carry it losslessly.
                emit_entry_header(out, field_no, 6);
                out.push(wire_type);
                match wire_type {
                    0 => {
                        let v = r.varint()?;
                        write_u64be(out, v);
                    }
                    2 => {
                        let bytes = r.len_delimited()?;
                        write_u32be(out, bytes.len() as u32);
                        out.extend_from_slice(bytes);
                    }
                    5 => {
                        let b = r.take(4)?.to_vec();
                        out.extend_from_slice(&b);
                    }
                    1 => {
                        let b = r.take(8)?.to_vec();
                        out.extend_from_slice(&b);
                    }
                    _ => return Err(format!("PROTO_DECODE: unsupported wire type {wire_type}")),
                }
            }
            Some(def) => match def.cat {
                0 => {
                    if wire_type == 0 {
                        let v = r.varint()?;
                        emit_entry_header(out, field_no, 0);
                        write_u64be(out, v);
                    } else if wire_type == 2 && def.repeated {
                        // Packed varints: expand to individual entries.
                        let payload = r.len_delimited()?.to_vec();
                        let mut pr = WireReader { buf: &payload, pos: 0 };
                        while pr.remaining() > 0 {
                            let v = pr.varint()?;
                            emit_entry_header(out, field_no, 0);
                            write_u64be(out, v);
                        }
                    } else {
                        return Err(format!(
                            "PROTO_DECODE: wire type {wire_type} for varint field {field_no} of {}",
                            t.name
                        ));
                    }
                }
                3 | 4 => {
                    let size = if def.cat == 3 { 4 } else { 8 };
                    let expect_wt = if def.cat == 3 { 5 } else { 1 };
                    if wire_type == expect_wt {
                        let b = r.take(size)?.to_vec();
                        emit_entry_header(out, field_no, if def.cat == 3 { 3 } else { 4 });
                        out.extend_from_slice(&b);
                    } else if wire_type == 2 && def.repeated {
                        let payload = r.len_delimited()?.to_vec();
                        if !payload.len().is_multiple_of(size) {
                            return Err(format!(
                                "PROTO_DECODE: packed fixed field {field_no} of {} has bad length",
                                t.name
                            ));
                        }
                        for chunk in payload.chunks(size) {
                            emit_entry_header(out, field_no, if def.cat == 3 { 3 } else { 4 });
                            out.extend_from_slice(chunk);
                        }
                    } else {
                        return Err(format!(
                            "PROTO_DECODE: wire type {wire_type} for fixed field {field_no} of {}",
                            t.name
                        ));
                    }
                }
                1 => {
                    if wire_type != 2 {
                        return Err(format!(
                            "PROTO_DECODE: wire type {wire_type} for bytes field {field_no} of {}",
                            t.name
                        ));
                    }
                    let bytes = r.len_delimited()?;
                    emit_entry_header(out, field_no, 1);
                    write_u32be(out, bytes.len() as u32);
                    out.extend_from_slice(bytes);
                }
                2 => {
                    if wire_type != 2 {
                        return Err(format!(
                            "PROTO_DECODE: wire type {wire_type} for message field {field_no} of {}",
                            t.name
                        ));
                    }
                    let payload = r.len_delimited()?.to_vec();
                    let sub = &PROTO_TYPES[def.sub as usize];
                    let mut nested = Vec::new();
                    let mut nr = WireReader { buf: &payload, pos: 0 };
                    decode_entries(sub, &mut nr, &mut nested, depth + 1)?;
                    emit_entry_header(out, field_no, 2);
                    write_u32be(out, nested.len() as u32);
                    out.extend_from_slice(&nested);
                }
                _ => return Err("PROTO_DECODE: bad schema category".into()),
            },
        }
    }
    Ok(())
}

pub fn decode_message(type_name: &str, wire: &[u8]) -> Result<Vec<u8>, String> {
    let t = type_by_name(type_name).ok_or_else(|| format!("PROTO_DECODE: unknown type {type_name}"))?;
    let mut out = Vec::with_capacity(wire.len() + 64);
    out.extend_from_slice(b"WPF1");
    write_u32be(&mut out, type_name.len() as u32);
    out.extend_from_slice(type_name.as_bytes());
    let mut r = WireReader { buf: wire, pos: 0 };
    decode_entries(t, &mut r, &mut out, 0)?;
    Ok(out)
}
