// R-5 parity harness: Rust media crypto (bridge) vs the TS media path.
//
// Reference = Baileys' own TS semantics, reproduced from
// src/Utils/messages-media.ts:
// - getMediaKeys: HKDF-SHA256(mediaKey, 112, info=`WhatsApp <X> Keys`),
//   iv = [0,16), cipherKey = [16,48), macKey = [48,80)
// - encrypt: AES-256-CBC(cipherKey, iv) over the plaintext (PKCS7),
//   file = ciphertext || HMAC-SHA256(macKey, iv || ciphertext)[0,10);
//   fileSha256 = sha256(plaintext), fileEncSha256 = sha256(file)
// - decrypt (full download): the MAC is verified BEFORE the final
//   plaintext block is released; mismatch -> 'Media MAC mismatch',
//   a tail that is not exactly one block + 10 MAC bytes ->
//   'Media file is truncated or malformed', MAC-valid empty file ->
//   'Media file is empty', bad PKCS7 padding -> decrypt error.
// Chunked decrypt emits plaintext before the MAC verdict (the TS
// transform does the same) — that data is UNTRUSTED until finish()
// completes without error; the harness asserts exactly that shape.
//
//   node native/media-parity.test.mjs
import assert from 'node:assert'
import { createCipheriv, createDecipheriv, createHash, createHmac } from 'node:crypto'
import { MEDIA_HKDF_KEY_MAPPING } from '../lib/Defaults/index.js'
import { getMediaKeys, hkdfInfoKey } from '../lib/Utils/messages-media.js'
import {
	createMediaDecryptorHybrid,
	createMediaEncryptorHybrid,
	decryptMediaHybrid,
	encryptMediaHybrid,
	getMediaKeysHybrid,
	getMediaRoutingStats,
	resetMediaRoutingStats
} from '../lib/Hybrid/bridge.js'

let passed = 0
const ok = name => {
	passed++
	console.log(`ok - ${name}`)
}

// Seeded RNG so payloads and chunk boundaries are reproducible.
const mulberry32 = seed => () => {
	seed |= 0
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const rng = mulberry32(0x9e3779b9)
const randBytes = n => {
	const b = Buffer.alloc(n)
	for (let i = 0; i < n; i++) b[i] = Math.floor(rng() * 256)
	return b
}
const randChunks = buf => {
	const chunks = []
	let off = 0
	while (off < buf.length) {
		const n = 1 + Math.floor(rng() * Math.min(buf.length - off, 70_000))
		chunks.push(buf.subarray(off, off + n))
		off += n
	}
	return chunks
}

// --- TS reference implementation (the semantics under test) ---
const tsEncrypt = async (mediaKey, type, plaintext) => {
	const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, type)
	const aes = createCipheriv('aes-256-cbc', cipherKey, iv)
	const ct = Buffer.concat([aes.update(plaintext), aes.final()])
	const mac = createHmac('sha256', macKey).update(iv).update(ct).digest().subarray(0, 10)
	const encFile = Buffer.concat([ct, mac])
	return {
		encFile,
		mac: Buffer.from(mac),
		fileSha256: createHash('sha256').update(plaintext).digest(),
		fileEncSha256: createHash('sha256').update(encFile).digest(),
		fileLength: plaintext.length
	}
}
const tsDecrypt = async (mediaKey, type, encFile) => {
	const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, type)
	const mac = encFile.subarray(encFile.length - 10)
	const ct = encFile.subarray(0, encFile.length - 10)
	const expected = createHmac('sha256', macKey).update(iv).update(ct).digest().subarray(0, 10)
	assert(expected.equals(mac), 'ts reference: mac must verify')
	const aes = createDecipheriv('aes-256-cbc', cipherKey, iv)
	return Buffer.concat([aes.update(ct), aes.final()])
}

// Fixed media key so every run is deterministic.
const MEDIA_KEY = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex')
const MEDIA_TYPES = Object.keys(MEDIA_HKDF_KEY_MAPPING)

// 1. Flag-off contract: everything returns null, TS stays the path.
assert.equal(process.env.BAILEYS_HYBRID_MEDIA, undefined)
assert.equal(getMediaKeysHybrid(MEDIA_KEY, 'image'), null)
assert.equal(encryptMediaHybrid(MEDIA_KEY, 'image', Buffer.from('x')), null)
assert.equal(decryptMediaHybrid(MEDIA_KEY, 'image', Buffer.alloc(26)), null)
assert.equal(createMediaEncryptorHybrid(MEDIA_KEY, 'image'), null)
assert.equal(createMediaDecryptorHybrid(MEDIA_KEY, 'image'), null)
ok('flag off -> all R-5 bridge entries return null (TS media path is the path)')
process.env.BAILEYS_HYBRID_MEDIA = '1'
resetMediaRoutingStats()

// 2. Key derivation parity for EVERY media type info string.
for (const type of MEDIA_TYPES) {
	const ts = await getMediaKeys(MEDIA_KEY, type)
	const rs = getMediaKeysHybrid(MEDIA_KEY, type)
	assert(rs, `keys for ${type}`)
	assert(rs.iv.equals(ts.iv), `iv parity ${type}`)
	assert(rs.cipherKey.equals(ts.cipherKey), `cipherKey parity ${type}`)
	assert(rs.macKey.equals(ts.macKey), `macKey parity ${type}`)
	assert.equal(hkdfInfoKey(type), `WhatsApp ${MEDIA_HKDF_KEY_MAPPING[type]} Keys`)
}
ok(`media keys parity for all ${MEDIA_TYPES.length} media types`)

// 3. One-shot cross-compat per type at block-edge sizes. The media
// encryption is deterministic (IV derives from the media key), so
// Rust and TS ciphertexts must be byte-identical, not just compatible.
for (const type of MEDIA_TYPES) {
	for (const size of [0, 1, 15, 16, 17, 1000]) {
		const pt = randBytes(size)
		const ts = await tsEncrypt(MEDIA_KEY, type, pt)
		const rs = encryptMediaHybrid(MEDIA_KEY, type, pt)
		assert(rs, `encrypt ${type}/${size}`)
		assert(rs.encFile.equals(ts.encFile), `enc bytes identical ${type}/${size}`)
		assert(rs.mac.equals(ts.mac), `mac identical ${type}/${size}`)
		assert(rs.fileSha256.equals(ts.fileSha256), `fileSha256 ${type}/${size}`)
		assert(rs.fileEncSha256.equals(ts.fileEncSha256), `fileEncSha256 ${type}/${size}`)
		assert.equal(rs.fileLength, size)
		assert((await tsDecrypt(MEDIA_KEY, type, rs.encFile)).equals(pt), `TS decrypts Rust ${type}/${size}`)
		assert(decryptMediaHybrid(MEDIA_KEY, type, ts.encFile).equals(pt), `Rust decrypts TS ${type}/${size}`)
	}
}
ok('one-shot cross-compat: every type x sizes {0,1,15,16,17,1000}, byte-identical ciphertext')

// 4. Large payloads, one-shot.
for (const size of [65_536, 1_048_576 + 13]) {
	const pt = randBytes(size)
	const ts = await tsEncrypt(MEDIA_KEY, 'video', pt)
	const rs = encryptMediaHybrid(MEDIA_KEY, 'video', pt)
	assert(rs.encFile.equals(ts.encFile), `enc identical ${size}`)
	assert(decryptMediaHybrid(MEDIA_KEY, 'video', ts.encFile).equals(pt), `Rust decrypts TS ${size}`)
	assert((await tsDecrypt(MEDIA_KEY, 'video', rs.encFile)).equals(pt), `TS decrypts Rust ${size}`)
}
ok('one-shot cross-compat at 64 KB and 1 MB+13')

// 5. Chunked encrypt with random boundaries == one-shot bytes.
{
	const pt = randBytes(300_001)
	const oneShot = encryptMediaHybrid(MEDIA_KEY, 'document', pt)
	const enc = createMediaEncryptorHybrid(MEDIA_KEY, 'document')
	assert(enc)
	const parts = []
	for (const chunk of randChunks(pt)) {
		parts.push(enc.update(chunk))
	}
	const fin = enc.finish()
	parts.push(fin.finalChunk, fin.mac)
	const joined = Buffer.concat(parts)
	assert(joined.equals(oneShot.encFile), 'chunked enc == one-shot enc')
	assert(fin.mac.equals(oneShot.mac), 'chunked mac')
	assert(fin.fileSha256.equals(oneShot.fileSha256), 'chunked fileSha256')
	assert(fin.fileEncSha256.equals(oneShot.fileEncSha256), 'chunked fileEncSha256')
	assert.equal(fin.fileLength, pt.length)
	assert((await tsDecrypt(MEDIA_KEY, 'document', joined)).equals(pt), 'TS decrypts chunked Rust output')
	enc.destroy()
}
ok('chunked encrypt (random boundaries) is byte-identical to one-shot and TS-decryptable')

// 6. Chunked decrypt with random boundaries, incl. a 1-byte dribble.
{
	const pt = randBytes(123_457)
	const { encFile } = await tsEncrypt(MEDIA_KEY, 'audio', pt)
	const dec = createMediaDecryptorHybrid(MEDIA_KEY, 'audio')
	const parts = []
	for (const chunk of randChunks(encFile)) {
		parts.push(dec.update(chunk))
	}
	parts.push(dec.finish())
	assert(Buffer.concat(parts).equals(pt), 'chunked decrypt == plaintext')
	dec.destroy()

	const small = Buffer.from('dribble me across the mac boundary')
	const encSmall = (await tsEncrypt(MEDIA_KEY, 'image', small)).encFile
	const dec2 = createMediaDecryptorHybrid(MEDIA_KEY, 'image')
	const parts2 = []
	for (let i = 0; i < encSmall.length; i++) {
		parts2.push(dec2.update(encSmall.subarray(i, i + 1)))
	}
	parts2.push(dec2.finish())
	assert(Buffer.concat(parts2).equals(small), '1-byte dribble decrypt')
	dec2.destroy()
}
ok('chunked decrypt (random boundaries + 1-byte dribble) round-trips TS-encrypted media')

// 7. Streaming trust semantics: plaintext IS emitted before the MAC
// verdict, and a corrupted MAC surfaces at finish() — never silently.
{
	const pt = randBytes(5000)
	const { encFile } = await tsEncrypt(MEDIA_KEY, 'image', pt)
	const corrupted = Buffer.from(encFile)
	corrupted[corrupted.length - 1] ^= 0xff
	const dec = createMediaDecryptorHybrid(MEDIA_KEY, 'image')
	const emitted = dec.update(corrupted)
	assert(emitted.length > 0, 'decryptor emits before the verdict (untrusted data)')
	assert.throws(() => dec.finish(), /MEDIA_MAC_MISMATCH/, 'finish must reject a corrupted MAC')
	dec.destroy()
}
ok('chunked decrypt emits untrusted plaintext, finish() rejects a corrupted MAC')

// 8. Negative cases, one-shot: every failure is a structured verdict.
{
	const pt = Buffer.from('mac failure taxonomy, all in one place')
	const { encFile } = await tsEncrypt(MEDIA_KEY, 'image', pt)
	const flipCt = Buffer.from(encFile)
	flipCt[3] ^= 1
	assert.throws(() => decryptMediaHybrid(MEDIA_KEY, 'image', flipCt), /MEDIA_MAC_MISMATCH/, 'bit-flipped ciphertext')
	const flipMac = Buffer.from(encFile)
	flipMac[flipMac.length - 2] ^= 1
	assert.throws(() => decryptMediaHybrid(MEDIA_KEY, 'image', flipMac), /MEDIA_MAC_MISMATCH/, 'bit-flipped MAC')
	assert.throws(
		() => decryptMediaHybrid(MEDIA_KEY, 'image', encFile.subarray(0, encFile.length - 1)),
		/MEDIA_TRUNCATED/,
		'dropped final byte'
	)
	assert.throws(() => decryptMediaHybrid(MEDIA_KEY, 'image', Buffer.alloc(0)), /MEDIA_TRUNCATED/, 'empty file')
	assert.throws(
		() => decryptMediaHybrid(MEDIA_KEY, 'image', encFile.subarray(0, encFile.length - 10)),
		/MEDIA_TRUNCATED/,
		'MAC stripped entirely'
	)
	const wrongKey = Buffer.from(MEDIA_KEY)
	wrongKey[0] ^= 0xff
	assert.throws(() => decryptMediaHybrid(wrongKey, 'image', encFile), /MEDIA_MAC_MISMATCH/, 'wrong media key')
	assert.throws(() => getMediaKeysHybrid(Buffer.alloc(0), 'image'), /MEDIA_BAD_INPUT/, 'empty media key')

	// MAC-valid empty file: a file that is only a correct MAC over zero
	// ciphertext bytes must report EMPTY, not MISMATCH (TS order).
	const { iv, macKey } = await getMediaKeys(MEDIA_KEY, 'image')
	const macOnly = createHmac('sha256', macKey).update(iv).digest().subarray(0, 10)
	assert.throws(() => decryptMediaHybrid(MEDIA_KEY, 'image', Buffer.from(macOnly)), /MEDIA_EMPTY/, 'MAC-only file')

	// Bad PKCS7 padding under a VALID mac -> decrypt verdict, not MAC.
	const { cipherKey } = await getMediaKeys(MEDIA_KEY, 'image')
	const aes = createCipheriv('aes-256-cbc', cipherKey, iv)
	aes.setAutoPadding(false)
	const badPadCt = Buffer.concat([aes.update(Buffer.alloc(16, 0x41)), aes.final()])
	const badPadMac = createHmac('sha256', macKey).update(iv).update(badPadCt).digest().subarray(0, 10)
	assert.throws(
		() => decryptMediaHybrid(MEDIA_KEY, 'image', Buffer.concat([badPadCt, badPadMac])),
		/MEDIA_DECRYPT/,
		'bad padding under a valid MAC'
	)
}
ok('one-shot negatives: MAC mismatch / truncated / empty / bad padding / wrong key are structured verdicts')

// 9. Negative cases, chunked decrypt: verdicts land at finish().
{
	const pt = randBytes(4096)
	const { encFile } = await tsEncrypt(MEDIA_KEY, 'video', pt)
	const dec = createMediaDecryptorHybrid(MEDIA_KEY, 'video')
	dec.update(encFile.subarray(0, encFile.length - 5))
	assert.throws(() => dec.finish(), /MEDIA_TRUNCATED/, 'stream ended 5 bytes early')
	dec.destroy()

	const dec2 = createMediaDecryptorHybrid(MEDIA_KEY, 'video')
	const flipped = Buffer.from(encFile)
	flipped[100] ^= 0x10
	dec2.update(flipped)
	assert.throws(() => dec2.finish(), /MEDIA_MAC_MISMATCH/, 'flipped ciphertext byte')
	dec2.destroy()
}
ok('chunked decrypt negatives: truncated stream and flipped byte reject at finish()')

// 10. No key material in any error string.
{
	const { encFile } = await tsEncrypt(MEDIA_KEY, 'image', Buffer.from('leak check'))
	try {
		decryptMediaHybrid(MEDIA_KEY, 'image', Buffer.from(encFile).fill(0))
		assert.fail('must throw')
	} catch (e) {
		assert(!String(e.message).includes(MEDIA_KEY.toString('hex')), 'error must not carry the media key')
		assert(!String(e.message).includes(MEDIA_KEY.toString('base64')), 'error must not carry the media key')
	}
}
ok('error strings carry no key material')

const stats = getMediaRoutingStats()
assert(stats.rustKeys > 0 && stats.rustEncrypts > 0 && stats.rustDecrypts > 0, 'routing stats must record Rust ops')
console.log(`media-parity: ${passed} groups passed, stats=${JSON.stringify(stats)}`)
