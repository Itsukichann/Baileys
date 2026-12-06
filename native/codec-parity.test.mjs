// Byte-parity harness for R-1: Rust WABinary codec vs the TS codec.
// Run AFTER `npm run build` and the native build (native/build.sh):
//   node native/codec-parity.test.mjs
// For every fixture: TS encode === Rust encode (byte-for-byte), TS decode
// of the Rust bytes === TS decode of the TS bytes, and Rust decode
// (via the WBF1 flat format + bridge unflatten) === TS decode.
import assert from 'node:assert'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const native = require('./index.node')
const { encodeBinaryNode, decodeBinaryNode, decodeDecompressedBinaryNode } = require('../lib/WABinary/index.js')
const bridge = require('../lib/Hybrid/bridge.js')

for (const fn of ['encodeNodeStanzaInto', 'encodeNodeStanzaSize', 'decodeNodeStanzaInto', 'decodeNodeStanzaSize']) {
	assert.equal(typeof native[fn], 'function', `native must export ${fn}`)
}
// The Vec-returning exports were removed in the into-buffer retrofit:
// returning a Vec through napi costs ~3 us/KB (R-3 measurement).
assert.equal(native.encodeNodeStanza, undefined, 'encodeNodeStanza must be removed (into-pattern only)')
assert.equal(native.decodeNodeStanza, undefined, 'decodeNodeStanza must be removed (into-pattern only)')
assert.equal(typeof bridge.flattenNode, 'function', 'bridge must export flattenNode')
assert.equal(typeof bridge.unflattenNode, 'function', 'bridge must export unflattenNode')

// The R-3 into-contract, as the bridge applies it: caller-provided
// output buffer, 0 = too small, exact *Size query, one retry.
const callInto = (intoFn, sizeFn, input, estimate) => {
	let out = Buffer.alloc(Math.max(estimate, 64))
	let written = intoFn(input, out)
	if (written === 0) {
		out = Buffer.alloc(sizeFn(input))
		written = intoFn(input, out)
		assert.ok(written > 0, 'into call must succeed after exact sizing')
	}
	return out.subarray(0, written)
}
const encodeNodeStanza = (flat) =>
	callInto((i, o) => native.encodeNodeStanzaInto(i, o), (i) => native.encodeNodeStanzaSize(i), flat, flat.length + 64)
const decodeNodeStanza = (stanza) =>
	callInto((i, o) => native.decodeNodeStanzaInto(i, o), (i) => native.decodeNodeStanzaSize(i), stanza, stanza.length * 2 + 1024)

const payload = (n) => new Uint8Array(n).map((_, i) => i % 251)
const jid = (u) => `${u}@s.whatsapp.net`

// Same node builders as bench/codec-bench.mjs (the Task 0 fixtures).
const encChild = (user) => ({
	tag: 'to',
	attrs: { jid: jid(user) },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg', mediamsg: '' }, content: payload(208) }]
})
const fixtures = {
	ack: { tag: 'ack', attrs: { id: '3EB0ABC123', class: 'message', to: jid('6281234567890'), participant: '' } },
	'text-1to1': {
		tag: 'message',
		attrs: { id: '3EB0DEF456', type: 'text', to: jid('6281234567890') },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: payload(208) }]
	},
	'fanout-8': {
		tag: 'message',
		attrs: { id: '3EB0GRP001', type: 'text', to: '120363012345678@g.us' },
		content: [
			{ tag: 'participants', attrs: {}, content: Array.from({ length: 8 }, (_, i) => encChild(`6281000000${i}`)) }
		]
	},
	'fanout-64': {
		tag: 'message',
		attrs: { id: '3EB0GRP002', type: 'text', to: '120363012345678@g.us' },
		content: [
			{
				tag: 'participants',
				attrs: {},
				content: Array.from({ length: 64 }, (_, i) => encChild(`628100000${String(i).padStart(2, '0')}`))
			}
		]
	},
	'appstate-patch': {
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
						content: [{ tag: 'patch', attrs: { type: 'regular' }, content: payload(1024) }]
					}
				]
			}
		]
	},
	// Edge cases
	'no-attrs-no-content': { tag: 'ping', attrs: {} },
	'empty-children': { tag: 'x', attrs: {}, content: [] },
	'empty-string-attr-and-content': { tag: 'x', attrs: { a: '' }, content: '' },
	'string-content-plain': { tag: 'body', attrs: {}, content: 'hello world, this is a plain string' },
	'string-content-jid': { tag: 'x', attrs: {}, content: '6281234567890@s.whatsapp.net' },
	'long-string-300': { tag: 'x', attrs: { note: 'a'.repeat(300) }, content: 'b'.repeat(300) },
	'long-string-70000': { tag: 'x', attrs: {}, content: 'c'.repeat(70000) },
	'long-string-32bit': { tag: 'x', attrs: {}, content: 'd'.repeat(1_100_000) },
	'unicode-string': { tag: 'x', attrs: { note: 'héllo wörld — ünïcode ✓' }, content: 'emoji-ish ☃ text' },
	'dict-single-token': { tag: 'message', attrs: { type: 'text' } },
	'dict-double-token': { tag: 'x', attrs: { name: 'regular', v: 'read-self' } },
	'token-beats-nibble': { tag: 'x', attrs: { v: '04' } },
	'nibble-even': { tag: 'x', attrs: { v: '1234' } },
	'nibble-odd': { tag: 'x', attrs: { v: '12345' } },
	'nibble-dash-dot': { tag: 'x', attrs: { v: '123-456.78' } },
	'hex-even': { tag: 'x', attrs: { v: 'ABCDEF12' } },
	'hex-odd': { tag: 'x', attrs: { v: 'ABC' } },
	'hex-mixed-with-digits': { tag: 'x', attrs: { v: '123ABC' } },
	'jid-plain': { tag: 'x', attrs: { jid: '6281234567890@s.whatsapp.net' } },
	'jid-device': { tag: 'x', attrs: { jid: '6281234567890:7@s.whatsapp.net' } },
	'jid-device-lid': { tag: 'x', attrs: { jid: '123456789012345:3@lid' } },
	'jid-hosted': { tag: 'x', attrs: { jid: '12345:2@hosted' } },
	'jid-agent': { tag: 'x', attrs: { jid: '123_5@s.whatsapp.net' } },
	'jid-empty-user': { tag: 'x', attrs: { jid: '@s.whatsapp.net' } },
	'jid-group': { tag: 'x', attrs: { jid: '120363012345678@g.us' } },
	'jid-broadcast': { tag: 'x', attrs: { jid: 'status@broadcast' } },
	'jid-as-content': { tag: 'participant', attrs: {}, content: '999888777:12@lid' },
	'bytes-0': { tag: 'enc', attrs: {}, content: payload(0) },
	'bytes-1': { tag: 'enc', attrs: {}, content: payload(1) },
	'bytes-255': { tag: 'enc', attrs: {}, content: payload(255) },
	'bytes-256': { tag: 'enc', attrs: {}, content: payload(256) },
	'bytes-300': { tag: 'enc', attrs: {}, content: payload(300) },
	'bytes-70000': { tag: 'enc', attrs: {}, content: payload(70000) },
	'bytes-32bit': { tag: 'enc', attrs: {}, content: payload(1_100_000) },
	'nested-deep': {
		tag: 'a',
		attrs: { depth: '0' },
		content: [
			{
				tag: 'b',
				attrs: { depth: '1' },
				content: [
					{
						tag: 'c',
						attrs: { depth: '2' },
						content: [{ tag: 'd', attrs: { depth: '3' }, content: 'bottom' }]
					}
				]
			}
		]
	},
	'many-attrs': {
		tag: 'x',
		attrs: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`attr${i}`, `value-${i}-not-a-token`]))
	}
}

// Deterministic generated nodes (seeded LCG) for breadth.
const stringPool = [
	'message', 'regular', 'read-self', '1234', 'ABCDEF', 'hello world', '6281234567890@s.whatsapp.net',
	'12345:9@lid', 'a'.repeat(280), 'some-plain-string', '0', 'true', 'w:gp2', '120363@g.us', '', 'x'
]
let seed = 42
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
const genNode = (depth) => {
	const node = { tag: stringPool[Math.floor(rnd() * 6)] === 'message' ? 'message' : `tag${Math.floor(rnd() * 50)}`, attrs: {} }
	const nAttrs = Math.floor(rnd() * 4)
	for (let i = 0; i < nAttrs; i++) node.attrs[`k${i}`] = stringPool[Math.floor(rnd() * stringPool.length)]
	const kind = rnd()
	if (kind < 0.35 && depth < 3) {
		node.content = Array.from({ length: Math.floor(rnd() * 4) }, () => genNode(depth + 1))
	} else if (kind < 0.6) {
		node.content = stringPool[Math.floor(rnd() * stringPool.length)]
	} else if (kind < 0.8) {
		node.content = payload(Math.floor(rnd() * 600))
	}
	return node
}
for (let i = 0; i < 200; i++) fixtures[`gen-${i}`] = genNode(0)

const canonical = (node) => {
	if (node === undefined || node === null) return node
	const content =
		node.content === undefined
			? undefined
			: typeof node.content === 'string'
				? { str: node.content }
				: node.content instanceof Uint8Array
					? { bytes: Buffer.from(node.content).toString('hex') }
					: node.content.map(canonical)
	return { tag: node.tag, attrs: node.attrs, content }
}

let checked = 0
for (const [name, node] of Object.entries(fixtures)) {
	const tsBytes = encodeBinaryNode(node)
	const rustBytes = Buffer.from(encodeNodeStanza(bridge.flattenNode(node)))
	assert.deepEqual(rustBytes, tsBytes, `[${name}] Rust encode must equal TS encode byte-for-byte`)

	const tsDecoded = await decodeBinaryNode(tsBytes)
	const tsDecodedFromRust = await decodeBinaryNode(rustBytes)
	assert.deepEqual(canonical(tsDecodedFromRust), canonical(tsDecoded), `[${name}] TS decode of Rust bytes must match`)

	const rustDecoded = bridge.unflattenNode(Buffer.from(decodeNodeStanza(tsBytes)))
	assert.deepEqual(canonical(rustDecoded), canonical(tsDecoded), `[${name}] Rust decode must match TS decode`)
	checked++
}

// Decode-only fixtures: FB_JID / INTEROP_JID are decode-side tags the TS
// encoder never emits, so craft the stanza bytes by hand.
// node: tag 'iq' (single-byte token 25), no attrs, string content via tag.
const craft = (contentBytes) => Buffer.from([0, 248, 2, 25, ...contentBytes])
const fbJid = craft([246, 252, 3, ...Buffer.from('bob'), 0, 5, 3]) // user 'bob', device 5, server token 3
const interopJid = craft([245, 252, 3, ...Buffer.from('amy'), 0, 2, 0, 9, 3]) // user, device 2, integrator 9
const waConstants = require('../lib/WABinary/constants.js')
for (const [name, bytes] of Object.entries({ fbJid, interopJid })) {
	const tsDecoded = decodeDecompressedBinaryNode(bytes.subarray(1), waConstants)
	const rustDecoded = bridge.unflattenNode(Buffer.from(decodeNodeStanza(bytes)))
	assert.deepEqual(canonical(rustDecoded), canonical(tsDecoded), `[${name}] Rust decode must match TS decode`)
	checked++
}

// Bridge entry: flag on -> Rust path, flag off -> TS fallback, same bytes.
process.env.BAILEYS_HYBRID_CODEC = '1'
assert.equal(bridge.isHybridEnabled('codec'), true)
for (const name of ['ack', 'fanout-64', 'appstate-patch']) {
	assert.deepEqual(bridge.encodeBinaryNodeHybrid(fixtures[name]), encodeBinaryNode(fixtures[name]), `bridge encode [${name}]`)
	const viaBridge = await bridge.decodeBinaryNodeHybrid(encodeBinaryNode(fixtures[name]))
	const viaTs = await decodeBinaryNode(encodeBinaryNode(fixtures[name]))
	assert.deepEqual(canonical(viaBridge), canonical(viaTs), `bridge decode [${name}]`)
}
delete process.env.BAILEYS_HYBRID_CODEC
assert.deepEqual(bridge.encodeBinaryNodeHybrid(fixtures.ack), encodeBinaryNode(fixtures.ack), 'bridge fallback encode')

console.log(`codec parity: all assertions passed (${checked} fixtures, encode + cross-decode + bridge)`)
