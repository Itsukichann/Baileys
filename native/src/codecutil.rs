//! R-8: compression utilities — streaming zlib/gzip inflate + deflate.
//!
//! The shared streaming core is [`ZlibDecompressor`]: the exact flate2
//! call discipline (64 KiB scratch, total_in/total_out accounting,
//! StreamEnd tracking) that R-6's history processor runs on. R-6 calls
//! this same type (see history.rs), so the history path and the
//! generic compression path cannot drift apart in how a zlib stream
//! is driven.
//!
//! Session semantics:
//! - Inflate carries a hard cap on TOTAL inflated bytes per stream
//!   (default 256 MiB — the R-6 zip-bomb guard, shared value). The cap
//!   is checked after every 64 KiB scratch chunk, before the bytes are
//!   appended to the caller's output, so a bomb is stopped at the cap
//!   plus at most one scratch chunk of work — never allocated whole.
//! - Internal scratch buffers are fixed at 64 KiB. The Vec returned by
//!   one update is proportional to what that update's input can
//!   produce (for inflate: bounded by the remaining cap); there is no
//!   cross-call output queue to grow without bound (B7).
//! - Errors are structured codes (B5): COMPRESSION_INFLATE /
//!   COMPRESSION_DEFLATE / COMPRESSION_TOO_LARGE / COMPRESSION_STATE /
//!   COMPRESSION_BAD_INPUT. A failed session is poisoned: later calls
//!   re-report the same verdict (the R-6 history discipline). No
//!   panics on adversarial input: every flate2 error is mapped, and
//!   the gzip adapters' `write` contracts are driven in a loop that
//!   treats a zero-progress write as a verdict, not a spin.
//!
//! Formats: `zlib` (RFC 1950, the format Baileys' WABinary + history
//! paths use) and `gzip` (RFC 1952, the format the link-preview path
//! decodes via Node's createGunzip). Raw DEFLATE is deliberately not
//! offered: the Phase 9 audit found no raw-format call site in src/,
//! and an unused format surface is attack surface without a consumer.
//! Gzip goes through flate2's write adapters (GzEncoder/GzDecoder);
//! zlib goes through the low-level Compress/Decompress pair, like R-6.

use flate2::write::{GzDecoder, GzEncoder};
use flate2::{Compress, Compression, Decompress, FlushCompress, FlushDecompress, Status};
use std::io::Write as _;

/// The R-6 zip-bomb guard value, shared: 256 MiB of inflated bytes
/// per stream unless the caller configures another cap.
pub const DEFAULT_MAX_INFLATED_BYTES: u64 = 256 * 1024 * 1024;

const SCRATCH: usize = 64 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CompressionFormat {
    Zlib,
    Gzip,
}

impl CompressionFormat {
    pub fn parse(name: &str) -> Result<Self, String> {
        match name {
            "zlib" => Ok(CompressionFormat::Zlib),
            "gzip" => Ok(CompressionFormat::Gzip),
            other => Err(format!(
                "COMPRESSION_BAD_INPUT: unknown compression format '{other}' (expected 'zlib' or 'gzip')"
            )),
        }
    }
}

// ---------------------------------------------------------------------------
// Shared zlib decompression core (R-6 + R-8)
// ---------------------------------------------------------------------------

/// One streaming zlib decompressor: a flate2 `Decompress` driven in
/// fixed-size scratch steps, reporting (consumed, produced, ended)
/// per call. This is the whole of the inflate *mechanism*; policy
/// (caps, parsing, batching) lives in the callers.
pub struct ZlibDecompressor {
    inner: Decompress,
    ended: bool,
}

impl ZlibDecompressor {
    pub fn new() -> Self {
        ZlibDecompressor {
            inner: Decompress::new(true),
            ended: false,
        }
    }

    pub fn ended(&self) -> bool {
        self.ended
    }

    /// Run the decompressor over `input` into `output`. With
    /// `finish=true` the call uses FlushDecompress::Finish (the
    /// caller is declaring end-of-input). Returns
    /// (consumed, produced, stream_ended). The error string is the
    /// backend's message; callers prefix their own code.
    pub fn run(
        &mut self,
        input: &[u8],
        output: &mut [u8],
        finish: bool,
    ) -> Result<(usize, usize, bool), String> {
        let before_in = self.inner.total_in();
        let before_out = self.inner.total_out();
        let status = self
            .inner
            .decompress(
                input,
                output,
                if finish {
                    FlushDecompress::Finish
                } else {
                    FlushDecompress::None
                },
            )
            .map_err(|e| e.to_string())?;
        if status == Status::StreamEnd {
            self.ended = true;
        }
        Ok((
            (self.inner.total_in() - before_in) as usize,
            (self.inner.total_out() - before_out) as usize,
            self.ended,
        ))
    }
}

impl Default for ZlibDecompressor {
    fn default() -> Self {
        Self::new()
    }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

pub(crate) enum InflateKind {
    Zlib(ZlibDecompressor),
    Gzip(Box<GzDecoder<Vec<u8>>>),
}

pub(crate) enum DeflateKind {
    Zlib(Compress),
    Gzip(Option<Box<GzEncoder<Vec<u8>>>>),
}

pub enum CompressionSession {
    Inflate {
        kind: InflateKind,
        total_out: u64,
        max_out: u64,
        finished: bool,
        error: Option<String>,
    },
    Deflate {
        kind: DeflateKind,
        finished: bool,
        error: Option<String>,
    },
}

impl CompressionSession {
    pub fn new_inflate(format: CompressionFormat, max_output_bytes: u64) -> Self {
        let kind = match format {
            CompressionFormat::Zlib => InflateKind::Zlib(ZlibDecompressor::new()),
            CompressionFormat::Gzip => InflateKind::Gzip(Box::new(GzDecoder::new(Vec::new()))),
        };
        CompressionSession::Inflate {
            kind,
            total_out: 0,
            max_out: if max_output_bytes == 0 {
                DEFAULT_MAX_INFLATED_BYTES
            } else {
                max_output_bytes
            },
            finished: false,
            error: None,
        }
    }

    pub fn new_deflate(format: CompressionFormat, level: u32) -> Result<Self, String> {
        if level > 9 {
            return Err(format!(
                "COMPRESSION_BAD_INPUT: level {level} out of range (0..=9)"
            ));
        }
        let compression = Compression::new(level);
        let kind = match format {
            CompressionFormat::Zlib => DeflateKind::Zlib(Compress::new(compression, true)),
            CompressionFormat::Gzip => {
                DeflateKind::Gzip(Some(Box::new(GzEncoder::new(Vec::new(), compression))))
            }
        };
        Ok(CompressionSession::Deflate {
            kind,
            finished: false,
            error: None,
        })
    }

    pub fn is_finished(&self) -> bool {
        match self {
            CompressionSession::Inflate { finished, .. } => *finished,
            CompressionSession::Deflate { finished, .. } => *finished,
        }
    }

    fn check_live(&self) -> Result<(), String> {
        let (finished, error) = match self {
            CompressionSession::Inflate {
                finished, error, ..
            } => (finished, error),
            CompressionSession::Deflate {
                finished, error, ..
            } => (finished, error),
        };
        if let Some(e) = error {
            return Err(e.clone());
        }
        if *finished {
            return Err(
                "COMPRESSION_STATE: stream already finished".to_string(),
            );
        }
        Ok(())
    }

    fn fail<T>(&mut self, err: String) -> Result<T, String> {
        match self {
            CompressionSession::Inflate { error, .. } => *error = Some(err.clone()),
            CompressionSession::Deflate { error, .. } => *error = Some(err.clone()),
        }
        Err(err)
    }

    pub fn update(&mut self, input: &[u8]) -> Result<Vec<u8>, String> {
        match self.update_inner(input) {
            Ok(v) => Ok(v),
            Err(e) => self.fail(e),
        }
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, String> {
        match self.finish_inner() {
            Ok(v) => Ok(v),
            Err(e) => self.fail(e),
        }
    }

    fn update_inner(&mut self, input: &[u8]) -> Result<Vec<u8>, String> {
        self.check_live()?;
        match self {
            CompressionSession::Inflate {
                kind,
                total_out,
                max_out,
                finished,
                ..
            } => inflate_update(kind, total_out, *max_out, finished, input),
            CompressionSession::Deflate { kind, .. } => deflate_update(kind, input),
        }
    }

    fn finish_inner(&mut self) -> Result<Vec<u8>, String> {
        self.check_live()?;
        match self {
            CompressionSession::Inflate {
                kind,
                total_out,
                max_out,
                finished,
                ..
            } => {
                let out = inflate_finish(kind, total_out, *max_out)?;
                *finished = true;
                Ok(out)
            }
            CompressionSession::Deflate { kind, finished, .. } => {
                let out = deflate_finish(kind)?;
                *finished = true;
                Ok(out)
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Inflate
// ---------------------------------------------------------------------------

fn check_cap(total_out: u64, max_out: u64) -> Result<(), String> {
    if total_out > max_out {
        return Err(format!(
            "COMPRESSION_TOO_LARGE: inflated size exceeds the {max_out} byte cap"
        ));
    }
    Ok(())
}

fn inflate_update(
    kind: &mut InflateKind,
    total_out: &mut u64,
    max_out: u64,
    _finished: &mut bool,
    input: &[u8],
) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::new();
    match kind {
        InflateKind::Zlib(dec) => {
            if dec.ended() {
                // Trailing bytes after the zlib stream end are ignored,
                // the R-6 history ruling (zlib trailer semantics; the
                // TS streaming inflater behaves the same on the
                // single-stream blobs WhatsApp sends).
                return Ok(out);
            }
            let mut rest = input;
            let mut scratch = vec![0u8; SCRATCH];
            loop {
                let (consumed, produced, ended) = dec
                    .run(rest, &mut scratch, false)
                    .map_err(|e| format!("COMPRESSION_INFLATE: {e}"))?;
                rest = &rest[consumed..];
                if produced > 0 {
                    *total_out += produced as u64;
                    check_cap(*total_out, max_out)?;
                    out.extend_from_slice(&scratch[..produced]);
                }
                if ended || (rest.is_empty() && produced < SCRATCH) {
                    break;
                }
                if consumed == 0 && produced == 0 {
                    break;
                }
            }
            Ok(out)
        }
        InflateKind::Gzip(dec) => {
            let mut offset = 0usize;
            while offset < input.len() {
                let n = dec
                    .write(&input[offset..])
                    .map_err(|e| format!("COMPRESSION_INFLATE: {e}"))?;
                if n == 0 {
                    // The single member (and its trailer) is complete;
                    // any remaining bytes are trailing data, ignored
                    // on the same ruling as the zlib path.
                    break;
                }
                offset += n;
                dec.flush()
                    .map_err(|e| format!("COMPRESSION_INFLATE: {e}"))?;
                let produced = std::mem::take(dec.get_mut());
                if !produced.is_empty() {
                    *total_out += produced.len() as u64;
                    check_cap(*total_out, max_out)?;
                    out.extend_from_slice(&produced);
                }
            }
            Ok(out)
        }
    }
}

fn inflate_finish(
    kind: &mut InflateKind,
    total_out: &mut u64,
    max_out: u64,
) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::new();
    match kind {
        InflateKind::Zlib(dec) => {
            if dec.ended() {
                return Ok(out);
            }
            let mut scratch = vec![0u8; SCRATCH];
            loop {
                let (_consumed, produced, ended) = dec
                    .run(&[], &mut scratch, true)
                    .map_err(|e| format!("COMPRESSION_INFLATE: {e}"))?;
                if produced > 0 {
                    *total_out += produced as u64;
                    check_cap(*total_out, max_out)?;
                    out.extend_from_slice(&scratch[..produced]);
                }
                if ended {
                    break;
                }
                if produced == 0 {
                    return Err(
                        "COMPRESSION_INFLATE: truncated zlib stream (no stream end)"
                            .to_string(),
                    );
                }
            }
            Ok(out)
        }
        InflateKind::Gzip(dec) => {
            // try_finish drives the stream to its end and verifies
            // the trailer CRC + ISIZE; a truncated or corrupt stream
            // fails here, never silently.
            dec.try_finish()
                .map_err(|e| format!("COMPRESSION_INFLATE: {e}"))?;
            let produced = std::mem::take(dec.get_mut());
            if !produced.is_empty() {
                *total_out += produced.len() as u64;
                check_cap(*total_out, max_out)?;
                out.extend_from_slice(&produced);
            }
            Ok(out)
        }
    }
}

// ---------------------------------------------------------------------------
// Deflate
// ---------------------------------------------------------------------------

fn deflate_update(kind: &mut DeflateKind, input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::new();
    match kind {
        DeflateKind::Zlib(comp) => {
            let mut rest = input;
            let mut scratch = vec![0u8; SCRATCH];
            loop {
                let before_in = comp.total_in();
                let before_out = comp.total_out();
                let status = comp
                    .compress(rest, &mut scratch, FlushCompress::None)
                    .map_err(|e| format!("COMPRESSION_DEFLATE: {e}"))?;
                let consumed = (comp.total_in() - before_in) as usize;
                let produced = (comp.total_out() - before_out) as usize;
                rest = &rest[consumed..];
                out.extend_from_slice(&scratch[..produced]);
                if status == Status::StreamEnd {
                    break;
                }
                if rest.is_empty() && produced < SCRATCH {
                    break;
                }
                if consumed == 0 && produced == 0 {
                    break;
                }
            }
            Ok(out)
        }
        DeflateKind::Gzip(enc) => {
            let enc = enc
                .as_mut()
                .ok_or_else(|| "COMPRESSION_STATE: gzip encoder already finished".to_string())?;
            enc.write_all(input)
                .map_err(|e| format!("COMPRESSION_DEFLATE: {e}"))?;
            // Sync-flush so every byte produced by this update is in
            // the caller's hands (the stream stays valid; a decoder
            // fed only up to a flush point can decode everything fed
            // so far).
            enc.flush()
                .map_err(|e| format!("COMPRESSION_DEFLATE: {e}"))?;
            Ok(std::mem::take(enc.get_mut()))
        }
    }
}

fn deflate_finish(kind: &mut DeflateKind) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::new();
    match kind {
        DeflateKind::Zlib(comp) => {
            let mut scratch = vec![0u8; SCRATCH];
            loop {
                let before_out = comp.total_out();
                let status = comp
                    .compress(&[], &mut scratch, FlushCompress::Finish)
                    .map_err(|e| format!("COMPRESSION_DEFLATE: {e}"))?;
                let produced = (comp.total_out() - before_out) as usize;
                out.extend_from_slice(&scratch[..produced]);
                if status == Status::StreamEnd {
                    break;
                }
                if produced == 0 {
                    return Err(
                        "COMPRESSION_DEFLATE: compressor made no progress finishing"
                            .to_string(),
                    );
                }
            }
            Ok(out)
        }
        DeflateKind::Gzip(enc) => {
            let enc = enc
                .take()
                .ok_or_else(|| "COMPRESSION_STATE: gzip encoder already finished".to_string())?;
            let rest = enc
                .finish()
                .map_err(|e| format!("COMPRESSION_DEFLATE: {e}"))?;
            out.extend_from_slice(&rest);
            Ok(out)
        }
    }
}
