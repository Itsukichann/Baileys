// R-3 parity harness: Rust WAProto encode/decode (through the bridge)
// vs protobufjs (the WAProto static build), byte-for-byte on encode and
// structural on decode, incl. unknown-field preservation through the
// Rust path. Run after `npm run build`:
//   node native/proto-parity.test.mjs
import assert from 'node:assert'
import { proto } from '../WAProto/index.js'
import {
	__protoNativeDecodeForTesting,
	decodeProtoHybrid,
	encodeProtoHybrid,
	getProtoRoutingStats,
	resetProtoRoutingStats
} from '../lib/Hybrid/bridge.js'

process.env.BAILEYS_HYBRID_PROTO = '1'

let checks = 0
const ok = (cond, label) => {
	assert.ok(cond, label)
	checks++
}

// Canonicalize a protobufjs-shaped value for structural comparison:
// Long -> string, Uint8Array -> hex, undefined dropped, keys sorted.
const canon = (v) => {
	if (v === null || v === undefined) {
		return v
	}

	if (v instanceof Uint8Array) {
		return { $bytes: Buffer.from(v).toString('hex') }
	}

	if (typeof v === 'object') {
		if (typeof v.toString === 'function' && 'low' in v && 'high' in v && 'unsigned' in v) {
			return { $long: v.toString() }
		}

		if (Array.isArray(v)) {
			return v.map(canon)
		}

		const out = {}
		for (const k of Object.keys(v).sort()) {
			if (v[k] !== undefined) {
				out[k] = canon(v[k])
			}
		}

		return out
	}

	return v
}

const eqStruct = (a, b, label) => {
	assert.deepStrictEqual(canon(a), canon(b), label)
	checks++
}

const typeOf = (name) => name.split('.').reduce((acc, part) => acc[part], proto)

// Encode parity + cross-decode for one fixture object of a given type.
const fixture = (typeName, obj, label) => {
	const T = typeOf(typeName)
	const tsBytes = Buffer.from(T.encode(obj).finish())
	const rustBytes = encodeProtoHybrid(typeName, obj)
	ok(rustBytes.equals(tsBytes), `${label}: rust encode == ts encode (${typeName})`)
	// TS decode of rust bytes == TS decode of ts bytes
	eqStruct(T.decode(rustBytes), T.decode(tsBytes), `${label}: ts-decode(rust) == ts-decode(ts)`)
	// Rust decode of ts bytes == TS decode (structurally, minus unknowns)
	const rustObj = __protoNativeDecodeForTesting(typeName, tsBytes)
	eqStruct(rustObj, T.decode(tsBytes), `${label}: rust-decode == ts-decode`)
	// The routed hybrid decode (either path) must agree as well
	eqStruct(decodeProtoHybrid(typeName, tsBytes), T.decode(tsBytes), `${label}: hybrid-decode == ts-decode`)
	// Rust decode -> Rust encode round-trips the original bytes
	const rt = encodeProtoHybrid(typeName, rustObj)
	ok(rt.equals(tsBytes), `${label}: rust decode->encode round-trip`)
}

const B = (hex) => Buffer.from(hex, 'hex')
const bytes32 = B('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff')

// --- hand-built fixtures -------------------------------------------------
fixture('Message', { conversation: 'hello world' }, 'text')
fixture('Message', {}, 'empty message')
fixture('Message', { conversation: '' }, 'present empty string')
fixture(
	'Message',
	{
		extendedTextMessage: {
			text: 'quoted reply',
			contextInfo: {
				stanzaId: 'ABCD1234',
				participant: '12345@s.whatsapp.net',
				quotedMessage: { conversation: 'original' },
				forwardingScore: 3,
				isForwarded: true
			}
		}
	},
	'extended text + contextInfo'
)
fixture(
	'Message',
	{
		imageMessage: {
			url: 'https://mmg.whatsapp.net/v/t62.example',
			mimetype: 'image/jpeg',
			caption: 'a caption',
			fileSha256: bytes32,
			fileLength: 123456,
			mediaKey: bytes32,
			jpegThumbnail: Buffer.alloc(2048, 7),
			contextInfo: { forwardingScore: 0, isForwarded: false }
		}
	},
	'image stub'
)
fixture(
	'Message',
	{ videoMessage: { caption: 'vid', seconds: 42, gifPlayback: true, mimetype: 'video/mp4', fileLength: '9876543210' } },
	'video + uint64-as-string'
)
fixture(
	'Message',
	{ documentMessage: { title: 'doc.pdf', fileName: 'doc.pdf', caption: 'cap', pageCount: 7, mimetype: 'application/pdf' } },
	'document'
)
fixture('Message', { audioMessage: { seconds: 9, ptt: true, waveform: Buffer.alloc(64, 3), mimetype: 'audio/ogg; codecs=opus' } }, 'audio ptt')
fixture(
	'Message',
	{
		reactionMessage: {
			key: { remoteJid: '12345@s.whatsapp.net', fromMe: false, id: 'MSGID1' },
			text: '👍',
			senderTimestampMs: 1700000000123
		}
	},
	'reaction'
)
fixture(
	'Message',
	{
		protocolMessage: {
			type: 5, // HISTORY_SYNC_NOTIFICATION
			historySyncNotification: {
				fileSha256: bytes32,
				fileLength: 4096,
				mediaKey: bytes32,
				fileEncSha256: bytes32,
				directPath: '/v/t62.7118-24/hist.enc',
				syncType: 2
			},
			key: { remoteJid: 'status@broadcast', fromMe: true, id: 'HIST1' }
		}
	},
	'protocol history-sync notification'
)
fixture('Message', { ephemeralMessage: { message: { conversation: 'secret' } } }, 'ephemeral wrap')
fixture(
	'Message',
	{ viewOnceMessage: { message: { imageMessage: { caption: 'once', mimetype: 'image/jpeg', fileLength: 55 } } } },
	'view-once wrap'
)
fixture(
	'Message',
	{
		conversation: 'with ctx',
		messageContextInfo: { deviceListMetadataVersion: 2, messageSecret: bytes32 }
	},
	'messageContextInfo'
)
fixture(
	'Message',
	{ locationMessage: { degreesLatitude: -6.2088, degreesLongitude: 106.8456, name: 'Jakarta', address: 'somewhere' } },
	'location doubles'
)
fixture(
	'WebMessageInfo',
	{
		key: { remoteJid: '12345@s.whatsapp.net', fromMe: true, id: 'WMI1' },
		message: { conversation: 'stored message' },
		messageTimestamp: 1700000000,
		status: 3
	},
	'WebMessageInfo basic'
)
fixture(
	'WebMessageInfo',
	{
		key: { remoteJid: '999@g.us', fromMe: false, id: 'WMI2', participant: '12345@s.whatsapp.net' },
		message: { imageMessage: { caption: 'x', mimetype: 'image/jpeg', fileLength: 77 } },
		messageTimestamp: '1700000000999',
		pushName: 'Sender Name',
		broadcast: false
	},
	'WebMessageInfo group + string ts'
)
fixture('HandshakeMessage', { clientHello: { ephemeral: bytes32 } }, 'HandshakeMessage clientHello')
fixture(
	'ClientPayload',
	{ username: '12345', passive: true, userAgent: { platform: 1, appVersion: { primary: 2, secondary: 3000, tertiary: 0 } } },
	'ClientPayload partial'
)
fixture(
	'SyncdRecord',
	{ keyId: { id: bytes32 }, value: { blob: Buffer.from('syncd-value-bytes') }, index: { objectKeys: ['a', 'b'] } },
	'SyncdRecord app-state shape'
)
fixture(
	'Message',
	{ pollCreationMessage: { name: 'pick one', options: [{ optionName: 'a' }, { optionName: 'b' }], selectableOptionsCount: 1 } },
	'poll repeated nested'
)
fixture(
	'Message',
	{ imageMessage: { caption: 'scan', mimetype: 'image/jpeg', scanLengths: [100, 200, 300, 4000] } },
	'packed repeated uint32 (scanLengths)'
)
fixture(
	'Message',
	{ messageContextInfo: { deviceListMetadata: { senderKeyIndexes: [1, 2, 3], recipientKeyIndexes: [4, 5] }, deviceListMetadataVersion: 2 } },
	'packed repeated in DeviceListMetadata'
)

// --- unknown fields --------------------------------------------------------
// Trailing unknowns: varint (999), len-delim (500), fixed64 (700), fixed32 (701).
const varint = (v) => {
	const out = []
	let x = BigInt(v)
	do {
		let b = Number(x & 0x7fn)
		x >>= 7n
		if (x > 0n) b |= 0x80
		out.push(b)
	} while (x > 0n)
	return Buffer.from(out)
}

const baseMsg = Buffer.from(proto.Message.encode({ conversation: 'hi' }).finish())
const trailingUnknown = Buffer.concat([
	baseMsg,
	varint((999 << 3) | 0), varint(42),
	varint((500 << 3) | 2), varint(2), Buffer.from('zz'),
	varint((700 << 3) | 1), Buffer.from('0102030405060708', 'hex'),
	varint((701 << 3) | 5), Buffer.from('aabbccdd', 'hex')
])
{
	const obj = __protoNativeDecodeForTesting('Message', trailingUnknown)
	ok(Array.isArray(obj.$$unknown) && obj.$$unknown.length === 4, 'unknown: 4 unknown fields surfaced')
	eqStruct(obj.conversation, 'hi', 'unknown: known field intact')
	const re = encodeProtoHybrid('Message', obj)
	ok(re.equals(trailingUnknown), 'unknown: trailing unknowns byte-identical after rust round-trip')
	// the TS path drops them (documented protobufjs behaviour) — parity of
	// known content is what the TS comparison can offer
	const tsObj = proto.Message.decode(trailingUnknown)
	ok(!('$$unknown' in tsObj), 'unknown: ts decode has no unknown retention (premise check)')
}
// Interleaved unknown (between known fields): presence, not byte order.
{
	const wire = Buffer.concat([
		varint((999 << 3) | 0), varint(7),
		baseMsg,
		varint((500 << 3) | 2), varint(1), Buffer.from('q')
	])
	const obj = __protoNativeDecodeForTesting('Message', wire)
	ok(obj.$$unknown?.length === 2, 'unknown interleaved: both surfaced')
	const re = encodeProtoHybrid('Message', obj)
	const reDecoded = __protoNativeDecodeForTesting('Message', re)
	ok(reDecoded.$$unknown?.length === 2 && reDecoded.conversation === 'hi', 'unknown interleaved: survive re-encode')
}
// Unknown fields inside a nested message.
{
	const inner = Buffer.concat([
		Buffer.from(proto.Message.ImageMessage.encode({ caption: 'c' }).finish()),
		varint((888 << 3) | 0), varint(1)
	])
	const outer = Buffer.from(proto.Message.encode({ imageMessage: proto.Message.ImageMessage.decode(inner) }).finish())
	// note: the TS encode above already dropped the nested unknown; build the
	// outer wire manually instead: field 3 (imageMessage) len-delim = inner
	const manual = Buffer.concat([varint((3 << 3) | 2), varint(inner.length), inner])
	const obj = __protoNativeDecodeForTesting('Message', manual)
	ok(obj.imageMessage?.$$unknown?.length === 1, 'unknown nested: surfaced on the submessage')
	const re = encodeProtoHybrid('Message', obj)
	ok(re.equals(manual), 'unknown nested: byte-identical round-trip')
	ok(outer.length > 0, 'sanity')
}

// --- generated fixtures ------------------------------------------------------
// Seeded PRNG sampler over a representative subset of Message fields.
let seed = 0x2f6e2b1
const rnd = () => {
	seed = (seed * 1103515245 + 12345) & 0x7fffffff
	return seed / 0x7fffffff
}
const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
const rstr = () => pick(['', 'a', 'hello', 'multi word text', 'émoji 👍 string', 'x'.repeat(300)])
const rbytes = () => Buffer.from(Array.from({ length: Math.floor(rnd() * 40) }, () => Math.floor(rnd() * 256)))
const genMessage = (depth) => {
	const m = {}
	const kind = Math.floor(rnd() * 6)
	if (kind === 0) m.conversation = rstr()
	else if (kind === 1) m.extendedTextMessage = { text: rstr(), description: rstr() }
	else if (kind === 2) m.imageMessage = { caption: rstr(), mimetype: 'image/jpeg', fileLength: Math.floor(rnd() * 1e6), jpegThumbnail: rbytes() }
	else if (kind === 3) m.contactMessage = { displayName: rstr(), vcard: rstr() }
	else if (kind === 4) m.locationMessage = { degreesLatitude: rnd() * 180 - 90, degreesLongitude: rnd() * 360 - 180 }
	else m.reactionMessage = { text: rstr(), senderTimestampMs: Math.floor(rnd() * 2e12) }
	if (depth > 0 && rnd() < 0.4) {
		m.messageContextInfo = { deviceListMetadataVersion: Math.floor(rnd() * 5) }
	}

	if (depth > 0 && rnd() < 0.3) {
		const wrap = pick(['ephemeralMessage', 'viewOnceMessage'])
		return { [wrap]: { message: m } }
	}

	return m
}
for (let i = 0; i < 100; i++) {
	fixture('Message', genMessage(1), `generated #${i}`)
}

// Routing stats sanity: with the flag on and no size veto, fixtures used rust.
const stats = getProtoRoutingStats()
ok(stats.rustEncode > 0 && stats.rustDecode > 0, `routing stats show rust usage: ${JSON.stringify(stats)}`)
resetProtoRoutingStats()

console.log(`proto-parity: all assertions passed (${checks} checks)`)
