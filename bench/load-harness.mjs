// Phase 10 (design Fase 9): multi-account load test + leak hunt.
//
// Synthetic equivalent of the Fase 9 gate — there are NO live
// WhatsApp accounts in this environment, so real 50-account traffic
// cannot be run. What this harness does instead: N simulated accounts
// in ONE process, each account = one ConnectionCore with the hybrid
// flags on (mode 'hybrid') vs a pure-TS simulated account running the
// same operations through the TS implementations (mode 'ts': JS
// libsignal repository + TS WABinary codec + TS history pipeline).
// Accounts interleave: stanza encode/decode traffic, signal
// encrypt/decrypt conversations with a shared in-process peer, and
// (lag scenario) one account's history-sync burst while the others
// keep receiving.
//
// Rulings recorded up front (see IMPLEMENTATION_LOG Phase 10):
// - The TS account's SignalKeyStore is an in-memory Map store, not
//   useMultiFileAuthState: the persistence backend is a deployment
//   choice (design section 12) and Phase 5 already quantified the
//   file-store axis separately. An in-memory store isolates the
//   variable this phase measures (where hot state + crypto live) and
//   biases the comparison IN FAVOUR of TS, so hybrid deltas reported
//   here are conservative on that axis.
// - Per-account RSS = (process RSS delta vs the code-loaded baseline)
//   / N. The shared peer holds one session per account inside the
//   same process in both modes, so peer-side session state is inside
//   the per-account figure symmetrically; the peer's own fixed
//   overhead is amortised over N (visible at N=1, noted there).
// - Chat-sized stanzas route to the TS codec inside the hybrid path
//   too (R-1 threshold ruling) — that is the system as designed, not
//   a harness shortcut; fan-out stanzas in the mix do cross to Rust.
//
// Children print one `RESULT {json}` line; the parent aggregates
// medians over fresh child processes and prints markdown tables.
//
//   node --expose-gc bench/load-harness.mjs [--runs 3] [--only accounts,slope,lag,churn]
//   node --expose-gc bench/load-harness.mjs --child accounts --mode hybrid --n 10 --load 200
import { spawnSync } from 'node:child_process'
import { deflateSync } from 'node:zlib'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HYBRID_ENV = {
	BAILEYS_HYBRID_CODEC: '1',
	BAILEYS_HYBRID_NOISE: '1',
	BAILEYS_HYBRID_SIGNAL: '1',
	BAILEYS_HYBRID_MEDIA: '1',
	BAILEYS_HYBRID_HISTORY: '1',
	BAILEYS_HYBRID_APPSTATE: '1',
	BAILEYS_HYBRID_PROTO: '1',
	BAILEYS_HYBRID_COMPRESSION: '1'
}

// Fase 10: since the rollout wiring landed, the flags change what
// lib/ code does — so a 'ts' child must get the flags explicitly OFF.
// (In Fase 9 the flags only mattered where this harness called the
// bridge directly, and passing HYBRID_ENV to both modes was harmless;
// with the wiring in place it silently turned the TS arm hybrid.)
const TS_ENV = Object.fromEntries(Object.keys(HYBRID_ENV).map(k => [k, '0']))
const envForMode = mode => (mode === 'hybrid' ? HYBRID_ENV : TS_ENV)

const median = xs => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const sleep = ms => new Promise(r => setTimeout(r, ms))

const mem = () => {
	const m = process.memoryUsage()
	return {
		rssMb: +(m.rss / 1048576).toFixed(2),
		heapUsedMb: +(m.heapUsed / 1048576).toFixed(2),
		heapTotalMb: +(m.heapTotal / 1048576).toFixed(2),
		externalMb: +(m.external / 1048576).toFixed(2),
		maxRssMb: +(process.resourceUsage().maxRSS / 1024).toFixed(2)
	}
}

const gcSettle = async () => {
	if (global.gc) {
		global.gc()
		await sleep(30)
		global.gc()
		await sleep(10)
	}

	return mem()
}

// ---------------------------------------------------------------------------
// Shared workload construction
// ---------------------------------------------------------------------------

const PAYLOAD_LEN = 128

const makePayload = seq => {
	const buf = Buffer.alloc(PAYLOAD_LEN)
	for (let i = 4; i < PAYLOAD_LEN; i++) {
		buf[i] = (seq * 31 + i) % 251
	}

	buf.writeUInt32BE(seq >>> 0, 0)
	return buf
}

const checkPlaintext = (pt, seq, what) => {
	if (pt.length !== PAYLOAD_LEN || pt.readUInt32BE(0) !== (seq >>> 0)) {
		throw new Error(`plaintext mismatch (${what}, seq ${seq}): len=${pt.length}`)
	}
}

const stanzaOf = (fromJid, encType, ciphertext, id) => ({
	tag: 'message',
	attrs: { id, type: 'text', from: fromJid },
	content: [{ tag: 'enc', attrs: { v: '2', type: encType }, content: ciphertext }]
})

const encChildOf = stanza => {
	const enc = (stanza.content || []).find(c => typeof c === 'object' && c.tag === 'enc')
	if (!enc || typeof enc.content === 'string') {
		throw new Error('decoded stanza has no enc bytes')
	}

	return { type: enc.attrs.type, content: Buffer.from(enc.content) }
}

const payloadBytes = n => new Uint8Array(n).map((_, i) => i % 251)

const fanoutNode = participants => ({
	tag: 'message',
	attrs: { id: '3EB0GRP002', type: 'text', to: '120363012345678@g.us' },
	content: [
		{
			tag: 'participants',
			attrs: {},
			content: Array.from({ length: participants }, (_, i) => ({
				tag: 'to',
				attrs: { jid: `628100000${String(i).padStart(2, '0')}@s.whatsapp.net` },
				content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg', mediamsg: '' }, content: payloadBytes(208) }]
			}))
		}
	]
})

// History fixture: the R-6 bench fixture construction (seeded,
// built through the TS pipeline itself), parameterised by size.
const rng = seed => () => {
	seed |= 0
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const buildHistoryFixture = (convs, per) => {
	const rand = rng(7)
	const list = []
	for (let i = 0; i < convs; i++) {
		const isLid = i % 3 === 0
		const id = isLid ? `${3000 + i}@lid` : `${3000 + i}@s.whatsapp.net`
		const messages = []
		for (let j = 0; j < per; j++) {
			const text = `history message ${i}/${j} ${'lorem ipsum dolor sit amet '.repeat(3)}${Math.floor(rand() * 1e6)}`
			messages.push({
				message: {
					key: { remoteJid: id, fromMe: rand() > 0.5, id: `B${i}-${j}` },
					messageTimestamp: 1_700_000_000 + i * 100 + j,
					message: j % 4 === 0 ? { extendedTextMessage: { text, previewType: 0 } } : { conversation: text }
				},
				msgOrderId: j
			})
		}

		list.push({
			id,
			name: `Bench Chat ${i}`,
			...(isLid ? { pnJid: `${3000 + i}@s.whatsapp.net` } : { lidJid: `${3000 + i}@lid` }),
			messages
		})
	}

	return list
}

const encodeHistoryBlob = async (convs, per) => {
	const { proto } = await import('../WAProto/index.js')
	const obj = {
		syncType: proto.HistorySync.HistorySyncType.FULL,
		progress: 100,
		conversations: buildHistoryFixture(convs, per),
		phoneNumberToLidMappings: []
	}
	const raw = Buffer.from(proto.HistorySync.encode(obj).finish())
	return { compressed: deflateSync(raw, { level: 6 }), inflatedBytes: raw.length }
}

// ---------------------------------------------------------------------------
// Account factories. An "account" is the receiving/sending endpoint of
// one simulated WhatsApp identity; the shared "peer" is the remote
// party every account converses with (one session per account).
// ---------------------------------------------------------------------------

const PEER_JID = '999000@s.whatsapp.net'
const PEER_ADDR = { name: '999000', device: 0 }
const addrOf = idx => ({ name: `6281000${idx}`, device: 0 })
const jidOf = idx => `6281000${idx}@s.whatsapp.net`
const silentLogger = new Proxy({}, { get: () => () => {} })

let libsignalCache = null
const getLibsignal = async () => {
	if (!libsignalCache) {
		const pkg = (await import('libsignal')).default
		libsignalCache = pkg.default ?? pkg
	}

	return libsignalCache
}

const genKeyMaterial = async (registrationId, preKeyCount = 1) => {
	const libsignal = await getLibsignal()
	const identity = await libsignal.keyhelper.generateIdentityKeyPair()
	const signed = await libsignal.keyhelper.generateSignedPreKey(identity, 1)
	const preKeys = []
	for (let id = 1; id <= preKeyCount; id++) {
		const pk = await libsignal.keyhelper.generatePreKey(id)
		preKeys.push({
			keyId: id,
			keyPair: { publicKey: Buffer.from(pk.keyPair.pubKey), privateKey: Buffer.from(pk.keyPair.privKey) }
		})
	}

	const bundleBase = {
		registrationId,
		identityKey: Buffer.from(identity.pubKey),
		signedPreKey: { keyId: 1, publicKey: Buffer.from(signed.keyPair.pubKey), signature: Buffer.from(signed.signature) }
	}
	return {
		registrationId,
		identityKeyPair: { publicKey: Buffer.from(identity.pubKey), privateKey: Buffer.from(identity.privKey) },
		signedPreKey: {
			keyId: 1,
			keyPair: { publicKey: Buffer.from(signed.keyPair.pubKey), privateKey: Buffer.from(signed.keyPair.privKey) },
			signature: Buffer.from(signed.signature)
		},
		preKeys,
		preKey: preKeys[0],
		bundle: { ...bundleBase, preKey: { keyId: 1, publicKey: preKeys[0].keyPair.publicKey } },
		// A bundle carrying the i-th one-time pre-key: a session
		// establishment consumes that pre-key, so every account must
		// be handed a distinct one (the server-side model).
		bundleFor: i => ({ ...bundleBase, preKey: { keyId: i + 1, publicKey: preKeys[i].keyPair.publicKey } })
	}
}

// --- hybrid account ---------------------------------------------------------

const makeHybridParty = async (bridge, registrationId, preKeyCount = 1) => {
	const core = bridge.createSignalHybridCore()
	if (!core) {
		throw new Error('createSignalHybridCore returned null (flag/native)')
	}

	const km = await genKeyMaterial(registrationId, preKeyCount)
	core.bootstrap({
		identityKeyPair: km.identityKeyPair,
		registrationId: km.registrationId,
		signedPreKey: km.signedPreKey,
		preKeys: km.preKeys
	})
	return { core, bundle: km.bundle, bundleFor: km.bundleFor }
}

// --- pure-TS account --------------------------------------------------------

const makeMemoryKeys = () => {
	const store = new Map()
	return {
		get: async (type, ids) => {
			const byType = store.get(type)
			const out = {}
			for (const id of ids) {
				const v = byType?.get(id)
				if (v !== undefined) {
					out[id] = v
				}
			}

			return out
		},
		set: async data => {
			for (const [type, entries] of Object.entries(data)) {
				let byType = store.get(type)
				if (!byType) {
					byType = new Map()
					store.set(type, byType)
				}

				for (const [id, value] of Object.entries(entries)) {
					if (value === null || value === undefined) {
						byType.delete(id)
					} else {
						byType.set(id, value)
					}
				}
			}
		},
		clear: async () => store.clear()
	}
}

const makeTsParty = async (registrationId, preKeyCount = 1) => {
	const [{ makeLibSignalRepository }, { addTransactionCapability }] = await Promise.all([
		import('../lib/Signal/libsignal.js'),
		import('../lib/Utils/auth-utils.js')
	])
	const km = await genKeyMaterial(registrationId, preKeyCount)
	const creds = {
		signedIdentityKey: { public: km.identityKeyPair.publicKey, private: km.identityKeyPair.privateKey },
		signedPreKey: {
			keyId: km.signedPreKey.keyId,
			keyPair: { public: km.signedPreKey.keyPair.publicKey, private: km.signedPreKey.keyPair.privateKey },
			signature: km.signedPreKey.signature
		},
		registrationId
	}
	const baseKeys = makeMemoryKeys()
	const preKeySet = {}
	for (const pk of km.preKeys) {
		preKeySet[pk.keyId] = { public: pk.keyPair.publicKey, private: pk.keyPair.privateKey }
	}

	await baseKeys.set({ 'pre-key': preKeySet })
	const keys = addTransactionCapability(baseKeys, silentLogger, { maxCommitRetries: 5, delayBetweenTriesMs: 10 })
	const repo = makeLibSignalRepository({ creds, keys }, silentLogger)
	return { repo, bundle: km.bundle, bundleFor: km.bundleFor }
}

// --- conversation wrapper ---------------------------------------------------
// Uniform surface over both modes: handshake(), produceFor(idx) on the
// peer side, receive(ct, type) / send(seq) on the account side. The
// account side always goes through a stanza encode (peer side, TS
// codec — the remote phone) + stanza decode (account side, the mode's
// designed path) so the codec is part of every measured message.

const makeConversation = async mode => {
	const bridge = await import('../lib/Hybrid/bridge.js')
	const { encodeBinaryNode, decodeBinaryNode } = await import('../lib/WABinary/index.js')
	const peerParty =
		mode === 'hybrid' ? await makeHybridParty(bridge, 99001, 64) : await makeTsParty(99001, 64)

	const peerEncryptFor = async (idx, seq) => {
		const data = makePayload(seq)
		if (mode === 'hybrid') {
			const out = peerParty.core.encrypt(addrOf(idx), data)
			return { type: out.type, ciphertext: out.ciphertext }
		}

		// the repository reports the real wire type (3 -> 'pkmsg')
		const out = await peerParty.repo.encryptMessage({ jid: jidOf(idx), data })
		return { type: out.type, ciphertext: out.ciphertext }
	}

	const makeAccount = async idx => {
		const party = mode === 'hybrid' ? await makeHybridParty(bridge, 1000 + idx) : await makeTsParty(1000 + idx)
		// establish the session both ways (bundle exchange + one
		// handshake message each direction, verified). The account's
		// bundle for the peer carries a distinct one-time pre-key.
		const peerBundle = peerParty.bundleFor(idx)
		if (mode === 'hybrid') {
			party.core.processBundle(PEER_ADDR, peerBundle)
			peerParty.core.processBundle(addrOf(idx), party.bundle)
		} else {
			await party.repo.injectE2ESession({ jid: PEER_JID, session: peerBundle })
			await peerParty.repo.injectE2ESession({ jid: jidOf(idx), session: party.bundle })
		}

		let recvSeq = 0
		let sentCount = 0
		const account = {
			idx,
			party,
			async receive(ct, type) {
				const stanza = stanzaOf(PEER_JID, type, ct, `L${idx}-${recvSeq}`)
				const wire = encodeBinaryNode(stanza)
				const decoded =
					mode === 'hybrid' ? await bridge.decodeBinaryNodeHybrid(wire) : await decodeBinaryNode(wire)
				const enc = encChildOf(decoded)
				const pt =
					mode === 'hybrid'
						? party.core.decrypt(PEER_ADDR, enc.type, enc.content).plaintext
						: await party.repo.decryptMessage({ jid: PEER_JID, type: enc.type, ciphertext: enc.content })
				checkPlaintext(Buffer.from(pt), recvSeq, `account ${idx} receive`)
				recvSeq++
				return pt.length
			},
			async send(seq) {
				const data = makePayload(seq)
				let type
				let ct
				if (mode === 'hybrid') {
					const out = party.core.encrypt(PEER_ADDR, data)
					type = out.type
					ct = out.ciphertext
				} else {
					const out = await party.repo.encryptMessage({ jid: PEER_JID, data })
					type = out.type
					ct = out.ciphertext
				}

				sentCount++
				const wire =
					mode === 'hybrid'
						? bridge.encodeBinaryNodeHybrid(stanzaOf(PEER_JID, type, ct, `S${idx}-${seq}`))
						: encodeBinaryNode(stanzaOf(PEER_JID, type, ct, `S${idx}-${seq}`))
				return wire.length
			},
			async fanout(participants) {
				const node = fanoutNode(participants)
				const wire = mode === 'hybrid' ? bridge.encodeBinaryNodeHybrid(node) : encodeBinaryNode(node)
				return wire.length
			},
			destroy() {
				if (mode === 'hybrid') {
					party.core.destroy()
				}
			}
		}
		// handshake: account -> peer, then peer -> account (seq = -1 sentinel)
		const hs = makePayload(0xffffffff)
		if (mode === 'hybrid') {
			const first = party.core.encrypt(PEER_ADDR, hs)
			const pt1 = peerParty.core.decrypt(addrOf(idx), first.type, first.ciphertext).plaintext
			checkPlaintext(pt1, 0xffffffff, `account ${idx} handshake up`)
			const reply = await peerEncryptFor(idx, 0xffffffff)
			const stanza = stanzaOf(PEER_JID, reply.type, reply.ciphertext, `H${idx}`)
			const decoded = await bridge.decodeBinaryNodeHybrid(encodeBinaryNode(stanza))
			const enc = encChildOf(decoded)
			const pt2 = party.core.decrypt(PEER_ADDR, enc.type, enc.content).plaintext
			checkPlaintext(pt2, 0xffffffff, `account ${idx} handshake down`)
		} else {
			const first = await party.repo.encryptMessage({ jid: PEER_JID, data: hs })
			const pt1 = await peerParty.repo.decryptMessage({
				jid: jidOf(idx),
				type: first.type,
				ciphertext: first.ciphertext
			})
			checkPlaintext(Buffer.from(pt1), 0xffffffff, `account ${idx} handshake up`)
			const reply = await peerEncryptFor(idx, 0xffffffff)
			const stanza = stanzaOf(PEER_JID, reply.type, reply.ciphertext, `H${idx}`)
			const decoded = await decodeBinaryNode(encodeBinaryNode(stanza))
			const enc = encChildOf(decoded)
			const pt2 = await party.repo.decryptMessage({ jid: PEER_JID, type: enc.type, ciphertext: enc.content })
			checkPlaintext(Buffer.from(pt2), 0xffffffff, `account ${idx} handshake down`)
		}

		return account
	}

	return { peerEncryptFor, makeAccount, peerParty, bridge }
}

// ---------------------------------------------------------------------------
// Child scenarios
// ---------------------------------------------------------------------------

const emit = obj => console.log(`RESULT ${JSON.stringify(obj)}`)

const childAccounts = async ({ mode, n, load }) => {
	// warm every module the scenario touches BEFORE the baseline
	// sample, so one-time code loading is inside the baseline, not
	// attributed to the accounts
	const bridge = await import('../lib/Hybrid/bridge.js')
	await import('../lib/WABinary/index.js')
	await import('../lib/Signal/libsignal.js')
	await import('../lib/Utils/auth-utils.js')
	await getLibsignal()
	if (mode === 'hybrid') {
		// force the one-time native load + registry init into the
		// baseline: it is a fixed process cost of the hybrid design,
		// not a per-account cost
		if (!bridge.isNativeAvailable()) {
			throw new Error('native module unavailable in hybrid mode')
		}

		const warm = bridge.createSignalHybridCore()
		if (!warm) {
			throw new Error('warmup signal core unavailable')
		}

		warm.destroy()
	}

	const baseline = await gcSettle()
	const conv = await makeConversation(mode)
	const accounts = []
	const t0 = performance.now()
	for (let i = 0; i < n; i++) {
		accounts.push(await conv.makeAccount(i))
	}

	const setupMs = performance.now() - t0
	const idle = await gcSettle()
	let loadMs = 0
	let totalOps = 0
	let postLoad = null
	let settled = null
	if (load > 0) {
		const start = performance.now()
		for (let j = 0; j < load; j++) {
			for (const acc of accounts) {
				const incoming = await conv.peerEncryptFor(acc.idx, j)
				await acc.receive(incoming.ciphertext, incoming.type)
				await acc.send(j)
				totalOps += 2
				if (j % 32 === 31) {
					await acc.fanout(64)
					await acc.fanout(8)
					totalOps += 2
				}
			}
		}

		loadMs = performance.now() - start
		postLoad = mem()
		settled = await gcSettle()
	}

	emit({
		scenario: 'accounts',
		mode,
		n,
		load,
		setupMs: Math.round(setupMs),
		loadMs: Math.round(loadMs),
		totalOps,
		opsPerSec: loadMs > 0 ? Math.round(totalOps / (loadMs / 1000)) : 0,
		baseline,
		idle,
		postLoad,
		settled
	})
}

const linSlope = pts => {
	// least-squares slope of y over x
	const n = pts.length
	const mx = pts.reduce((s, p) => s + p[0], 0) / n
	const my = pts.reduce((s, p) => s + p[1], 0) / n
	let num = 0
	let den = 0
	for (const [x, y] of pts) {
		num += (x - mx) * (y - my)
		den += (x - mx) * (x - mx)
	}

	return den === 0 ? 0 : num / den
}

const childSlope = async ({ mode }) => {
	const conv = await makeConversation(mode)
	const acc = await conv.makeAccount(0)
	// Sequence numbers are continuous across warmup and measurement:
	// the account's receive() verifies each plaintext against its own
	// receive counter, so warmup traffic is just the first 400
	// messages of the same stream.
	let nextSeq = 0
	const receiveBatch = async per => {
		const batch = []
		for (let k = 0; k < per; k++) {
			batch.push(await conv.peerEncryptFor(0, nextSeq + k))
		}

		const t0 = performance.now()
		for (let k = 0; k < per; k++) {
			await acc.receive(batch[k].ciphertext, batch[k].type)
		}

		nextSeq += per
		return performance.now() - t0
	}

	// warmup: 400 receives so session state, JIT and allocators are warm
	await receiveBatch(400)
	await gcSettle()
	const samples = []
	const BATCHES = 10
	const PER = 1000
	for (let b = 0; b < BATCHES; b++) {
		const recvMs = await receiveBatch(PER)
		const s = await gcSettle()
		samples.push({ messages: (b + 1) * PER, recvMs: Math.round(recvMs), ...s })
	}

	const heapPts = samples.map(s => [s.messages, s.heapUsedMb])
	const rssPts = samples.map(s => [s.messages, s.rssMb])
	emit({
		scenario: 'slope',
		mode,
		samples,
		slopeHeapMbPer1k: +(linSlope(heapPts) * 1000).toFixed(4),
		slopeHeapMbPer1kTail: +(linSlope(heapPts.slice(3)) * 1000).toFixed(4),
		slopeRssMbPer1k: +(linSlope(rssPts) * 1000).toFixed(4),
		slopeRssMbPer1kTail: +(linSlope(rssPts.slice(3)) * 1000).toFixed(4)
	})
}

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]

const childLag = async ({ mode }) => {
	const compressed = readFileSync(process.env.LOAD_HIST_BLOB)
	const conv = await makeConversation(mode)
	const receivers = []
	for (let i = 0; i < 9; i++) {
		receivers.push(await conv.makeAccount(i))
	}

	const burster =
		mode === 'hybrid'
			? async () => {
					const out = await conv.bridge.processHistorySyncHybrid(compressed)
					if (!out) {
						throw new Error('processHistorySyncHybrid returned null')
					}

					return { chats: out.chats.length, messages: out.messages.length }
				}
			: async () => {
					const { inflateSync } = await import('node:zlib')
					const { proto } = await import('../WAProto/index.js')
					const { processHistoryMessage } = await import('../lib/Utils/history.js')
					const out = processHistoryMessage(proto.HistorySync.decode(inflateSync(compressed)))
					return { chats: out.chats.length, messages: out.messages.length }
				}

	// 5 ms timer-drift probe: every tick records its lateness
	const samples = []
	const probeStart = performance.now()
	let expected = probeStart + 5
	const probe = setInterval(() => {
		const now = performance.now()
		samples.push({ t: now - probeStart, drift: Math.max(0, now - expected) })
		expected = now + 5
	}, 5)
	probe.unref()

	const counts = receivers.map(() => 0)
	let stopped = false
	const driver = (async () => {
		let seq = 0
		while (!stopped) {
			for (let i = 0; i < receivers.length; i++) {
				if (stopped) {
					break
				}

				const incoming = await conv.peerEncryptFor(i, seq)
				await receivers[i].receive(incoming.ciphertext, incoming.type)
				counts[i]++
			}

			seq++
			await new Promise(r => setImmediate(r))
		}
	})()

	await sleep(1000)
	const burstStart = performance.now() - probeStart
	const countsAtBurstStart = [...counts]
	const b0 = performance.now()
	const histCounts = await burster()
	const burstMs = performance.now() - b0
	const burstEnd = performance.now() - probeStart
	const countsAtBurstEnd = [...counts]
	await sleep(1000)
	stopped = true
	await driver
	clearInterval(probe)

	const summarise = list => {
		const sorted = list.map(s => s.drift).sort((a, b) => a - b)
		if (sorted.length === 0) {
			return { n: 0, p50: null, p99: null, max: null }
		}

		return {
			n: sorted.length,
			p50: +percentile(sorted, 50).toFixed(2),
			p99: +percentile(sorted, 99).toFixed(2),
			max: +sorted[sorted.length - 1].toFixed(2)
		}
	}
	// The burst window includes the first tick AFTER burstEnd: a
	// fully-blocking burst lets no tick fire inside the window, and
	// the tick that lands right after it is the one whose drift
	// measures the block.
	const burstSamples = samples.filter(s => s.t >= burstStart && s.t <= burstEnd)
	const firstAfterBurst = samples.find(s => s.t > burstEnd)
	if (firstAfterBurst) {
		burstSamples.push(firstAfterBurst)
	}
	const duringBurstCounts = countsAtBurstEnd.map((c, i) => c - countsAtBurstStart[i])
	emit({
		scenario: 'lag',
		mode,
		burstMs: Math.round(burstMs),
		histCounts,
		receiversTotal: counts.reduce((s, c) => s + c, 0),
		receiversMin: Math.min(...counts),
		receiversMedian: median(counts),
		duringBurstMin: Math.min(...duringBurstCounts),
		duringBurstMedian: median(duringBurstCounts),
		overall: summarise(samples),
		burstWindow: summarise(burstSamples)
	})
}

const childChurn = async () => {
	const bridge = await import('../lib/Hybrid/bridge.js')
	const { randomBytes } = await import('node:crypto')
	// small history blob, built before the baseline sample
	const { compressed } = await encodeHistoryBlob(60, 6)
	const templateSelf = await genKeyMaterial(777001)
	const templateOther = await genKeyMaterial(777002)
	const templateAddr = { name: '777000', device: 0 }
	const payload = makePayload(42)

	const lifecycleOnce = async () => {
		const core = bridge.createSignalHybridCore()
		core.bootstrap({
			identityKeyPair: templateSelf.identityKeyPair,
			registrationId: templateSelf.registrationId,
			signedPreKey: templateSelf.signedPreKey,
			preKeys: [templateSelf.preKey]
		})
		core.processBundle(templateAddr, templateOther.bundle)
		core.encrypt(templateAddr, payload)
		return core
	}

	// warmup: one of everything, so one-time lazy loads are not
	// attributed to the churn cycles
	{
		const h = bridge.createHybridCore('codec')
		h.ping(Buffer.alloc(64, 1))
		h.destroy()
		;(await lifecycleOnce()).destroy()
		await bridge.processHistorySyncHybrid(compressed)
		const enc = bridge.createMediaEncryptorHybrid(randomBytes(32), 'image')
		enc.update(Buffer.alloc(8192, 3))
		enc.finish()
		const comp = bridge.createCompressorHybrid('zlib')
		const out = Buffer.concat([comp.update(Buffer.alloc(4096, 5)), comp.finish()])
		const dec = bridge.createDecompressorHybrid('zlib')
		dec.update(out)
		dec.destroy()
	}

	const samples = {}
	samples.baseline = await gcSettle()

	// One full churn round over every registry the bridge owns. Run
	// twice: a true leak grows again in round 2, allocator high-water
	// retention does not.
	const churnRound = async () => {
		// plain cores: create -> ping -> destroy
		for (let i = 0; i < 300; i++) {
			const h = bridge.createHybridCore('codec')
			if (!h) {
				throw new Error('createHybridCore returned null')
			}

			h.ping(Buffer.alloc(64, 1))
			if (!h.destroy()) {
				throw new Error('destroyCore returned false for a live core')
			}
		}

		// signal cores: full lifecycle incl. a session + encrypt
		for (let i = 0; i < 40; i++) {
			;(await lifecycleOnce()).destroy()
		}

		// history sessions: each call creates + destroys its own core
		for (let i = 0; i < 8; i++) {
			const out = await bridge.processHistorySyncHybrid(compressed)
			if (!out || out.chats.length !== 60) {
				throw new Error('history churn run returned unexpected shape')
			}
		}

		// media sessions: finish-path (auto-destroy) and destroy-path
		for (let i = 0; i < 40; i++) {
			const enc = bridge.createMediaEncryptorHybrid(randomBytes(32), 'image')
			enc.update(Buffer.alloc(8192, 3))
			enc.finish()
		}

		for (let i = 0; i < 10; i++) {
			const enc = bridge.createMediaEncryptorHybrid(randomBytes(32), 'image')
			enc.update(Buffer.alloc(1024, 3))
			enc.destroy()
		}

		// compression streams: finish-path and destroy-without-finish
		let compOut = null
		for (let i = 0; i < 40; i++) {
			const comp = bridge.createCompressorHybrid('zlib')
			compOut = Buffer.concat([comp.update(Buffer.alloc(4096, 5)), comp.finish()])
		}

		for (let i = 0; i < 20; i++) {
			const dec = bridge.createDecompressorHybrid('zlib')
			dec.update(compOut)
			dec.destroy()
		}
	}

	await churnRound()
	samples.afterRound1 = await gcSettle()
	await churnRound()
	samples.afterRound2 = await gcSettle()

	// JS sensitivity arm: retain 48 x 1 MiB, the heap MUST move by
	// ~48 MB or every other heap figure in this scenario is void
	const jsHold = Array.from({ length: 48 }, () => Buffer.alloc(1048576, 7))
	samples.jsHold = await gcSettle()
	jsHold.length = 0
	samples.jsReleased = await gcSettle()

	// Native hold arm: 200 live signal cores, each with a session, 10
	// sent messages and 200 learned LID pairs — heavy enough state
	// that RSS must visibly move if the registry really holds it
	const held = []
	for (let i = 0; i < 200; i++) {
		const core = await lifecycleOnce()
		for (let k = 0; k < 10; k++) {
			core.encrypt(templateAddr, payload)
		}

		const pairs = []
		for (let k = 0; k < 200; k++) {
			pairs.push({ pn: `62877${i}${k}`, lid: `99177${i}${k}` })
		}

		core.lidLearn(pairs)
		held.push(core)
	}

	samples.hold = await gcSettle()
	for (const core of held) {
		core.destroy()
	}

	held.length = 0
	samples.afterDestroy = await gcSettle()

	// Second identical hold arm: if the pages freed by the first
	// destroy are reusable (allocator retention), RSS stays at the
	// hold level instead of growing by another arm's worth — a true
	// registry leak would grow again.
	const held2 = []
	for (let i = 0; i < 200; i++) {
		const core = await lifecycleOnce()
		for (let k = 0; k < 10; k++) {
			core.encrypt(templateAddr, payload)
		}

		const pairs = []
		for (let k = 0; k < 200; k++) {
			pairs.push({ pn: `62877${i}${k}`, lid: `99177${i}${k}` })
		}

		core.lidLearn(pairs)
		held2.push(core)
	}

	samples.hold2 = await gcSettle()
	for (const core of held2) {
		core.destroy()
	}

	held2.length = 0
	samples.final = await gcSettle()

	emit({ scenario: 'churn', samples })
}

// ---------------------------------------------------------------------------
// Parent
// ---------------------------------------------------------------------------

const runChild = (args, env = {}) => {
	const res = spawnSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), ...args], {
		env: { ...process.env, ...env },
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024
	})
	const line = (res.stdout || '').split('\n').find(l => l.startsWith('RESULT '))
	if (!line) {
		throw new Error(
			`child ${args.join(' ')} produced no RESULT (exit ${res.status})\nstdout: ${res.stdout}\nstderr: ${res.stderr}`
		)
	}

	return JSON.parse(line.slice('RESULT '.length))
}

const parent = async argv => {
	const runs = Number(argv[argv.indexOf('--runs') + 1]) || 3
	const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1].split(',') : ['accounts', 'slope', 'lag', 'churn']
	const out = { runs, accounts: [], slope: [], lag: [], churn: [] }

	if (only.includes('accounts')) {
		for (const mode of ['ts', 'hybrid']) {
			for (const [n, load] of [
				[1, 0],
				[1, 200],
				[10, 0],
				[10, 200],
				[50, 0],
				[50, 100]
			]) {
				const rs = []
				for (let r = 0; r < runs; r++) {
					rs.push(
						runChild(['--child', 'accounts', '--mode', mode, '--n', String(n), '--load', String(load)], envForMode(mode))
					)
				}

				out.accounts.push({ mode, n, load, runs: rs })
			}
		}
	}

	if (only.includes('slope')) {
		for (const mode of ['ts', 'hybrid']) {
			const rs = []
			const slopeRuns = Math.min(runs, 2)
			for (let r = 0; r < slopeRuns; r++) {
				rs.push(runChild(['--child', 'slope', '--mode', mode], envForMode(mode)))
			}

			out.slope.push({ mode, runs: rs })
		}
	}

	if (only.includes('lag')) {
		const dir = mkdtempSync(join(tmpdir(), 'baileys-load-'))
		const { compressed, inflatedBytes } = await encodeHistoryBlob(4000, 20)
		const blobPath = join(dir, 'history.bin')
		writeFileSync(blobPath, compressed)
		for (const mode of ['ts', 'hybrid']) {
			const rs = []
			for (let r = 0; r < runs; r++) {
				rs.push(
					runChild(['--child', 'lag', '--mode', mode], { ...envForMode(mode), LOAD_HIST_BLOB: blobPath })
				)
			}

			out.lag.push({ mode, runs: rs })
		}

		out.lagFixture = { compressedBytes: compressed.length, inflatedBytes }
	}

	if (only.includes('churn')) {
		const rs = []
		for (let r = 0; r < Math.min(runs, 2); r++) {
			rs.push(runChild(['--child', 'churn'], HYBRID_ENV))
		}

		out.churn.push({ runs: rs })
	}

	writeFileSync(join(process.cwd(), 'bench/load-results.json'), JSON.stringify(out, null, 2))
	printReport(out)
}

const perAccount = (run, key) => +(((run[key].rssMb - run.baseline.rssMb) / run.n) * 1024).toFixed(1) // KB

const printReport = out => {
	console.log('\n## Accounts: RSS per account (KB, median of runs; delta vs code-loaded baseline)')
	console.log('| mode | accounts | state | RSS/account KB | heapUsed/account KB | ops/s |')
	for (const cfg of out.accounts) {
		const key = cfg.load > 0 ? 'settled' : 'idle'
		const rssKb = median(cfg.runs.map(r => perAccount(r, key)))
		const heapKb = median(cfg.runs.map(r => ((r[key].heapUsedMb - r.baseline.heapUsedMb) / r.n) * 1024))
		const ops = median(cfg.runs.map(r => r.opsPerSec))
		console.log(
			`| ${cfg.mode} | ${cfg.n} | ${cfg.load > 0 ? `load ${cfg.load}/acct` : 'idle'} | ${rssKb.toFixed(1)} | ${heapKb.toFixed(1)} | ${ops || '—'} |`
		)
	}

	for (const s of out.slope) {
		console.log(`\n## Slope (${s.mode}): heap ${median(s.runs.map(r => r.slopeHeapMbPer1k))} MB/1k msgs ` +
			`(tail ${median(s.runs.map(r => r.slopeHeapMbPer1kTail))}), RSS ${median(s.runs.map(r => r.slopeRssMbPer1k))} MB/1k`)
	}

	for (const l of out.lag) {
		console.log(
			`\n## Lag (${l.mode}): burst ${median(l.runs.map(r => r.burstMs))} ms; burst-window drift ` +
				`p50 ${median(l.runs.map(r => r.burstWindow.p50))} ms, p99 ${median(l.runs.map(r => r.burstWindow.p99))} ms, ` +
				`max ${median(l.runs.map(r => r.burstWindow.max))} ms; receivers during burst: median ${median(l.runs.map(r => r.duringBurstMedian))} msgs`
		)
	}

	for (const c of out.churn) {
		const js = median(c.runs.map(r => r.samples.jsHold.rssMb - r.samples.baseline.rssMb))
		const hold = median(c.runs.map(r => r.samples.hold.rssMb - r.samples.afterRound2.rssMb))
		const r1 = median(c.runs.map(r => r.samples.afterRound1.rssMb - r.samples.baseline.rssMb))
		const r2 = median(c.runs.map(r => r.samples.afterRound2.rssMb - r.samples.afterRound1.rssMb))
		const fin = median(c.runs.map(r => r.samples.final.rssMb - r.samples.baseline.rssMb))
		const finH = median(c.runs.map(r => r.samples.final.heapUsedMb - r.samples.baseline.heapUsedMb))
		console.log(
			`\n## Churn: JS arm +${js.toFixed(1)} MB RSS while holding 48 MiB (sensitivity proof); native hold arm +${hold.toFixed(2)} MB RSS; ` +
				`round1 +${r1.toFixed(2)} MB, round2 +${r2.toFixed(2)} MB RSS; final vs baseline: RSS +${fin.toFixed(2)} MB, heap +${finH.toFixed(2)} MB`
		)
	}

	console.log('\nFull results: bench/load-results.json')
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2)
if (argv.includes('--child')) {
	const scenario = argv[argv.indexOf('--child') + 1]
	const get = name => argv[argv.indexOf(name) + 1]
	const mode = get('--mode')
	if (scenario === 'accounts') {
		await childAccounts({ mode, n: Number(get('--n')), load: Number(get('--load')) })
	} else if (scenario === 'slope') {
		await childSlope({ mode })
	} else if (scenario === 'lag') {
		await childLag({ mode })
	} else if (scenario === 'churn') {
		await childChurn()
	} else {
		throw new Error(`unknown child scenario ${scenario}`)
	}
} else {
	await parent(argv)
}
