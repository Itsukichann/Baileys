// R-8 parity harness: Rust compression utilities (bridge) vs Node zlib.
//
// Cross-implementation compatibility is the contract: Node-deflated
// bytes must inflate through Rust, Rust-deflated bytes must inflate
// through Node zlib, and both must reproduce the original bytes.
// Byte-identical compressed output is NOT required (and is not
// asserted) — deflate implementations may choose different block
// splits for the same level.
//
//   BAILEYS_HYBRID_COMPRESSION=1 node native/compression-parity.test.mjs
import assert from 'node:assert'
import { deflateSync, gunzipSync, gzipSync, inflateSync } from 'node:zlib'
import {
	compressHybrid,
	createCompressorHybrid,
	createDecompressorHybrid,
	decompressHybrid,
	getCompressionRoutingStats,
	resetCompressionRoutingStats
} from '../lib/Hybrid/bridge.js'

let checks = 0
const ok = (cond, label) => {
	assert.ok(cond, label)
	checks++
	console.log(`ok - ${label}`)
}

// Seeded RNG (mulberry32) so fixtures are reproducible.
const rng = seed => () => {
	seed |= 0
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

// Compressible-but-not-trivial data: repeated structured records with
// seeded variation, plus a random tail block per record.
const makeData = (size, seed = 7) => {
	const rand = rng(seed)
	const out = Buffer.alloc(size)
	let pos = 0
	let i = 0
	while (pos < size) {
		const line = Buffer.from(
			`{"id":${i},"jid":"${1000 + (i % 500)}@s.whatsapp.net","text":"history record ${i % 97} ${'x'.repeat(i % 31)}","ts":${1700000000 + i}}\n`
		)
		const n = Math.min(line.length, size - pos)
		line.copy(out, pos, 0, n)
		pos += n
		i++
		if (pos < size && i % 64 === 0) {
			const m = Math.min(256, size - pos)
			for (let j = 0; j < m; j++) {
				out[pos + j] = Math.floor(rand() * 256)
			}

			pos += m
		}
	}

	return out
}

const nodeCompress = (data, format) => (format === 'gzip' ? gzipSync(data) : deflateSync(data))
const nodeDecompress = (data, format) => (format === 'gzip' ? gunzipSync(data) : inflateSync(data))

const streamCompress = (data, format, chunkSize, options) => {
	const stream = createCompressorHybrid(format, options)
	assert.notEqual(stream, null, 'compressor stream must exist when the flag is on')
	const parts = []
	for (let off = 0; off < data.length; off += chunkSize) {
		parts.push(stream.update(data.subarray(off, Math.min(off + chunkSize, data.length))))
	}

	parts.push(stream.finish())
	return Buffer.concat(parts)
}

const streamDecompress = (data, format, chunkSize, options) => {
	const stream = createDecompressorHybrid(format, options)
	assert.notEqual(stream, null, 'decompressor stream must exist when the flag is on')
	const parts = []
	for (let off = 0; off < data.length; off += chunkSize) {
		parts.push(stream.update(data.subarray(off, Math.min(off + chunkSize, data.length))))
	}

	parts.push(stream.finish())
	return Buffer.concat(parts)
}

const expectThrowCode = async (name, fn, code) => {
	let thrown = null
	try {
		await fn()
	} catch (e) {
		thrown = e
	}

	ok(thrown !== null && String(thrown.message || thrown).includes(code), `${name}: throws ${code} (got ${thrown})`)
}

const run = async () => {
	// --- flag-off contract -------------------------------------------------
	delete process.env.BAILEYS_HYBRID_COMPRESSION
	resetCompressionRoutingStats()
	ok(createCompressorHybrid('zlib') === null, 'flag off: compressor returns null for the TS fallback')
	ok(createDecompressorHybrid('zlib') === null, 'flag off: decompressor returns null for the TS fallback')
	ok((await compressHybrid(Buffer.from('hello'))) === null, 'flag off: one-shot compress returns null')
	ok((await decompressHybrid(deflateSync(Buffer.from('hello')))) === null, 'flag off: one-shot decompress returns null')
	ok(getCompressionRoutingStats().nullReturns === 4, 'flag off: nullReturns stat moves')

	process.env.BAILEYS_HYBRID_COMPRESSION = '1'
	resetCompressionRoutingStats()

	// --- cross-implementation parity, both formats -------------------------
	const sizes = [0, 1, 100, 64 * 1024, 1024 * 1024]
	for (const format of ['zlib', 'gzip']) {
		for (const size of sizes) {
			const data = makeData(size, size + 11)
			const rustCompressed = await compressHybrid(data, format)
			assert.notEqual(rustCompressed, null)
			ok(nodeDecompress(rustCompressed, format).equals(data), `${format} ${size}B: Rust compress -> Node decompress`)
			const nodeCompressed = nodeCompress(data, format)
			const rustPlain = await decompressHybrid(nodeCompressed, format)
			ok(rustPlain !== null && rustPlain.equals(data), `${format} ${size}B: Node compress -> Rust decompress`)
			const roundTrip = await decompressHybrid(rustCompressed, format)
			ok(roundTrip !== null && roundTrip.equals(data), `${format} ${size}B: Rust round trip`)
		}
	}

	// --- 16 MB (zlib): the event-loop class of payload ----------------------
	{
		const data = makeData(16 * 1024 * 1024, 99)
		const rustCompressed = await compressHybrid(data, 'zlib')
		ok(nodeDecompress(rustCompressed, 'zlib').equals(data), 'zlib 16MB: Rust compress -> Node decompress')
		const rustPlain = await decompressHybrid(nodeCompress(data, 'zlib'), 'zlib')
		ok(rustPlain !== null && rustPlain.equals(data), 'zlib 16MB: Node compress -> Rust decompress')
	}

	// --- chunk boundaries ----------------------------------------------------
	{
		const data = makeData(8192, 5)
		for (const format of ['zlib', 'gzip']) {
			const compressed = streamCompress(data, format, 1)
			ok(nodeDecompress(compressed, format).equals(data), `${format}: 1-byte dribble compress, Node inflates`)
			const plain = streamDecompress(nodeCompress(data, format), format, 1)
			ok(plain.equals(data), `${format}: 1-byte dribble decompress`)
		}

		const big = makeData(300 * 1024, 6)
		const rand = rng(1234)
		const randomChunks = buf => {
			const parts = []
			for (let off = 0; off < buf.length; ) {
				const n = 1 + Math.floor(rand() * 70000)
				parts.push(buf.subarray(off, Math.min(off + n, buf.length)))
				off += n
			}

			return parts
		}
		const stream = createCompressorHybrid('zlib')
		const compressed = Buffer.concat([...randomChunks(big).map(c => stream.update(c)), stream.finish()])
		ok(inflateSync(compressed).equals(big), 'zlib: random-boundary compress, Node inflates')
		const dstream = createDecompressorHybrid('zlib')
		const plain = Buffer.concat([...randomChunks(deflateSync(big)).map(c => dstream.update(c)), dstream.finish()])
		ok(plain.equals(big), 'zlib: random-boundary decompress')
	}

	// --- corrupt / truncated --------------------------------------------------
	{
		const data = makeData(4096, 21)
		const corrupt = Buffer.from(deflateSync(data))
		corrupt[Math.floor(corrupt.length / 2)] ^= 0xff
		await expectThrowCode('zlib corrupt body', () => decompressHybrid(corrupt, 'zlib'), 'COMPRESSION_INFLATE')
		const good = deflateSync(data)
		await expectThrowCode(
			'zlib truncated',
			() => decompressHybrid(good.subarray(0, Math.floor(good.length / 2)), 'zlib'),
			'COMPRESSION_INFLATE'
		)
		const gz = Buffer.from(gzipSync(data))
		gz[gz.length - 5] ^= 0xff // CRC32 field of the trailer
		await expectThrowCode('gzip corrupt trailer CRC', () => decompressHybrid(gz, 'gzip'), 'COMPRESSION_INFLATE')
		await expectThrowCode(
			'gzip truncated',
			() => decompressHybrid(gzipSync(data).subarray(0, 12), 'gzip'),
			'COMPRESSION_INFLATE'
		)
		await expectThrowCode('garbage input', () => decompressHybrid(Buffer.from('not a zlib stream at all'), 'zlib'), 'COMPRESSION_INFLATE')
	}

	// --- zip-bomb cap -----------------------------------------------------------
	{
		const bomb = deflateSync(Buffer.alloc(4 * 1024 * 1024, 0))
		await expectThrowCode(
			'inflated cap exceeded (one-shot)',
			() => decompressHybrid(bomb, 'zlib', { maxOutputBytes: 1024 * 1024 }),
			'COMPRESSION_TOO_LARGE'
		)
		const stream = createDecompressorHybrid('zlib', { maxOutputBytes: 1024 * 1024 })
		let thrown = null
		try {
			for (let off = 0; off < bomb.length; off += 4096) {
				stream.update(bomb.subarray(off, Math.min(off + 4096, bomb.length)))
			}

			stream.finish()
		} catch (e) {
			thrown = e
		} finally {
			stream.destroy()
		}

		ok(
			thrown !== null && String(thrown.message || thrown).includes('COMPRESSION_TOO_LARGE'),
			`inflated cap exceeded (stream): throws COMPRESSION_TOO_LARGE (got ${thrown})`
		)
		// The same bomb under the default cap decompresses fully.
		const plain = await decompressHybrid(bomb, 'zlib')
		ok(plain !== null && plain.length === 4 * 1024 * 1024, 'bomb under default cap: decompresses fully')
	}

	// --- stream state discipline --------------------------------------------------
	{
		const stream = createCompressorHybrid('zlib')
		stream.update(Buffer.from('abc'))
		stream.finish()
		let thrown = null
		try {
			stream.update(Buffer.from('x'))
		} catch (e) {
			thrown = e
		}

		ok(thrown !== null, 'update after finish throws')
		const d = createDecompressorHybrid('zlib')
		ok(d.destroy() === true, 'destroy on a live stream returns true')
		ok(d.destroy() === false, 'second destroy returns false')
		const stats = getCompressionRoutingStats()
		ok(stats.rustCompresses > 0 && stats.rustDecompresses > 0, 'routing stats moved for Rust operations')
	}

	console.log(`\ncompression parity: ${checks} checks passed`)
}

run().catch(e => {
	console.error(e)
	process.exit(1)
})
