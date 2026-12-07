//! Media crypto — the byte work of `src/Utils/messages-media.ts`.
//!
//! Semantics reproduced exactly (the parity harness checks them against
//! the TS implementation):
//! - Keys: HKDF-SHA256(mediaKey, 112 bytes, info = `WhatsApp <X> Keys`),
//!   iv = expanded[0..16], cipherKey = expanded[16..48],
//!   macKey = expanded[48..80] (`getMediaKeys`).
//! - Encrypt: AES-256-CBC with PKCS7 padding; the file is
//!   `ciphertext || HMAC-SHA256(macKey, iv || ciphertext)[0..10]`;
//!   side outputs fileSha256 = SHA256(plaintext) and
//!   fileEncSha256 = SHA256(ciphertext || mac) (`encryptedStream`).
//! - Decrypt (full download): the trailing 10 bytes are the MAC. The
//!   decryptor holds back the final ciphertext block plus the MAC, so
//!   plaintext emitted by `update` is — exactly as with the TS
//!   transform — UNTRUSTED until `finish` verifies the MAC. `finish`
//!   fails loudly, in the TS order: truncated/malformed tail
//!   (`MEDIA_TRUNCATED`), MAC mismatch (`MEDIA_MAC_MISMATCH`), a
//!   MAC-valid file with no ciphertext (`MEDIA_EMPTY`), bad PKCS7
//!   padding (`MEDIA_DECRYPT`).
//!
//! Primitives come from established crates (aes for the block cipher,
//! sha2/hmac/hkdf from the noise module). CBC chaining and PKCS7 are thin mode glue
//! over the block cipher — the same treatment the noise module gave its XEdDSA glue;
//! the `cbc` crate was evaluated and not adopted (see the log
//! entry in IMPLEMENTATION_LOG.md). No key material is ever logged or embedded in an error.

use aes::cipher::{BlockDecrypt, BlockEncrypt, KeyInit};
use aes::Aes256;
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

pub const MAC_LEN: usize = 10;
const BLOCK: usize = 16;

pub struct MediaKeys {
    pub expanded: [u8; 112],
}

impl MediaKeys {
    pub fn iv(&self) -> &[u8] {
        &self.expanded[0..16]
    }
    pub fn cipher_key(&self) -> &[u8] {
        &self.expanded[16..48]
    }
    pub fn mac_key(&self) -> &[u8] {
        &self.expanded[48..80]
    }
}

pub fn derive_keys(media_key: &[u8], info: &str) -> Result<MediaKeys, String> {
    if media_key.is_empty() {
        return Err("MEDIA_BAD_INPUT: Cannot derive from empty media key".to_string());
    }
    let hk = Hkdf::<Sha256>::new(None, media_key);
    let mut expanded = [0u8; 112];
    hk.expand(info.as_bytes(), &mut expanded)
        .map_err(|_| "MEDIA_BAD_INPUT: hkdf expansion failed".to_string())?;
    Ok(MediaKeys { expanded })
}

fn hmac_init(mac_key: &[u8], iv: &[u8]) -> HmacSha256 {
    let mut h = <HmacSha256 as Mac>::new_from_slice(mac_key).expect("HMAC accepts any key length");
    h.update(iv);
    h
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

// ---------------------------------------------------------------------------
// Streaming encryption
// ---------------------------------------------------------------------------

pub struct MediaEncryptStream {
    cipher: Aes256,
    prev: [u8; BLOCK],
    pending: Vec<u8>,
    hmac: HmacSha256,
    sha_plain: Sha256,
    sha_enc: Sha256,
    plain_len: u64,
    finished: bool,
}

pub struct EncryptFinish {
    pub final_ct: Vec<u8>,
    pub mac: [u8; MAC_LEN],
    pub file_sha256: [u8; 32],
    pub file_enc_sha256: [u8; 32],
    pub file_length: u64,
}

impl MediaEncryptStream {
    pub fn new(keys: &MediaKeys) -> Self {
        let mut prev = [0u8; BLOCK];
        prev.copy_from_slice(keys.iv());
        MediaEncryptStream {
            cipher: Aes256::new_from_slice(keys.cipher_key()).expect("media cipher key is 32 bytes"),
            prev,
            pending: Vec::new(),
            hmac: hmac_init(keys.mac_key(), keys.iv()),
            sha_plain: Sha256::new(),
            sha_enc: Sha256::new(),
            plain_len: 0,
            finished: false,
        }
    }

    fn encrypt_blocks(&mut self, out: &mut Vec<u8>) {
        let full = self.pending.len() / BLOCK * BLOCK;
        for chunk in self.pending[..full].chunks_exact(BLOCK) {
            let mut block = [0u8; BLOCK];
            for i in 0..BLOCK {
                block[i] = chunk[i] ^ self.prev[i];
            }
            let mut generic = aes::Block::default();
            generic.copy_from_slice(&block);
            self.cipher.encrypt_block(&mut generic);
            self.prev.copy_from_slice(&generic);
            out.extend_from_slice(&generic);
        }
        self.pending.drain(..full);
    }

    pub fn update(&mut self, chunk: &[u8]) -> Result<Vec<u8>, String> {
        if self.finished {
            return Err("MEDIA_STATE: encrypt stream already finished".to_string());
        }
        self.sha_plain.update(chunk);
        self.plain_len += chunk.len() as u64;
        self.pending.extend_from_slice(chunk);
        let mut out = Vec::new();
        self.encrypt_blocks(&mut out);
        self.hmac.update(&out);
        self.sha_enc.update(&out);
        Ok(out)
    }

    pub fn finish(&mut self) -> Result<EncryptFinish, String> {
        if self.finished {
            return Err("MEDIA_STATE: encrypt stream already finished".to_string());
        }
        self.finished = true;
        // PKCS7: pad the remainder (0..15 bytes) to a full block; an
        // empty remainder still produces one full padding block.
        let pad = BLOCK - self.pending.len();
        let mut block = [0u8; BLOCK];
        block[..self.pending.len()].copy_from_slice(&self.pending);
        for b in &mut block[self.pending.len()..] {
            *b = pad as u8;
        }
        for i in 0..BLOCK {
            block[i] ^= self.prev[i];
        }
        let mut generic = aes::Block::default();
        generic.copy_from_slice(&block);
        self.cipher.encrypt_block(&mut generic);
        let final_ct = generic.to_vec();
        self.hmac.update(&final_ct);
        self.sha_enc.update(&final_ct);
        let mac_full = self.hmac.clone().finalize().into_bytes();
        let mut mac = [0u8; MAC_LEN];
        mac.copy_from_slice(&mac_full[..MAC_LEN]);
        self.sha_enc.update(mac);
        let mut file_sha256 = [0u8; 32];
        file_sha256.copy_from_slice(&self.sha_plain.clone().finalize());
        let mut file_enc_sha256 = [0u8; 32];
        file_enc_sha256.copy_from_slice(&self.sha_enc.clone().finalize());
        Ok(EncryptFinish {
            final_ct,
            mac,
            file_sha256,
            file_enc_sha256,
            file_length: self.plain_len,
        })
    }
}

// ---------------------------------------------------------------------------
// Streaming decryption (MAC-verifying; see the module header for the
// trust semantics of data emitted before `finish`).
// ---------------------------------------------------------------------------

pub struct MediaDecryptStream {
    cipher: Aes256,
    prev: [u8; BLOCK],
    /// Ciphertext received but not yet decrypted: the last full block
    /// (kept for padding), the 10 MAC bytes, and any partial block.
    pending: Vec<u8>,
    hmac: HmacSha256,
    decrypted_ct: u64,
    finished: bool,
}

impl MediaDecryptStream {
    pub fn new(keys: &MediaKeys) -> Self {
        let mut prev = [0u8; BLOCK];
        prev.copy_from_slice(keys.iv());
        MediaDecryptStream {
            cipher: Aes256::new_from_slice(keys.cipher_key()).expect("media cipher key is 32 bytes"),
            prev,
            pending: Vec::new(),
            hmac: hmac_init(keys.mac_key(), keys.iv()),
            decrypted_ct: 0,
            finished: false,
        }
    }

    fn decrypt_into(&mut self, ct: &[u8], out: &mut Vec<u8>) {
        debug_assert_eq!(ct.len() % BLOCK, 0);
        out.reserve(ct.len());
        for chunk in ct.chunks_exact(BLOCK) {
            let mut generic = aes::Block::default();
            generic.copy_from_slice(chunk);
            self.cipher.decrypt_block(&mut generic);
            let mut plain = [0u8; BLOCK];
            for i in 0..BLOCK {
                plain[i] = generic[i] ^ self.prev[i];
            }
            out.extend_from_slice(&plain);
            self.prev.copy_from_slice(chunk);
        }
    }

    pub fn update(&mut self, chunk: &[u8]) -> Result<Vec<u8>, String> {
        if self.finished {
            return Err("MEDIA_STATE: decrypt stream already finished".to_string());
        }
        self.pending.extend_from_slice(chunk);
        // Hold back the final block + the MAC: everything before that
        // is safe to decrypt (and HMAC) now.
        let keep = BLOCK + MAC_LEN;
        let avail = self.pending.len().saturating_sub(keep);
        let n = avail / BLOCK * BLOCK;
        if n == 0 {
            return Ok(Vec::new());
        }
        let head: Vec<u8> = self.pending.drain(..n).collect();
        self.hmac.update(&head);
        self.decrypted_ct += n as u64;
        let mut out = Vec::new();
        self.decrypt_into(&head, &mut out);
        Ok(out)
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, String> {
        if self.finished {
            return Err("MEDIA_STATE: decrypt stream already finished".to_string());
        }
        self.finished = true;
        // TS order (downloadEncryptedContent.final): the held-back tail
        // must be exactly whole blocks + the 10 MAC bytes, then the MAC
        // is checked, then emptiness, then padding.
        if self.pending.len() < MAC_LEN {
            return Err(
                "MEDIA_TRUNCATED: Media file is truncated or malformed".to_string(),
            );
        }
        let pending = std::mem::take(&mut self.pending);
        let split = pending.len() - MAC_LEN;
        let (ct_tail, mac) = pending.split_at(split);
        if ct_tail.len() % BLOCK != 0 {
            return Err(
                "MEDIA_TRUNCATED: Media file is truncated or malformed".to_string(),
            );
        }
        self.hmac.update(ct_tail);
        let expected = self.hmac.clone().finalize().into_bytes();
        if !ct_eq(&expected[..MAC_LEN], mac) {
            return Err("MEDIA_MAC_MISMATCH: Media MAC mismatch".to_string());
        }
        if self.decrypted_ct + ct_tail.len() as u64 == 0 {
            return Err("MEDIA_EMPTY: Media file is empty".to_string());
        }
        let mut out = Vec::new();
        self.decrypt_into(ct_tail, &mut out);
        // PKCS7 validation, mirroring Node's decipher.final().
        let pad = *out.last().expect("non-empty ciphertext checked above") as usize;
        if pad == 0 || pad > BLOCK || out.len() < pad {
            return Err("MEDIA_DECRYPT: bad PKCS7 padding".to_string());
        }
        if out[out.len() - pad..].iter().any(|&b| b as usize != pad) {
            return Err("MEDIA_DECRYPT: bad PKCS7 padding".to_string());
        }
        out.truncate(out.len() - pad);
        Ok(out)
    }
}

pub enum MediaSession {
    Enc(MediaEncryptStream),
    Dec(MediaDecryptStream),
}

// ---------------------------------------------------------------------------
// One-shot helpers (built on the streams, so semantics cannot drift).
// ---------------------------------------------------------------------------

/// Returns (ciphertext || mac, fileSha256, fileEncSha256).
pub fn encrypt_oneshot(
    keys: &MediaKeys,
    plaintext: &[u8],
) -> Result<(Vec<u8>, [u8; 32], [u8; 32]), String> {
    let mut stream = MediaEncryptStream::new(keys);
    let mut out = stream.update(plaintext)?;
    let fin = stream.finish()?;
    out.extend_from_slice(&fin.final_ct);
    out.extend_from_slice(&fin.mac);
    Ok((out, fin.file_sha256, fin.file_enc_sha256))
}

pub fn decrypt_oneshot(keys: &MediaKeys, enc_file: &[u8]) -> Result<Vec<u8>, String> {
    let mut stream = MediaDecryptStream::new(keys);
    let mut out = stream.update(enc_file)?;
    let tail = stream.finish()?;
    out.extend_from_slice(&tail);
    Ok(out)
}
