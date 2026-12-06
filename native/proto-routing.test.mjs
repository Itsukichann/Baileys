// R-3 routing + failure behaviour: flag gating, size thresholds,
// unknown-field routing override, native-error fallback, and malformed
// input handling (structured errors, never a crash — design §11).
// Run after `npm run build`: node native/proto-routing.test.mjs
import assert from 'node:assert'
import { proto } from '../WAProto/index.js'
import {
	__protoNativeDecodeForTesting,
	__setProtoEncodeForTesting,
	decodeProtoHybrid,
	encodeProtoHybrid,
	getProtoRoutingStats,
	resetProtoRoutingStats
} from '../lib/Hybrid/bridge.js'

const small = { conversation: 'hi' }
const big = {
	imageMessage: {
		caption: 'big',
		mimetype: 'image/jpeg',
		jpegThumbnail: Buffer.alloc(8192, 5),
		fileLength: 12345
	}
}
const tsEnc = (o) => Buffer.from(proto.Message.encode(o).finish())

// 1. flag off -> TS for everything
delete process.env.BAILEYS_HYBRID_PROTO
resetProtoRoutingStats()
assert.ok(encodeProtoHybrid('Message', big).equals(tsEnc(big)))
assert.strictEqual(getProtoRoutingStats().tsEncode, 1)
assert.strictEqual(getProtoRoutingStats().rustEncode, 0)

// 2. flag on, default thresholds: everything -> TS (Phase 4 measured
//    ruling: no crossover in the realistic size range; see bridge.ts)
process.env.BAILEYS_HYBRID_PROTO = '1'
resetProtoRoutingStats()
assert.ok(encodeProtoHybrid('Message', small).equals(tsEnc(small)))
assert.ok(encodeProtoHybrid('Message', big).equals(tsEnc(big)))
let stats = getProtoRoutingStats()
assert.strictEqual(stats.tsEncode, 2, JSON.stringify(stats))
assert.strictEqual(stats.rustEncode, 0, JSON.stringify(stats))

// 3. threshold override both directions
process.env.BAILEYS_HYBRID_PROTO_MIN_BYTES = '0'
resetProtoRoutingStats()
encodeProtoHybrid('Message', small)
assert.strictEqual(getProtoRoutingStats().rustEncode, 1)
process.env.BAILEYS_HYBRID_PROTO_MIN_BYTES = '100000000'
resetProtoRoutingStats()
encodeProtoHybrid('Message', big)
assert.strictEqual(getProtoRoutingStats().tsEncode, 1)
delete process.env.BAILEYS_HYBRID_PROTO_MIN_BYTES

// 4. unknown-carrying object always routes to Rust (TS would drop them),
//    even below the size threshold and even with a huge threshold override
process.env.BAILEYS_HYBRID_PROTO_MIN_BYTES = '100000000'
resetProtoRoutingStats()
const withUnknown = { conversation: 'hi', $$unknown: [{ field: 999, wireType: 0, value: 42 }] }
const out = encodeProtoHybrid('Message', withUnknown)
assert.strictEqual(getProtoRoutingStats().rustEncode, 1)
const back = __protoNativeDecodeForTesting('Message', out)
assert.strictEqual(back.$$unknown?.length, 1)
assert.strictEqual(back.$$unknown[0].value, 42)
delete process.env.BAILEYS_HYBRID_PROTO_MIN_BYTES

// 5. native encode error -> byte-identical TS fallback (threshold
//    forced to 0 so the Rust path is actually engaged)
process.env.BAILEYS_HYBRID_PROTO_MIN_BYTES = '0'
resetProtoRoutingStats()
__setProtoEncodeForTesting(() => {
	throw new Error('injected native failure')
})
assert.ok(encodeProtoHybrid('Message', big).equals(tsEnc(big)))
stats = getProtoRoutingStats()
assert.strictEqual(stats.nativeFallbacks, 1)
assert.strictEqual(stats.tsEncode, 1)
__setProtoEncodeForTesting(null)
delete process.env.BAILEYS_HYBRID_PROTO_MIN_BYTES

// 6. decode routing: default thresholds -> TS for all sizes; with the
//    decode threshold forced to 0, big wire -> Rust; always correct
resetProtoRoutingStats()
const smallWire = tsEnc(small)
const bigWire = tsEnc(big)
assert.strictEqual(decodeProtoHybrid('Message', smallWire).conversation, 'hi')
assert.strictEqual(decodeProtoHybrid('Message', bigWire).imageMessage.caption, 'big')
stats = getProtoRoutingStats()
assert.strictEqual(stats.tsDecode, 2, JSON.stringify(stats))
assert.strictEqual(stats.rustDecode, 0, JSON.stringify(stats))
process.env.BAILEYS_HYBRID_PROTO_DECODE_MIN_BYTES = '0'
resetProtoRoutingStats()
assert.strictEqual(decodeProtoHybrid('Message', bigWire).imageMessage.caption, 'big')
stats = getProtoRoutingStats()
assert.strictEqual(stats.rustDecode, 1, JSON.stringify(stats))
delete process.env.BAILEYS_HYBRID_PROTO_DECODE_MIN_BYTES

// 7. malformed wire: native decode surfaces a structured error, the
//    process survives, and the hybrid entry falls back to TS behaviour
//    (protobufjs also throws on truncation — the fallback must not
//    swallow a genuinely invalid message into a fake success)
assert.throws(() => __protoNativeDecodeForTesting('Message', Buffer.from([0x0a, 0x05, 0x68])), /PROTO_DECODE/)
assert.throws(() => __protoNativeDecodeForTesting('Message', Buffer.from([0x00])), /PROTO_DECODE/)
assert.throws(() => __protoNativeDecodeForTesting('Nope', smallWire), /PROTO_DECODE/)
// Small truncated wire takes the TS path, whose generated reader is
// lenient (clamps the final field) — parity with flag-off behaviour.
assert.strictEqual(decodeProtoHybrid('Message', Buffer.from([0x0a, 0x05, 0x68])).conversation, 'h')
// Big truncated wire, with decode forced onto the Rust path: the
// PROTO_DECODE verdict is surfaced, not masked by a lenient TS fallback.
const bigTruncated = Buffer.concat([Buffer.from([0x72, 0x88, 0x40]), Buffer.alloc(4096, 1)]).subarray(0, 2048)
process.env.BAILEYS_HYBRID_PROTO_DECODE_MIN_BYTES = '0'
assert.throws(() => decodeProtoHybrid('Message', bigTruncated), /PROTO_DECODE/)
delete process.env.BAILEYS_HYBRID_PROTO_DECODE_MIN_BYTES
const deep = Buffer.alloc(0)
// deeply nested garbage must error, not overflow the stack
let nested = Buffer.from([0x0a, 0x00])
for (let i = 0; i < 200; i++) {
	// wrap: field 40 (ephemeralMessage) len-delim around previous
	const tag = Buffer.from([0xc2, 0x02, nested.length])
	nested = Buffer.concat([tag, nested])
}
assert.throws(() => __protoNativeDecodeForTesting('Message', nested), /PROTO_DECODE/)
assert.ok(deep.length === 0)

console.log('proto-routing: all assertions passed')
