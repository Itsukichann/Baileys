// Bridge DECODE measurement (into-buffer) for the decode
// threshold decision, revisited. Measures decodeBinaryNodeHybrid (with the decode
// threshold forced to 0 so every stanza takes the native path) against
// the pure-TS decodeBinaryNode, same process per workload, same
// methodology as bench/codec-bench-crossover.mjs: TARGET_MS per run,
// median of 3 runs. Run after `npm run build` + the native build:
//   node bench/codec-decode-bench.mjs
process.env.BAILEYS_HYBRID_CODEC = '1'
process.env.BAILEYS_HYBRID_CODEC_DECODE_MIN_BYTES = '0'
import assert from 'node:assert'
import { encodeBinaryNode, decodeBinaryNode } from '../lib/WABinary/index.js'
import { decodeBinaryNodeHybrid, getCodecRoutingStats, resetCodecRoutingStats } from '../lib/Hybrid/bridge.js'

const RUNS = 3
const TARGET_MS = 800

const payload = (n) => new Uint8Array(n).map((_, i) => i % 251)
const jid = (user) => `${user}@s.whatsapp.net`

const encChild = (user, bytes = 208) => ({
	tag: 'to',
	attrs: { jid: jid(user) },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg', mediamsg: '' }, content: payload(bytes) }]
})

const fanout = (n) => () => ({
	tag: 'message',
	attrs: { id: '3EB0GRP00X', type: 'text', to: '120363012345678@g.us' },
	content: [
		{
			tag: 'participants',
			attrs: {},
			content: Array.from({ length: n }, (_, i) => encChild(`628100000${String(i).padStart(2, '0')}`))
		}
	]
})

const singlePayload = (bytes) => () => ({
	tag: 'message',
	attrs: { id: '3EB0DEF456', type: 'text', to: jid('6281234567890') },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: payload(bytes) }]
})

const workloads = {
	ack: () => ({
		tag: 'ack',
		attrs: { id: '3EB0ABC123', class: 'message', to: jid('6281234567890'), participant: '' }
	}),
	'text-1to1': () => ({
		tag: 'message',
		attrs: { id: '3EB0DEF456', type: 'text', to: jid('6281234567890') },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: payload(208) }]
	})
}
for (const n of [1, 2, 4, 8, 16, 32, 64]) workloads[`fanout-${n}`] = fanout(n)
for (const b of [512, 1024, 2048, 4096, 8192, 16384]) workloads[`payload-${b}`] = singlePayload(b)

const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]

async function bench(fn, buf) {
	for (let i = 0; i < 50; i++) await fn(buf)
	const rates = []
	for (let r = 0; r < RUNS; r++) {
		const start = performance.now()
		let n = 0
		while (performance.now() - start < TARGET_MS) {
			await fn(buf)
			n++
		}
		rates.push(n / ((performance.now() - start) / 1000))
	}
	return Math.round(median(rates))
}

const results = {}
for (const [name, makeNode] of Object.entries(workloads)) {
	const stanza = encodeBinaryNode(makeNode())
	const tsNode = await decodeBinaryNode(stanza)
	resetCodecRoutingStats()
	const rustNode = await decodeBinaryNodeHybrid(stanza)
	assert.equal(rustNode.tag, tsNode.tag, `${name}: hybrid decode must return the same root tag`)
	const stats = getCodecRoutingStats()
	assert.ok(stats.rustDecode > 0, `${name}: threshold 0 must route decode to Rust (stats: ${JSON.stringify(stats)})`)
	const tsOps = await bench(decodeBinaryNode, stanza)
	const rustOps = await bench(decodeBinaryNodeHybrid, stanza)
	results[name] = { stanzaBytes: stanza.length, tsOps, rustOps, ratio: +(rustOps / tsOps).toFixed(2) }
}

if (process.argv.includes('--json')) {
	console.log(JSON.stringify(results, null, 2))
} else {
	console.table(
		Object.entries(results).map(([workload, r]) => ({
			workload,
			'stanza B': r.stanzaBytes,
			'TS ops/s': r.tsOps,
			'bridge ops/s': r.rustOps,
			ratio: r.ratio
		}))
	)
}
