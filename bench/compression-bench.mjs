// R-8 bench: Rust compression bridge vs Node zlib (sync + async),
// plus an event-loop timer-drift probe on a 16 MB inflate.
//
//   BAILEYS_HYBRID_COMPRESSION=1 node bench/compression-bench.mjs
//
// Methodology: median-of-3 rounds; each round runs a fixed rep count
// and throughput is raw (uncompressed) bytes per second. The Rust
// path is the bridge one-shot (async, 64 KiB feed slices, yields
// between slices — the shipped shape, not a raw native loop).
import { deflate, deflateSync, inflate, inflateSync } from 'node:zlib'
import { promisify } from 'node:util'
import { compressHybrid, decompressHybrid } from '../lib/Hybrid/bridge.js'

const deflateAsync = promisify(deflate)
const inflateAsync = promisify(inflate)

const rng = seed => () => {
	seed |= 0
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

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

const median = xs => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]

const benchSync = (fn, reps) => {
	// warmup
	fn()
	const rounds = []
	for (let r = 0; r < 3; r++) {
		const t0 = process.hrtime.bigint()
		for (let i = 0; i < reps; i++) {
			fn()
		}

		rounds.push(Number(process.hrtime.bigint() - t0) / 1e9)
	}

	return median(rounds)
}

const benchAsync = async (fn, reps) => {
	await fn()
	const rounds = []
	for (let r = 0; r < 3; r++) {
		const t0 = process.hrtime.bigint()
		for (let i = 0; i < reps; i++) {
			await fn()
		}

		rounds.push(Number(process.hrtime.bigint() - t0) / 1e9)
	}

	return median(rounds)
}

const mbps = (bytes, reps, secs) => ((bytes * reps) / secs / 1e6).toFixed(1)

const probeDrift = async fn => {
	let maxDrift = 0
	let last = Date.now()
	const iv = setInterval(() => {
		const now = Date.now()
		maxDrift = Math.max(maxDrift, now - last - 5)
		last = now
	}, 5)
	try {
		await fn()
		// Keep the timer alive briefly after the operation: a delayed
		// interval callback is a macrotask, so clearing the interval
		// immediately after a synchronous block would discard the very
		// drift the probe exists to record (first version of this
		// probe reported 0 ms for a ~30 ms block for exactly that
		// reason).
		await new Promise(resolve => setTimeout(resolve, 30))
	} finally {
		clearInterval(iv)
	}

	return maxDrift
}

const run = async () => {
	if (process.env.BAILEYS_HYBRID_COMPRESSION !== '1') {
		throw new Error('run with BAILEYS_HYBRID_COMPRESSION=1')
	}

	console.log('size | op | node sync MB/s | node async MB/s | rust bridge MB/s | compressed bytes')
	for (const size of [64 * 1024, 1024 * 1024, 16 * 1024 * 1024]) {
		const data = makeData(size, size)
		const compressed = deflateSync(data)
		const reps = size <= 64 * 1024 ? 30 : size <= 1024 * 1024 ? 8 : 3

		const defSync = benchSync(() => deflateSync(data), reps)
		const defAsync = await benchAsync(() => deflateAsync(data), reps)
		const defRust = await benchAsync(() => compressHybrid(data, 'zlib'), reps)
		console.log(
			`${size} | deflate | ${mbps(size, reps, defSync)} | ${mbps(size, reps, defAsync)} | ${mbps(size, reps, defRust)} | ${compressed.length}`
		)

		const infSync = benchSync(() => inflateSync(compressed), reps)
		const infAsync = await benchAsync(() => inflateAsync(compressed), reps)
		const infRust = await benchAsync(() => decompressHybrid(compressed, 'zlib'), reps)
		console.log(
			`${size} | inflate | ${mbps(size, reps, infSync)} | ${mbps(size, reps, infAsync)} | ${mbps(size, reps, infRust)} | ${compressed.length}`
		)
	}

	// Event-loop probe on the 16 MB payload: a 5 ms timer's worst
	// drift while the inflate runs. The sync path is one call; the
	// Rust path is the async one-shot (chunked + yields).
	const data = makeData(16 * 1024 * 1024, 99)
	const compressed = deflateSync(data)
	const syncDrifts = []
	const rustDrifts = []
	for (let i = 0; i < 3; i++) {
		syncDrifts.push(await probeDrift(() => inflateSync(compressed)))
		rustDrifts.push(await probeDrift(() => decompressHybrid(compressed, 'zlib')))
	}

	console.log(
		`event-loop probe (16 MB inflate, 5 ms timer): node inflateSync worst drift median ${median(syncDrifts)} ms (runs ${syncDrifts.join(', ')}); ` +
			`rust bridge worst drift median ${median(rustDrifts)} ms (runs ${rustDrifts.join(', ')})`
	)
}

run().catch(e => {
	console.error(e)
	process.exit(1)
})
