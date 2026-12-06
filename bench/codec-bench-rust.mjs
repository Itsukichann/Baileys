// R-1 benchmark: Rust WABinary codec through the hybrid bridge
// (flatten -> native encode / native decode -> unflatten), measured with
// exactly the Task 0 methodology (bench/codec-bench.mjs): same workloads,
// TARGET_MS per run, median of 3 runs. Compare against bench/BASELINE.md.
process.env.BAILEYS_HYBRID_CODEC = '1'
import { encodeBinaryNode } from '../lib/WABinary/index.js'
import { encodeBinaryNodeHybrid, decodeBinaryNodeHybrid } from '../lib/Hybrid/bridge.js'

const RUNS = 3
const TARGET_MS = 1500

const payload = (n) => new Uint8Array(n).map((_, i) => i % 251)
const jid = (user) => `${user}@s.whatsapp.net`

const encChild = (user) => ({
	tag: 'to',
	attrs: { jid: jid(user) },
	content: [
		{
			tag: 'enc',
			attrs: { v: '2', type: 'pkmsg', mediamsg: '' },
			content: payload(208)
		}
	]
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
	}),
	'fanout-8': () => ({
		tag: 'message',
		attrs: { id: '3EB0GRP001', type: 'text', to: '120363012345678@g.us' },
		content: [
			{
				tag: 'participants',
				attrs: {},
				content: Array.from({ length: 8 }, (_, i) => encChild(`6281000000${i}`))
			}
		]
	}),
	'fanout-64': () => ({
		tag: 'message',
		attrs: { id: '3EB0GRP002', type: 'text', to: '120363012345678@g.us' },
		content: [
			{
				tag: 'participants',
				attrs: {},
				content: Array.from({ length: 64 }, (_, i) => encChild(`628100000${String(i).padStart(2, '0')}`))
			}
		]
	}),
	'appstate-patch': () => ({
		tag: 'iq',
		attrs: { id: 'sync1', type: 'set', xmlns: 'urn:xmpp:whatsapp:sync', to: 's.whatsapp.net' },
		content: [
			{
				tag: 'sync',
				attrs: {},
				content: [
					{
						tag: 'collection',
						attrs: { name: 'regular', version: '1234', return_snapshot: 'false' },
						content: [
							{ tag: 'patch', attrs: { type: 'regular' }, content: payload(1024) }
						]
					}
				]
			}
		]
	})
}

const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]

async function benchEncode(makeNode) {
	const node = makeNode()
	for (let i = 0; i < 200; i++) encodeBinaryNodeHybrid(node)
	const rates = []
	let size = 0
	for (let r = 0; r < RUNS; r++) {
		const start = performance.now()
		let n = 0
		while (performance.now() - start < TARGET_MS) {
			size = encodeBinaryNodeHybrid(node).length
			n++
		}
		rates.push(n / ((performance.now() - start) / 1000))
	}
	return { opsPerSec: Math.round(median(rates)), bytes: size }
}

async function benchDecode(makeNode) {
	const buf = encodeBinaryNode(makeNode())
	for (let i = 0; i < 50; i++) await decodeBinaryNodeHybrid(buf)
	const rates = []
	for (let r = 0; r < RUNS; r++) {
		const start = performance.now()
		let n = 0
		while (performance.now() - start < TARGET_MS) {
			await decodeBinaryNodeHybrid(buf)
			n++
		}
		rates.push(n / ((performance.now() - start) / 1000))
	}
	return { opsPerSec: Math.round(median(rates)) }
}

const rssStart = process.memoryUsage().rss
const results = {}
for (const [name, makeNode] of Object.entries(workloads)) {
	const enc = await benchEncode(makeNode)
	const dec = await benchDecode(makeNode)
	results[name] = { encodedBytes: enc.bytes, encodeOpsPerSec: enc.opsPerSec, decodeOpsPerSec: dec.opsPerSec }
}
const rssEnd = process.memoryUsage().rss

const meta = {
	node: process.version,
	platform: `${process.platform}-${process.arch}`,
	rssStartMB: +(rssStart / 1048576).toFixed(1),
	rssEndMB: +(rssEnd / 1048576).toFixed(1)
}

if (process.argv.includes('--json')) {
	console.log(JSON.stringify({ meta, results }, null, 2))
} else {
	console.table(
		Object.entries(results).map(([workload, r]) => ({
			workload,
			bytes: r.encodedBytes,
			'encode ops/s': r.encodeOpsPerSec,
			'decode ops/s': r.decodeOpsPerSec
		}))
	)
	console.log(`RSS start ${meta.rssStartMB} MB -> end ${meta.rssEndMB} MB (node ${meta.node}, ${meta.platform})`)
}
