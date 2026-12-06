// R-1 tidy-up: encode crossover measurement. At which serialized size
// does the bridge (flatten -> Rust) encode start beating pure-TS encode?
// Same methodology as bench/codec-bench.mjs: TARGET_MS per run, median
// of 3 runs, both paths measured in the same process per workload.
process.env.BAILEYS_HYBRID_CODEC = '1'
import { encodeBinaryNode } from '../lib/WABinary/index.js'
import { encodeBinaryNodeHybrid, flattenNode } from '../lib/Hybrid/bridge.js'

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

function bench(fn, node) {
	for (let i = 0; i < 100; i++) fn(node)
	const rates = []
	for (let r = 0; r < RUNS; r++) {
		const start = performance.now()
		let n = 0
		while (performance.now() - start < TARGET_MS) {
			fn(node)
			n++
		}
		rates.push(n / ((performance.now() - start) / 1000))
	}
	return Math.round(median(rates))
}

const results = {}
for (const [name, makeNode] of Object.entries(workloads)) {
	const node = makeNode()
	const encodedBytes = encodeBinaryNode(node).length
	const flatBytes = flattenNode(node).length
	const tsOps = bench(encodeBinaryNode, node)
	const rustOps = bench(encodeBinaryNodeHybrid, node)
	results[name] = { encodedBytes, flatBytes, tsOps, rustOps, ratio: +(rustOps / tsOps).toFixed(2) }
}

if (process.argv.includes('--json')) {
	console.log(JSON.stringify(results, null, 2))
} else {
	console.table(
		Object.entries(results).map(([workload, r]) => ({
			workload,
			'encoded B': r.encodedBytes,
			'flat B': r.flatBytes,
			'TS ops/s': r.tsOps,
			'bridge ops/s': r.rustOps,
			ratio: r.ratio
		}))
	)
}
