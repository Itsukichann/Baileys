// Parity harness: Rust history-sync processor (bridge) vs the TS
// pipeline (zlib inflate + proto.HistorySync.decode +
// processHistoryMessage from src/Utils/history.ts).
//
// Fixtures are synthetic, built through the TS pipeline itself:
// HistorySync objects encoded with WAProto and compressed with zlib —
// no live WhatsApp account is involved. Equivalence is checked on a
// canonicalized deep-equal (Long -> string, Uint8Array -> hex,
// undefined dropped, keys sorted), the same canon as the proto-parity harness.
//
//   BAILEYS_HYBRID_HISTORY=1 node native/history-parity.test.mjs
import assert from 'node:assert'
import { deflateSync, inflateSync } from 'node:zlib'
import { proto } from '../WAProto/index.js'
import {
	getHistoryRoutingStats,
	processHistorySyncHybrid,
	resetHistoryRoutingStats
} from '../lib/Hybrid/bridge.js'
import { processHistoryMessage } from '../lib/Utils/history.js'

let checks = 0
const ok = (cond, label) => {
	assert.ok(cond, label)
	checks++
	console.log(`ok - ${label}`)
}

const canon = v => {
	if (v === null || v === undefined) {
		return v
	}

	if (typeof v === 'object' && v !== null && 'low' in v && 'high' in v && 'unsigned' in v) {
		return `long:${v.toString()}`
	}

	if (v instanceof Uint8Array) {
		return `bytes:${Buffer.from(v).toString('hex')}`
	}

	if (Array.isArray(v)) {
		return v.map(canon)
	}

	if (typeof v === 'object') {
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

const tsReference = compressed => processHistoryMessage(proto.HistorySync.decode(inflateSync(compressed)))

const blob = obj => deflateSync(Buffer.from(proto.HistorySync.encode(obj).finish()))

const expectEqual = async (name, compressed, options) => {
	const expected = tsReference(compressed)
	const actual = await processHistorySyncHybrid(compressed, options)
	assert.notEqual(actual, null, `${name}: hybrid returned null (flag/native off?)`)
	assert.deepStrictEqual(canon(actual), canon(expected), `${name}: canonical deep-equal`)
	ok(true, `${name}: equivalence`)
	return actual
}

const expectThrow = async (name, compressed, code, options) => {
	let thrown = null
	try {
		await processHistorySyncHybrid(compressed, options)
	} catch (e) {
		thrown = e
	}

	ok(thrown !== null && String(thrown.message || thrown).includes(code), `${name}: throws ${code} (got ${thrown})`)
}

// --- fixture builders -----------------------------------------------------

const msg = (remoteJid, id, ts, extra = {}) => ({
	message: {
		key: { remoteJid, fromMe: false, id },
		messageTimestamp: ts,
		message: { conversation: `text ${id}` },
		...extra
	},
	msgOrderId: ts
})

const smallRecent = () => ({
	syncType: proto.HistorySync.HistorySyncType.RECENT,
	progress: 25,
	conversations: [
		{
			// PN chat carrying a lidJid -> per-chat mapping (isPn branch)
			id: '111@s.whatsapp.net',
			lidJid: '111@lid',
			displayName: 'Alice',
			messages: [
				msg('111@s.whatsapp.net', 'A1', 1_700_000_001),
				msg('111@s.whatsapp.net', 'A2', 1_700_000_002, {
					key: { remoteJid: '111@s.whatsapp.net', fromMe: true, id: 'A2' }
				})
			]
		},
		{
			// LID chat carrying a pnJid -> per-chat mapping (isLid branch)
			id: '222@lid',
			pnJid: '222@s.whatsapp.net',
			name: 'Bob',
			messages: [msg('222@lid', 'B1', 1_700_000_010)]
		},
		{
			// LID chat without pnJid: PN must be recovered from the
			// userReceipt of an outgoing message (fallback branch)
			id: '333@lid',
			messages: [
				msg('333@lid', 'C1', 1_700_000_020, {
					key: { remoteJid: '333@lid', fromMe: true, id: 'C1' },
					userReceipt: [{ userJid: '333@s.whatsapp.net', receiptTimestamp: 1_700_000_021 }]
				}),
				msg('333@lid', 'C2', 1_700_000_022)
			]
		},
		{
			// group chat with a BIZ privacy stub message -> stub contact
			id: '444@g.us',
			name: 'Group',
			messages: [
				msg('444@g.us', 'D1', 1_700_000_030, {
					key: { remoteJid: '444@g.us', fromMe: false, id: 'D1', participant: '555@s.whatsapp.net' },
					messageStubType: proto.WebMessageInfo.StubType.BIZ_PRIVACY_MODE_TO_BSP,
					messageStubParameters: ['Biz Name']
				})
			]
		}
	],
	phoneNumberToLidMappings: [
		{ pnJid: '999@s.whatsapp.net', lidJid: '999@lid' },
		{ pnJid: '888@s.whatsapp.net' } // no lidJid -> skipped by TS
	]
})

// Seeded RNG (mulberry32) so the large fixture is reproducible.
const rng = seed => () => {
	seed |= 0
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const largeFixture = (conversations, perChat) => {
	const rand = rng(42)
	const convs = []
	for (let i = 0; i < conversations; i++) {
		const isLid = i % 3 === 0
		const id = isLid ? `${1000 + i}@lid` : `${1000 + i}@s.whatsapp.net`
		const messages = []
		for (let j = 0; j < perChat; j++) {
			messages.push(
				msg(id, `M${i}-${j}`, 1_700_000_000 + i * 100 + j, {
					key: { remoteJid: id, fromMe: rand() > 0.5, id: `M${i}-${j}` }
				})
			)
		}

		convs.push({
			id,
			name: `Chat ${i}`,
			...(isLid ? { pnJid: `${1000 + i}@s.whatsapp.net` } : { lidJid: `${1000 + i}@lid` }),
			messages
		})
	}

	return {
		syncType: proto.HistorySync.HistorySyncType.FULL,
		progress: 100,
		conversations: convs,
		phoneNumberToLidMappings: convs.slice(0, 10).map((c, i) => ({
			pnJid: `${2000 + i}@s.whatsapp.net`,
			lidJid: `${2000 + i}@lid`
		}))
	}
}

// --- tests ------------------------------------------------------------------

const run = async () => {
	// flag off -> null (pure-TS fallback contract)
	delete process.env.BAILEYS_HYBRID_HISTORY
	resetHistoryRoutingStats()
	const off = await processHistorySyncHybrid(blob(smallRecent()))
	ok(off === null, 'flag off: returns null for the TS fallback')
	ok(getHistoryRoutingStats().nullReturns === 1, 'flag off: nullReturns stat moves')

	process.env.BAILEYS_HYBRID_HISTORY = '1'

	// empty + bootstrap-with-nothing
	await expectEqual('empty HistorySync', blob({}))
	await expectEqual(
		'bootstrap, no conversations',
		blob({ syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP, progress: 0 })
	)

	// the rich small fixture (all mapping branches + stub contact)
	await expectEqual('small RECENT (all extraction branches)', blob(smallRecent()))

	// tiny feed slices: zlib + wire fields split at arbitrary points
	await expectEqual('small RECENT, 97-byte feed slices', blob(smallRecent()), { feedSliceBytes: 97 })

	// PUSH_NAME
	await expectEqual(
		'PUSH_NAME',
		blob({
			syncType: proto.HistorySync.HistorySyncType.PUSH_NAME,
			pushnames: [
				{ id: '111@s.whatsapp.net', pushname: 'Alice' },
				{ id: '222@s.whatsapp.net', pushname: 'Bob' }
			],
			phoneNumberToLidMappings: [{ pnJid: '111@s.whatsapp.net', lidJid: '111@lid' }]
		})
	)

	// FULL with past participants
	await expectEqual(
		'FULL with pastParticipants',
		blob({
			syncType: proto.HistorySync.HistorySyncType.FULL,
			pastParticipants: [
				{
					groupJid: '444@g.us',
					pastParticipants: [
						{ userJid: '111@s.whatsapp.net', leaveTimestamp: 1_699_000_000 },
						{ userJid: '222@s.whatsapp.net', leaveTimestamp: 1_699_500_000 }
					]
				}
			],
			conversations: [{ id: '444@g.us', name: 'G', messages: [msg('444@g.us', 'P1', 1_700_000_100)] }]
		})
	)

	// unprocessed sync type: conversations ignored, mappings kept
	await expectEqual(
		'INITIAL_STATUS_V3 ignores conversations',
		blob({
			syncType: proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3,
			conversations: [{ id: '111@s.whatsapp.net', messages: [msg('111@s.whatsapp.net', 'S1', 1_700_000_200)] }],
			phoneNumberToLidMappings: [{ pnJid: '111@s.whatsapp.net', lidJid: '111@lid' }]
		})
	)

	// No syncType field on the wire at all: protobufjs decodes the
	// enum default 0 (INITIAL_BOOTSTRAP), so conversations ARE
	// processed and pushnames are NOT — the Rust side must resolve
	// the missing syncType to the same default at finish.
	await expectEqual(
		'absent syncType defaults to INITIAL_BOOTSTRAP',
		blob({
			conversations: [{ id: '112@s.whatsapp.net', messages: [msg('112@s.whatsapp.net', 'S2', 1_700_000_201)] }],
			pushnames: [{ idJid: '113@s.whatsapp.net', pushname: 'Dropped' }]
		})
	)

	// deeply nested message content (ephemeral wrappers): the Rust
	// parser never recurses into message content, TS decodes it whole.
	// Depth capped at 40 wrappers: the regenerated WAProto binding
	// enforces protobufjs' recursionLimit (100) on encode/decode, and
	// each ephemeral wrapper costs two recursion levels (Message ->
	// FutureProofMessage -> Message), so the original 120-wrapper
	// fixture can no longer be constructed through the TS binding at
	// all. 40 wrappers (~86 total depth) remains far beyond any real
	// message nesting.
	let nested = { conversation: 'deep' }
	for (let i = 0; i < 40; i++) {
		nested = { ephemeralMessage: { message: nested } }
	}

	await expectEqual(
		'deeply nested message content (40 levels)',
		blob({
			syncType: proto.HistorySync.HistorySyncType.RECENT,
			conversations: [
				{
					id: '111@s.whatsapp.net',
					messages: [
						{
							message: {
								key: { remoteJid: '111@s.whatsapp.net', fromMe: false, id: 'DEEP' },
								messageTimestamp: 1_700_000_300,
								message: nested
							},
							msgOrderId: 1
						}
					]
				}
			]
		})
	)

	// large fixture + batch caps
	const large = blob(largeFixture(1500, 12))
	const largeInflated = inflateSync(large).length
	console.log(`large fixture: ${large.length} compressed, ${largeInflated} inflated`)
	resetHistoryRoutingStats()
	const largeResult = await expectEqual('large (1500 chats x 12 messages)', large)
	ok(largeResult.messages.length === 18000, 'large: all 18000 messages extracted')
	const stats = getHistoryRoutingStats()
	ok(stats.rustRuns === 1 && stats.batches > 10, `large: streamed in batches (${stats.batches})`)
	ok(stats.maxBatchRecords <= 500, `large: batch record cap holds (${stats.maxBatchRecords} <= 500)`)

	resetHistoryRoutingStats()
	await expectEqual('large, tight batch caps', large, { batchMaxRecords: 50, batchMaxBytes: 8192 })
	const tight = getHistoryRoutingStats()
	ok(tight.maxBatchRecords <= 50, `tight caps: record cap holds (${tight.maxBatchRecords} <= 50)`)
	ok(
		tight.maxBatchBytes <= 8192 + tight.maxRecordBytes,
		`tight caps: byte cap holds (${tight.maxBatchBytes} <= 8192 + largest record ${tight.maxRecordBytes})`
	)
	ok(tight.batches > stats.batches, 'tight caps: more batches than default caps')

	// adversarial: truncated zlib stream
	const good = blob(smallRecent())
	await expectThrow('truncated zlib', good.subarray(0, good.length - 7), 'HISTORY_INFLATE')

	// adversarial: empty input
	await expectThrow('empty input', Buffer.alloc(0), 'HISTORY_INFLATE')

	// adversarial: invalid wire type at top level (field 1, wire type 7)
	await expectThrow('invalid wire type', deflateSync(Buffer.from([0x0f, 0x01])), 'HISTORY_PROTO')

	// adversarial: conversation field claims a huge length, then EOF
	await expectThrow(
		'truncated length-delimited field',
		deflateSync(Buffer.from([0x12, 0xff, 0xff, 0xff, 0xff, 0x7f, 0x08, 0x01])),
		'HISTORY_PROTO'
	)

	// adversarial: inflated-size bomb vs a small configured cap
	const bomb = blob({
		syncType: proto.HistorySync.HistorySyncType.RECENT,
		conversations: [{ id: '111@s.whatsapp.net', name: 'x'.repeat(4 * 1024 * 1024), messages: [] }]
	})
	await expectThrow('inflated bomb over cap', bomb, 'HISTORY_TOO_LARGE', { maxInflatedBytes: 1024 * 1024 })
	// ...and the same blob processes fine with the default cap
	await expectEqual('bomb blob under default cap', bomb)

	// adversarial: backpressure — tiny queue, whole blob in one feed
	await expectThrow('queue backpressure', blob(largeFixture(300, 10)), 'HISTORY_BACKPRESSURE', {
		queueMaxBytes: 4096,
		feedSliceBytes: 1 << 22
	})

	console.log(`history-parity: ${checks} checks passed`)
}

run().catch(e => {
	console.error(e)
	process.exit(1)
})
