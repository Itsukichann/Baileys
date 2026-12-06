//! R-2: Noise_XX_25519_AESGCM_SHA256 handshake + 3-byte length framing,
//! a faithful port of `src/Utils/noise-handler.ts` (Baileys 7.0.2).
//!
//! Fidelity notes (all verified against the TS handler by
//! `native/noise-interop.test.mjs`):
//! - The transcript hash starts as the 32-byte protocol name
//!   `Noise_XX_25519_AESGCM_SHA256` zero-padded to 32 bytes (the TS
//!   `NOISE_MODE` string is exactly 32 bytes, so it is used unhashed).
//! - Handshake-phase encrypt/decrypt share ONE counter, reset by every
//!   `mix_into_key`; the AAD is the current transcript hash.
//! - `mix_into_key`: HKDF-SHA256(salt = current salt, ikm = shared
//!   secret, info = "") -> 64 bytes; salt = bytes[0..32],
//!   enc = dec = bytes[32..64].
//! - `finish_init`: transport enc = bytes[0..32], dec = bytes[32..64]
//!   of HKDF over an empty input; transport IVs are 12 bytes with the
//!   counter big-endian in the last 4; AAD is empty.
//! - Certificate verification reproduces 7.0.2's
//!   `verifyNoiseCertificateChain` EXACTLY (see `verify_cert_chain`),
//!   including its error strings. No key material is ever logged or
//!   embedded in error messages (§11 / GHSA-26m9-5cgg-jg63).

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use curve25519_dalek::constants::ED25519_BASEPOINT_POINT;
use curve25519_dalek::edwards::CompressedEdwardsY;
use curve25519_dalek::{MontgomeryPoint, Scalar};
use hkdf::Hkdf;
use sha2::{Digest, Sha256, Sha512};
use x25519_dalek::{PublicKey as X25519Public, StaticSecret};

/// WhatsApp's Noise root, from `WA_CERT_DETAILS` in `src/Defaults`.
pub const WA_ROOT_PUBLIC_KEY_HEX: &str =
    "142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b";
pub const WA_ROOT_SERIAL: u32 = 0;

/// Largest frame the 3-byte length prefix can declare.
pub const MAX_FRAME_SIZE: usize = 0x00FF_FFFF;
/// Hard cap on buffered inbound bytes: one maximal frame plus one
/// generous chunk of overshoot. The TS handler buffers without a cap;
/// ours only diverges on input that could never complete a legitimate
/// frame sequence, and errors (ending the connection) instead of
/// allocating without bound (design R-2 requirement).
pub const MAX_BUFFERED_BYTES: usize = 3 + MAX_FRAME_SIZE + 65_536;

const NOISE_MODE: &[u8; 32] = b"Noise_XX_25519_AESGCM_SHA256\0\0\0\0";

fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize().into()
}

fn hkdf64(salt: &[u8; 32], ikm: &[u8]) -> [u8; 64] {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut out = [0u8; 64];
    hk.expand(&[], &mut out).expect("64 is a valid HKDF length");
    out
}

fn generate_iv(counter: u32) -> [u8; 12] {
    let mut iv = [0u8; 12];
    iv[8..12].copy_from_slice(&counter.to_be_bytes());
    iv
}

fn aes_encrypt_gcm(plaintext: &[u8], key: &[u8; 32], iv: &[u8; 12], aad: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "NOISE_KEY_INVALID".to_string())?;
    cipher
        .encrypt(Nonce::from_slice(iv), Payload { msg: plaintext, aad })
        .map_err(|_| "NOISE_ENCRYPT_FAILED".to_string())
}

fn aes_decrypt_gcm(ciphertext: &[u8], key: &[u8; 32], iv: &[u8; 12], aad: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "NOISE_KEY_INVALID".to_string())?;
    cipher
        .decrypt(Nonce::from_slice(iv), Payload { msg: ciphertext, aad })
        .map_err(|_| "NOISE_DECRYPT_FAILED: unable to authenticate data".to_string())
}

fn shared_key(private: &[u8], public: &[u8]) -> Result<[u8; 32], String> {
    let priv_arr: [u8; 32] = private
        .try_into()
        .map_err(|_| "NOISE_KEY_INVALID: private key must be 32 bytes".to_string())?;
    let pub_arr: [u8; 32] = public
        .try_into()
        .map_err(|_| "NOISE_KEY_INVALID: public key must be 32 bytes".to_string())?;
    let secret = StaticSecret::from(priv_arr);
    Ok(secret.diffie_hellman(&X25519Public::from(pub_arr)).to_bytes())
}

/// Signature verification over Curve25519 keys, matching the exact
/// scheme libsignal's `Curve.verify` uses (curve25519-js, a ref10
/// `crypto_sign` port — NOT textbook XEdDSA): the signer clamps the
/// raw Curve25519 private key into an Ed25519 scalar, signs with the
/// resulting Edwards point A, and smuggles A's sign bit in the top
/// bit of the signature's last byte (S's byte 31, otherwise unused
/// since S < L < 2^252). Verification therefore: restores A's sign
/// bit from `signature[63]`, masks that bit back out of S, converts
/// the Montgomery public key to Edwards with that sign, and checks
/// the plain Ed25519 equation `[S]B == R + [H(R || A || M)]A`.
/// (A sign-0-only XEdDSA check rejects roughly half of these
/// signatures: the ones whose S carries the smuggled sign bit fail
/// the canonical-scalar check, and their A is the opposite point.)
fn xeddsa_verify(public: &[u8], message: &[u8], signature: &[u8]) -> bool {
    if public.len() != 32 || signature.len() != 64 {
        return false;
    }
    let pub_arr: [u8; 32] = public.try_into().unwrap();
    let sign_bit = (signature[63] >> 7) & 1;
    let mut s_bytes: [u8; 32] = signature[32..64].try_into().unwrap();
    s_bytes[31] &= 0x7F;
    let s = match Scalar::from_canonical_bytes(s_bytes).into_option() {
        Some(s) => s,
        None => return false,
    };
    let r_enc: [u8; 32] = signature[0..32].try_into().unwrap();
    let r_point = match CompressedEdwardsY(r_enc).decompress() {
        Some(p) => p,
        None => return false,
    };
    let a_ed = match MontgomeryPoint(pub_arr).to_edwards(sign_bit) {
        Some(p) => p,
        None => return false,
    };
    let a_enc = a_ed.compress().to_bytes();
    let mut hasher = Sha512::new();
    hasher.update(r_enc);
    hasher.update(a_enc);
    hasher.update(message);
    let k = Scalar::from_bytes_mod_order_wide(&hasher.finalize().into());
    ED25519_BASEPOINT_POINT * s == r_point + a_ed * k
}

// ---------------------------------------------------------------------------
// Minimal protobuf reader for the CertChain messages (WAProto.proto):
//   CertChain        { leaf = 1, intermediate = 2 : NoiseCertificate }
//   NoiseCertificate { details = 1 : bytes, signature = 2 : bytes }
//   Details          { serial = 1 : u32, issuerSerial = 2 : u32,
//                      key = 3 : bytes, notBefore = 4, notAfter = 5 }
// Only structural decoding lives here; presence is tracked because the
// TS verifier distinguishes "absent" from "zero".
// ---------------------------------------------------------------------------

struct ProtoReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> ProtoReader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn varint(&mut self) -> Result<u64, ()> {
        let mut result: u64 = 0;
        let mut shift = 0;
        loop {
            if self.pos >= self.buf.len() || shift > 63 {
                return Err(());
            }
            let byte = self.buf[self.pos];
            self.pos += 1;
            result |= ((byte & 0x7F) as u64) << shift;
            if byte & 0x80 == 0 {
                return Ok(result);
            }
            shift += 7;
        }
    }

    fn bytes(&mut self) -> Result<&'a [u8], ()> {
        let len = self.varint()? as usize;
        if self.pos + len > self.buf.len() {
            return Err(());
        }
        let out = &self.buf[self.pos..self.pos + len];
        self.pos += len;
        Ok(out)
    }

    fn skip(&mut self, wire: u64) -> Result<(), ()> {
        match wire {
            0 => {
                self.varint()?;
            }
            1 => {
                if self.pos + 8 > self.buf.len() {
                    return Err(());
                }
                self.pos += 8;
            }
            2 => {
                self.bytes()?;
            }
            5 => {
                if self.pos + 4 > self.buf.len() {
                    return Err(());
                }
                self.pos += 4;
            }
            _ => return Err(()),
        }
        Ok(())
    }

    /// Iterate fields: (field number, wire type, value) where value is
    /// the varint for wire 0 and the byte slice for wire 2.
    fn fields<F: FnMut(u64, u64, u64, &[u8]) -> Result<(), ()>>(&mut self, mut f: F) -> Result<(), ()> {
        while self.pos < self.buf.len() {
            let tag = self.varint()?;
            let (field, wire) = (tag >> 3, tag & 7);
            if field == 0 {
                return Err(());
            }
            match wire {
                0 => {
                    let v = self.varint()?;
                    f(field, wire, v, &[])?;
                }
                2 => {
                    let b = self.bytes()?;
                    f(field, wire, 0, b)?;
                }
                _ => {
                    self.skip(wire)?;
                    f(field, wire, 0, &[])?;
                }
            }
        }
        Ok(())
    }
}

#[derive(Default)]
struct CertDetails {
    serial: Option<u64>,
    issuer_serial: Option<u64>,
    key: Option<Vec<u8>>,
}

#[derive(Default)]
struct NoiseCert {
    details: Option<Vec<u8>>,
    signature: Option<Vec<u8>>,
}

fn parse_details(bytes: &[u8]) -> Result<CertDetails, ()> {
    let mut out = CertDetails::default();
    ProtoReader::new(bytes).fields(|field, wire, varint, slice| {
        match (field, wire) {
            (1, 0) => out.serial = Some(varint),
            (2, 0) => out.issuer_serial = Some(varint),
            (3, 2) => out.key = Some(slice.to_vec()),
            _ => {}
        }
        Ok(())
    })?;
    Ok(out)
}

fn parse_cert(bytes: &[u8]) -> Result<NoiseCert, ()> {
    let mut out = NoiseCert::default();
    ProtoReader::new(bytes).fields(|field, wire, _varint, slice| {
        match (field, wire) {
            (1, 2) => out.details = Some(slice.to_vec()),
            (2, 2) => out.signature = Some(slice.to_vec()),
            _ => {}
        }
        Ok(())
    })?;
    Ok(out)
}

struct ParsedCert {
    serial: u64,
    issuer_serial: u64,
    key: Vec<u8>,
    details_raw: Vec<u8>,
    signature: Vec<u8>,
}

fn parse_noise_certificate(cert: Option<NoiseCert>, name: &str) -> Result<ParsedCert, String> {
    let cert = match cert {
        Some(c) if c.details.as_deref().map(|d| !d.is_empty()).unwrap_or(false)
            && c.signature.as_deref().map(|s| !s.is_empty()).unwrap_or(false) =>
        {
            c
        }
        _ => return Err(format!("invalid noise {name} certificate")),
    };
    let details_raw = cert.details.unwrap();
    let signature = cert.signature.unwrap();
    let details = parse_details(&details_raw)
        .map_err(|_| format!("invalid noise {name} certificate details"))?;
    let serial = details
        .serial
        .ok_or_else(|| format!("noise {name} certificate is missing its serial"))?;
    let issuer_serial = details
        .issuer_serial
        .ok_or_else(|| format!("noise {name} certificate is missing its issuer serial"))?;
    let key = match details.key {
        Some(k) if !k.is_empty() => k,
        _ => return Err(format!("noise {name} certificate is missing its key")),
    };
    Ok(ParsedCert { serial, issuer_serial, key, details_raw, signature })
}

fn hex_decode(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap_or(0))
        .collect()
}

/// Full certificate-chain verification, exactly the 7.0.2 semantics of
/// `verifyNoiseCertificateChain` in `src/Utils/noise-handler.ts`:
/// - the intermediate names the root as its issuer (serial) and is
///   XEdDSA-signed by the root key over its raw Details bytes,
/// - the leaf names the intermediate as its issuer and is signed by
///   the intermediate key,
/// - the leaf key equals the server static key of this handshake.
/// `root_public`/`root_serial` default to WhatsApp's pinned root; a
/// custom root (the `noiseCertificateRoot` socket option) is how mock
/// and test servers are supported. Errors carry the TS strings.
pub fn verify_cert_chain(
    cert_chain: &[u8],
    server_static_key: &[u8],
    root_public: Option<&[u8]>,
    root_serial: Option<u32>,
) -> Result<(), String> {
    let root_key_vec;
    let root_public: &[u8] = match root_public {
        Some(k) => k,
        None => {
            root_key_vec = hex_decode(WA_ROOT_PUBLIC_KEY_HEX);
            &root_key_vec
        }
    };
    let root_serial = root_serial.unwrap_or(WA_ROOT_SERIAL) as u64;

    let mut leaf: Option<NoiseCert> = None;
    let mut intermediate: Option<NoiseCert> = None;
    let parsed_chain = ProtoReader::new(cert_chain).fields(|field, wire, _v, slice| {
        match (field, wire) {
            (1, 2) => leaf = Some(parse_cert(slice)?),
            (2, 2) => intermediate = Some(parse_cert(slice)?),
            _ => {}
        }
        Ok(())
    });
    if parsed_chain.is_err() {
        return Err("invalid noise certificate chain".to_string());
    }

    let intermediate = parse_noise_certificate(intermediate, "intermediate")?;
    if intermediate.issuer_serial != root_serial {
        return Err("noise intermediate certificate was not issued by the root".to_string());
    }
    if !xeddsa_verify(root_public, &intermediate.details_raw, &intermediate.signature) {
        return Err("noise intermediate certificate signature invalid".to_string());
    }

    let leaf = parse_noise_certificate(leaf, "leaf")?;
    if leaf.issuer_serial != intermediate.serial {
        return Err("noise leaf certificate was not issued by the intermediate".to_string());
    }
    if !xeddsa_verify(&intermediate.key, &leaf.details_raw, &leaf.signature) {
        return Err("noise certificate signature invalid".to_string());
    }
    if leaf.key != server_static_key {
        return Err("noise leaf certificate key does not match the server static key".to_string());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Noise state (lives inside the ConnectionCore, design rule B2).
// ---------------------------------------------------------------------------

struct TransportState {
    enc_key: [u8; 32],
    dec_key: [u8; 32],
    read_counter: u32,
    write_counter: u32,
}

pub struct NoiseState {
    hash: [u8; 32],
    salt: [u8; 32],
    enc_key: [u8; 32],
    dec_key: [u8; 32],
    counter: u32,
    ephemeral_private: Vec<u8>,
    intro_header: Vec<u8>,
    sent_intro: bool,
    in_bytes: Vec<u8>,
    transport: Option<TransportState>,
    cert_root_public: Option<Vec<u8>>,
    cert_root_serial: Option<u32>,
}

impl NoiseState {
    pub fn new(
        ephemeral_private: &[u8],
        ephemeral_public: &[u8],
        noise_header: &[u8],
        routing_info: Option<&[u8]>,
        cert_root_public: Option<&[u8]>,
        cert_root_serial: Option<u32>,
    ) -> Self {
        let hash = *NOISE_MODE;
        let mut state = Self {
            hash,
            salt: hash,
            enc_key: hash,
            dec_key: hash,
            counter: 0,
            ephemeral_private: ephemeral_private.to_vec(),
            intro_header: Vec::new(),
            sent_intro: false,
            in_bytes: Vec::new(),
            transport: None,
            cert_root_public: cert_root_public.map(|k| k.to_vec()),
            cert_root_serial,
        };
        state.intro_header = match routing_info {
            Some(routing) => {
                let mut header = Vec::with_capacity(7 + routing.len() + noise_header.len());
                header.extend_from_slice(b"ED");
                header.push(0);
                header.push(1);
                header.extend_from_slice(&(routing.len() as u32).to_be_bytes()[1..]);
                header.extend_from_slice(routing);
                header.extend_from_slice(noise_header);
                header
            }
            None => noise_header.to_vec(),
        };
        state.authenticate(noise_header);
        state.authenticate(ephemeral_public);
        state
    }

    pub fn authenticate(&mut self, data: &[u8]) {
        if self.transport.is_none() {
            let mut buf = Vec::with_capacity(32 + data.len());
            buf.extend_from_slice(&self.hash);
            buf.extend_from_slice(data);
            self.hash = sha256(&buf);
        }
    }

    fn local_hkdf(&self, data: &[u8]) -> ([u8; 32], [u8; 32]) {
        let out = hkdf64(&self.salt, data);
        let mut write = [0u8; 32];
        let mut read = [0u8; 32];
        write.copy_from_slice(&out[0..32]);
        read.copy_from_slice(&out[32..64]);
        (write, read)
    }

    pub fn mix_into_key(&mut self, data: &[u8]) {
        let (write, read) = self.local_hkdf(data);
        self.salt = write;
        self.enc_key = read;
        self.dec_key = read;
        self.counter = 0;
    }

    pub fn encrypt(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, String> {
        if let Some(t) = &mut self.transport {
            let counter = t.write_counter;
            t.write_counter = t.write_counter.wrapping_add(1);
            return aes_encrypt_gcm(plaintext, &t.enc_key, &generate_iv(counter), &[]);
        }
        let counter = self.counter;
        self.counter = self.counter.wrapping_add(1);
        let result = aes_encrypt_gcm(plaintext, &self.enc_key, &generate_iv(counter), &self.hash)?;
        self.authenticate(&result.clone());
        Ok(result)
    }

    pub fn decrypt(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>, String> {
        if let Some(t) = &mut self.transport {
            let counter = t.read_counter;
            t.read_counter = t.read_counter.wrapping_add(1);
            return aes_decrypt_gcm(ciphertext, &t.dec_key, &generate_iv(counter), &[]);
        }
        let counter = self.counter;
        self.counter = self.counter.wrapping_add(1);
        let result = aes_decrypt_gcm(ciphertext, &self.dec_key, &generate_iv(counter), &self.hash)?;
        self.authenticate(ciphertext);
        Ok(result)
    }

    /// The `processHandshake` of the TS handler, step for step. Returns
    /// the encrypted client static key (`keyEnc`) for the ClientFinish.
    pub fn process_handshake(
        &mut self,
        server_ephemeral: &[u8],
        server_static_enc: &[u8],
        server_payload_enc: &[u8],
        noise_private: &[u8],
        noise_public: &[u8],
    ) -> Result<Vec<u8>, String> {
        self.authenticate(server_ephemeral);
        let shared1 = shared_key(&self.ephemeral_private, server_ephemeral)?;
        self.mix_into_key(&shared1);

        let server_static = self.decrypt(server_static_enc)?;
        let shared2 = shared_key(&self.ephemeral_private, &server_static)?;
        self.mix_into_key(&shared2);

        let cert_chain = self.decrypt(server_payload_enc)?;
        // Error strings pass through unprefixed: the TS verifier throws
        // a Boom whose message is exactly these strings, and callers may
        // match on them.
        verify_cert_chain(
            &cert_chain,
            &server_static,
            self.cert_root_public.as_deref(),
            self.cert_root_serial,
        )?;

        let key_enc = self.encrypt(noise_public)?;
        let shared3 = shared_key(noise_private, server_ephemeral)?;
        self.mix_into_key(&shared3);
        Ok(key_enc)
    }

    pub fn finish_init(&mut self) {
        let (write, read) = self.local_hkdf(&[]);
        self.transport = Some(TransportState {
            enc_key: write,
            dec_key: read,
            read_counter: 0,
            write_counter: 0,
        });
    }

    pub fn encode_frame(&mut self, data: &[u8]) -> Result<Vec<u8>, String> {
        let data = if self.transport.is_some() {
            self.encrypt(data)?
        } else {
            data.to_vec()
        };
        let intro_len = if self.sent_intro { 0 } else { self.intro_header.len() };
        let mut frame = Vec::with_capacity(intro_len + 3 + data.len());
        if !self.sent_intro {
            frame.extend_from_slice(&self.intro_header);
            self.sent_intro = true;
        }
        frame.extend_from_slice(&(data.len() as u32).to_be_bytes()[1..]);
        frame.extend_from_slice(&data);
        Ok(frame)
    }

    /// Feed raw socket bytes; returns every complete frame's payload
    /// (decrypted when in transport state, raw before it) — the TS
    /// handler additionally decodes BinaryNodes in transport state,
    /// which stays the socket/codec layer's job in the hybrid design.
    pub fn feed_bytes(&mut self, chunk: &[u8]) -> Result<Vec<Vec<u8>>, String> {
        if self.in_bytes.len() + chunk.len() > MAX_BUFFERED_BYTES {
            self.in_bytes.clear();
            return Err("NOISE_FRAME_TOO_LARGE: buffered bytes exceed the maximum frame size".to_string());
        }
        self.in_bytes.extend_from_slice(chunk);
        let mut frames = Vec::new();
        loop {
            if self.in_bytes.len() < 3 {
                break;
            }
            let size = ((self.in_bytes[0] as usize) << 16)
                | ((self.in_bytes[1] as usize) << 8)
                | self.in_bytes[2] as usize;
            if size > MAX_FRAME_SIZE {
                self.in_bytes.clear();
                return Err("NOISE_FRAME_TOO_LARGE: declared frame size exceeds the maximum".to_string());
            }
            if self.in_bytes.len() < size + 3 {
                break;
            }
            let frame: Vec<u8> = self.in_bytes.drain(0..size + 3).collect();
            let payload = if self.transport.is_some() {
                self.decrypt(&frame[3..])?
            } else {
                frame[3..].to_vec()
            };
            frames.push(payload);
        }
        Ok(frames)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bench_gcm_decrypt() {
        let key = [7u8; 32];
        let ivv = [0u8; 12];
        for size in [16_384usize, 1_048_576usize] {
            let plain = vec![3u8; size];
            let ct = aes_encrypt_gcm(&plain, &key, &ivv, &[]).unwrap();
            let n = if size > 100_000 { 30 } else { 2000 };
            let t0 = std::time::Instant::now();
            for _ in 0..n {
                let out = aes_decrypt_gcm(&ct, &key, &ivv, &[]).unwrap();
                assert_eq!(out.len(), size);
            }
            let secs = t0.elapsed().as_secs_f64();
            println!(
                "rust aes-gcm decrypt {size}B: {:.0} ops/s ({:.0} MB/s)",
                n as f64 / secs,
                size as f64 * n as f64 / secs / 1e6
            );
        }
    }
}
