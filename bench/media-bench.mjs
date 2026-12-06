// R-5 bench: TS media crypto vs Rust (bridge) media crypto.
// Same methodology as the earlier benches: median of 3 rounds, results
// consumed into a sink (R-3's dead-code-elimination lesson).
// Run AFTER `npm run build` and the native build:
//   node bench/media-bench.mjs
// TS reference = the exact primitives of src/Utils/messages-media.ts
// (getMediaKeys + node:crypto AES-256-CBC/HMAC), one-shot in memory —
// the fair comparison for the bridge's one-shot; the chunked bridge
// path is measured with 64 KiB chunks (the design's fixed chunk size
// class) feeding a session.
import { createCipheriv, createDecipheriv, createHash, createHmac } from 'node:crypto'
import { getMediaKeys } from '../lib/Utils/messages-media.js'
import {
	createMediaDecryptorHybrid,
	createMediaEncryptorHybrid,
	decryptMediaHybrid,
	encryptMediaHybrid
} from '../lib/Hybrid/bridge.js'

process.env.BAILEYS_HYBRID_MEDIA = '1'

const KEY = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex')
const TYPE = 'video'
const keys = await getMediaKeys(KEY, TYPE)

// The TS references implement the FULL TS semantics, including both
// SHA-256 passes on encrypt and the HMAC verification pass on decrypt
// (downloadEncryptedContent never decrypts without it) — anything less
// would flatter TS by omitting work the Rust path always does.
const tsEncrypt = pt => {
	const aes = createCipheriv('aes-256-cbc', keys.cipherKey, keys.iv)
	const ct = Buffer.concat([aes.update(pt), aes.final()])
	const mac = createHmac('sha256', keys.macKey).update(keys.iv).update(ct).digest().subarray(0, 10)
	const encFile = Buffer.concat([ct, mac])
	createHash('sha256').update(pt).digest()
	createHash('sha256').update(encFile).digest()
	return encFile
}
const tsDecrypt = encFile => {
	const mac = encFile.subarray(encFile.length - 10)
	const ct = encFile.subarray(0, encFile.length - 10)
	const expected = createHmac('sha256', keys.macKey).update(keys.iv).update(ct).digest().subarray(0, 10)
	if (!expected.equals(mac)) throw new Error('Media MAC mismatch')
	const aes = createDecipheriv('aes-256-cbc', keys.cipherKey, keys.iv)
	return Buffer.concat([aes.update(ct), aes.final()])
}

let sink = 0
const bench = (fn, bytes, seconds = 1.5) => {
	// median of 3 rounds of ops/s over a fixed time window
	const rounds = []
	for (let r = 0; r < 3; r++) {
		const end = performance.now() + seconds * 1000
		let ops = 0
		while (performance.now() < end) {
			sink += fn().length
			ops++
		}
		rounds.push(ops / seconds)
	}
	rounds.sort((a, b) => a - b)
	const opsPerSec = rounds[1]
	return { opsPerSec, mbPerSec: (opsPerSec * bytes) / 1e6 }
}

const fmt = (label, ts, rs, rsChunked) => {
	const f = r => `${Math.round(r.opsPerSec).toLocaleString()} ops/s (${r.mbPerSec.toFixed(1)} MB/s)`
	console.log(
		`${label}: TS ${f(ts)} | Rust one-shot ${f(rs)} (${(rs.opsPerSec / ts.opsPerSec).toFixed(2)}x)` +
			(rsChunked ? ` | Rust chunked ${f(rsChunked)} (${(rsChunked.opsPerSec / ts.opsPerSec).toFixed(2)}x)` : '')
	)
}

for (const size of [65_536, 1_048_576, 16_777_216]) {
	const pt = Buffer.alloc(size)
	for (let i = 0; i < size; i += 4096) pt[i] = i & 0xff
	const encFile = tsEncrypt(pt)

	const tsEnc = bench(() => tsEncrypt(pt), size)
	const rsEnc = bench(() => encryptMediaHybrid(KEY, TYPE, pt).encFile, size)
	const rsEncChunked = bench(() => {
		const enc = createMediaEncryptorHybrid(KEY, TYPE)
		let out = 0
		for (let off = 0; off < pt.length; off += 65_536) out += enc.update(pt.subarray(off, off + 65_536)).length
		const fin = enc.finish()
		enc.destroy()
		return Buffer.alloc(out + fin.finalChunk.length + fin.mac.length)
	}, size)
	fmt(`encrypt ${size} B`, tsEnc, rsEnc, rsEncChunked)

	const tsDec = bench(() => tsDecrypt(encFile), size)
	const rsDec = bench(() => decryptMediaHybrid(KEY, TYPE, encFile), size)
	const rsDecChunked = bench(() => {
		const dec = createMediaDecryptorHybrid(KEY, TYPE)
		let out = 0
		for (let off = 0; off < encFile.length; off += 65_536) out += dec.update(encFile.subarray(off, off + 65_536)).length
		out += dec.finish().length
		dec.destroy()
		return Buffer.alloc(out)
	}, size)
	fmt(`decrypt ${size} B`, tsDec, rsDec, rsDecChunked)
}

console.log(`sink=${sink}`)
