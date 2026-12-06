// R-3: WAProto protobuf crossover measurement. At which message size
// does the bridge (flatten -> Rust encode / Rust decode -> unflatten)
// beat pure protobufjs? Same methodology as bench/codec-bench-
// crossover.mjs: TARGET_MS per run, median of 3, both paths in the
// same process. The bridge is forced onto the Rust path
// (thresholds = 0) and routing stats are asserted afterwards so the
// numbers can never silently be TS-in-disguise.
process.env.BAILEYS_HYBRID_PROTO = '1'
process.env.BAILEYS_HYBRID_PROTO_MIN_BYTES = '0'
process.env.BAILEYS_HYBRID_PROTO_DECODE_MIN_BYTES = '0'
import { proto } from '../WAProto/index.js'
import {
	__protoNativeDecodeForTesting,
	decodeProtoHybrid,
	encodeProtoHybrid,
	getProtoRoutingStats,
	resetProtoRoutingStats
} from '../lib/Hybrid/bridge.js'

const RUNS = 3
const TARGET_MS = 800
const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]

let sink = 0
function bench(fn, arg) {
	// Results are consumed into `sink`: an unused pure result lets V8
	// dead-code-eliminate the workload (the first run of this bench
	// reported protobufjs decoding 256 KB at 1.6M ops/s = 429 GB/s,
	// which is how that bug showed itself).
	for (let i = 0; i < 50; i++) sink += fn(arg)
	const rates = []
	for (let r = 0; r < RUNS; r++) {
		const start = performance.now()
		let n = 0
		while (performance.now() - start < TARGET_MS) {
			sink += fn(arg)
			n++
		}
		rates.push(n / ((performance.now() - start) / 1000))
	}
	return Math.round(median(rates))
}

const bytes32 = Buffer.alloc(32, 9)
const workloads = {
	'text-small': { conversation: 'hello world' },
	'extended-medium': {
		extendedTextMessage: {
			text: 'a longer quoted reply with some context attached to it',
			contextInfo: {
				stanzaId: 'ABCD1234',
				participant: '12345@s.whatsapp.net',
				quotedMessage: { conversation: 'original message being quoted here' },
				forwardingScore: 3,
				isForwarded: true
			}
		}
	},
	'image-2k': {
		imageMessage: {
			url: 'https://mmg.whatsapp.net/v/t62.example',
			mimetype: 'image/jpeg',
			caption: 'a caption',
			fileSha256: bytes32,
			fileLength: 123456,
			mediaKey: bytes32,
			jpegThumbnail: Buffer.alloc(2048, 7)
		}
	},
	'image-64k': {
		imageMessage: {
			url: 'https://mmg.whatsapp.net/v/t62.example',
			mimetype: 'image/jpeg',
			caption: 'big thumbnail payload',
			fileSha256: bytes32,
			fileLength: 7654321,
			mediaKey: bytes32,
			jpegThumbnail: Buffer.alloc(65536, 7)
		}
	},
	'contacts-50': {
		contactsArrayMessage: {
			displayName: '50 contacts',
			contacts: Array.from({ length: 50 }, (_, i) => ({
				displayName: `Contact ${i}`,
				vcard: `BEGIN:VCARD\nVERSION:3.0\nFN:Contact ${i}\nTEL:+1234567${String(i).padStart(3, '0')}\nEND:VCARD`
			}))
		}
	},
	'thumb-256k-synthetic': {
		imageMessage: {
			mimetype: 'image/jpeg',
			fileSha256: bytes32,
			mediaKey: bytes32,
			jpegThumbnail: Buffer.alloc(262144, 3)
		}
	}
}

const results = {}
for (const [name, msg] of Object.entries(workloads)) {
	const wire = Buffer.from(proto.Message.encode(msg).finish())
	resetProtoRoutingStats()
	const tsEnc = bench((m) => proto.Message.encode(m).finish().length, msg)
	const rsEnc = bench((m) => encodeProtoHybrid('Message', m).length, msg)
	const encStats = getProtoRoutingStats()
	const tsDec = bench((b) => (proto.Message.decode(b).conversation ? 1 : 2), wire)
	const rsDec = bench((b) => (__protoNativeDecodeForTesting('Message', b).conversation ? 1 : 2), wire)
	const routedDec = bench((b) => (decodeProtoHybrid('Message', b).conversation ? 1 : 2), wire)
	results[name] = {
		wireBytes: wire.length,
		tsEnc, rsEnc, encRatio: +(rsEnc / tsEnc).toFixed(2),
		tsDec, rsDec, decRatio: +(rsDec / tsDec).toFixed(2),
		routedDec,
		rustEncCalls: encStats.rustEncode
	}
}

console.table(
	Object.entries(results).map(([workload, r]) => ({
		workload,
		'wire B': r.wireBytes,
		'TS enc': r.tsEnc,
		'Rust enc': r.rsEnc,
		'enc ratio': r.encRatio,
		'TS dec': r.tsDec,
		'Rust dec': r.rsDec,
		'dec ratio': r.decRatio,
		'routed dec': r.routedDec
	}))
)
const disguised = Object.entries(results).filter(([, r]) => r.rustEncCalls === 0)
if (disguised.length) {
	console.error(`WARNING: workloads with zero rust encode calls: ${disguised.map(([n]) => n).join(', ')}`)
	process.exitCode = 1
}
if (process.argv.includes('--json')) {
	console.log(JSON.stringify(results, null, 2))
}
console.log('sink:', sink)
