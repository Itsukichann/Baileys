// R-4 interop harness (TDD): the Rust Signal implementation (via the
// hybrid bridge, wacore-libsignal) and Baileys' JS libsignal stack must
// carry the same conversations. Ciphertext bytes are NOT compared
// (Signal is randomized); correctness is cross-decrypt success,
// identical plaintext, compatible state advancement, and import/export
// round-trips usable by the other side.
//
// Run after `npm run build` and `native/build.sh`:
//   BAILEYS_HYBRID_SIGNAL=1 node native/signal-interop.test.mjs
import assert from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import libsignalPkg from 'libsignal'
import { useMultiFileAuthState } from '../lib/index.js'
import { makeLibSignalRepository } from '../lib/Signal/libsignal.js'
import { generateSignalPubKey } from '../lib/Utils/crypto.js'
import { addTransactionCapability } from '../lib/Utils/auth-utils.js'
import { createSignalHybridCore } from '../lib/Hybrid/bridge.js'

const libsignal = libsignalPkg.default ?? libsignalPkg
const silentLogger = new Proxy({}, { get: () => () => {} })

let passed = 0
const check = (name, fn) => {
	try {
		fn()
		passed++
		console.log(`ok - ${name}`)
	} catch (err) {
		console.error(`FAIL - ${name}: ${err.message}`)
		throw err
	}
}
const checkAsync = async (name, fn) => {
	try {
		await fn()
		passed++
		console.log(`ok - ${name}`)
	} catch (err) {
		console.error(`FAIL - ${name}: ${err.message}`)
		throw err
	}
}

const ALICE_JID = '111@s.whatsapp.net'
const BOB_JID = '222@s.whatsapp.net'
const CAROL_JID = '333@s.whatsapp.net'
const addrOf = jid => {
	const user = jid.split('@')[0].split(':')[0]
	return { name: user, device: 0 }
}

// ---------- TS peer (Baileys repository over a real multi-file store) ----------
const makeTsPeer = async jid => {
	const dir = mkdtempSync(join(tmpdir(), 'baileys-r4-'))
	const { state } = await useMultiFileAuthState(dir)
	const keys = addTransactionCapability(state.keys, silentLogger, { maxCommitRetries: 5, delayBetweenTriesMs: 10 })
	const repo = makeLibSignalRepository({ creds: state.creds, keys }, silentLogger)
	const preKey = await libsignal.keyhelper.generatePreKey(1)
	await state.keys.set({
		'pre-key': { 1: { private: Buffer.from(preKey.keyPair.privKey), public: Buffer.from(preKey.keyPair.pubKey) } }
	})
	const { creds } = state
	const bundle = {
		registrationId: creds.registrationId,
		identityKey: Buffer.from(generateSignalPubKey(creds.signedIdentityKey.public)),
		signedPreKey: {
			keyId: creds.signedPreKey.keyId,
			publicKey: Buffer.from(generateSignalPubKey(creds.signedPreKey.keyPair.public)),
			signature: Buffer.from(creds.signedPreKey.signature)
		},
		preKey: { keyId: 1, publicKey: Buffer.from(preKey.keyPair.pubKey) }
	}
	return { jid, dir, state: { creds: state.creds, keys }, repo, creds, bundle }
}

// ---------- Rust peer (bridge core) ----------
const makeRustPeer = async () => {
	const core = createSignalHybridCore()
	assert(core, 'signal hybrid core must be available (flag on + native built)')
	const identity = await libsignal.keyhelper.generateIdentityKeyPair()
	const signed = await libsignal.keyhelper.generateSignedPreKey(identity, 1)
	const preKeys = {}
	for (const id of [1, 2, 3]) {
		preKeys[id] = await libsignal.keyhelper.generatePreKey(id)
	}

	const registrationId = 4000 + Math.floor(Math.random() * 1000)
	core.bootstrap({
		identityKeyPair: { publicKey: Buffer.from(identity.pubKey), privateKey: Buffer.from(identity.privKey) },
		registrationId,
		signedPreKey: {
			keyId: 1,
			keyPair: { publicKey: Buffer.from(signed.keyPair.pubKey), privateKey: Buffer.from(signed.keyPair.privKey) },
			signature: Buffer.from(signed.signature)
		},
		preKeys: [1, 2, 3].map(id => ({
			keyId: id,
			keyPair: {
				publicKey: Buffer.from(preKeys[id].keyPair.pubKey),
				privateKey: Buffer.from(preKeys[id].keyPair.privKey)
			}
		}))
	})
	const bundle = {
		registrationId,
		identityKey: Buffer.from(identity.pubKey),
		signedPreKey: {
			keyId: 1,
			publicKey: Buffer.from(signed.keyPair.pubKey),
			signature: Buffer.from(signed.signature)
		},
		preKey: { keyId: 1, publicKey: Buffer.from(preKeys[1].keyPair.pubKey) }
	}
	const bundleFor = id => ({ ...bundle, preKey: { keyId: id, publicKey: Buffer.from(preKeys[id].keyPair.pubKey) } })
	return { core, bundle, bundleFor }
}

const text = s => Buffer.from(s, 'utf8')
const asText = b => Buffer.from(b).toString('utf8')

// =====================================================================
// A. Rust Alice -> TS Bob, then a two-way conversation + out-of-order
// =====================================================================
{
	const bob = await makeTsPeer(BOB_JID)
	const alice = await makeRustPeer()
	alice.core.processBundle(addrOf(BOB_JID), bob.bundle)

	const first = alice.core.encrypt(addrOf(BOB_JID), text('hello bob, from rust'))
	check('A1 first rust message is a pkmsg', () => assert.equal(first.type, 'pkmsg'))
	await checkAsync('A2 TS bob decrypts rust pkmsg', async () => {
		const pt = await bob.repo.decryptMessage({ jid: ALICE_JID, type: first.type, ciphertext: first.ciphertext })
		assert.equal(asText(pt), 'hello bob, from rust')
	})
	await checkAsync('A3 TS bob replies, rust alice decrypts', async () => {
		const enc = await bob.repo.encryptMessage({ jid: ALICE_JID, data: text('hi alice, from ts') })
		const { plaintext } = alice.core.decrypt(addrOf(BOB_JID), enc.type, enc.ciphertext)
		assert.equal(asText(plaintext), 'hi alice, from ts')
	})
	await checkAsync('A4 five more messages each way stay in sync', async () => {
		for (let i = 0; i < 5; i++) {
			const a = alice.core.encrypt(addrOf(BOB_JID), text(`rust #${i}`))
			const ptA = await bob.repo.decryptMessage({ jid: ALICE_JID, type: a.type, ciphertext: a.ciphertext })
			assert.equal(asText(ptA), `rust #${i}`)
			const b = await bob.repo.encryptMessage({ jid: ALICE_JID, data: text(`ts #${i}`) })
			const { plaintext } = alice.core.decrypt(addrOf(BOB_JID), b.type, b.ciphertext)
			assert.equal(asText(plaintext), `ts #${i}`)
		}
	})
	await checkAsync('A5 out-of-order delivery (rust -> ts)', async () => {
		const msgs = [0, 1, 2].map(i => alice.core.encrypt(addrOf(BOB_JID), text(`ooo rust ${i}`)))
		for (const i of [2, 0, 1]) {
			const pt = await bob.repo.decryptMessage({ jid: ALICE_JID, type: msgs[i].type, ciphertext: msgs[i].ciphertext })
			assert.equal(asText(pt), `ooo rust ${i}`)
		}
	})
	await checkAsync('A6 out-of-order delivery (ts -> rust)', async () => {
		const msgs = []
		for (const i of [0, 1, 2]) {
			msgs.push(await bob.repo.encryptMessage({ jid: ALICE_JID, data: text(`ooo ts ${i}`) }))
		}
		for (const i of [1, 2, 0]) {
			const { plaintext } = alice.core.decrypt(addrOf(BOB_JID), msgs[i].type, msgs[i].ciphertext)
			assert.equal(asText(plaintext), `ooo ts ${i}`)
		}
	})
	rmSync(bob.dir, { recursive: true, force: true })
	alice.core.destroy()
}

// =====================================================================
// B. TS Alice -> Rust Bob (pkmsg bootstrap on the Rust side)
// =====================================================================
{
	const alice = await makeTsPeer(ALICE_JID)
	const bob = await makeRustPeer()
	await alice.repo.injectE2ESession({ jid: BOB_JID, session: bob.bundle })
	await checkAsync('B1 TS alice pkmsg decrypts on rust bob', async () => {
		const enc = await alice.repo.encryptMessage({ jid: BOB_JID, data: text('hello rust bob') })
		assert.equal(enc.type, 'pkmsg')
		const { plaintext, identityChanged } = bob.core.decrypt(addrOf(ALICE_JID), enc.type, enc.ciphertext)
		assert.equal(asText(plaintext), 'hello rust bob')
		assert.equal(identityChanged, false)
	})
	await checkAsync('B2 rust bob replies, TS alice decrypts', async () => {
		const enc = bob.core.encrypt(addrOf(ALICE_JID), text('reply from rust bob'))
		const pt = await alice.repo.decryptMessage({ jid: BOB_JID, type: enc.type, ciphertext: enc.ciphertext })
		assert.equal(asText(pt), 'reply from rust bob')
	})
	rmSync(alice.dir, { recursive: true, force: true })
	bob.core.destroy()
}

// =====================================================================
// C. Import/export round-trips
// =====================================================================
{
	// C1: a TS session record imports into a fresh Rust core and the
	// conversation continues without a new pkmsg.
	const bob = await makeTsPeer(BOB_JID)
	const alice = await makeTsPeer(ALICE_JID)
	await alice.repo.injectE2ESession({ jid: BOB_JID, session: bob.bundle })
	const bootstrapMsg = await alice.repo.encryptMessage({ jid: BOB_JID, data: text('c1 first') })
	await bob.repo.decryptMessage({ jid: ALICE_JID, type: bootstrapMsg.type, ciphertext: bootstrapMsg.ciphertext })

	const bobAddr = bob.repo.jidToSignalProtocolAddress(ALICE_JID)
	const { [bobAddr]: tsSession } = await bob.state.keys.get('session', [bobAddr])
	check('C1 TS session record exists to export', () => assert(tsSession))

	const rustBob = await makeRustPeer()
	// rustBob has its own identity; for the import test we need Bob's keys.
	// Re-bootstrap is not possible on a used core, so build a dedicated core:
	rustBob.core.destroy()
	const bobCore = createSignalHybridCore()
	bobCore.bootstrap({
		identityKeyPair: {
			publicKey: Buffer.from(generateSignalPubKey(bob.creds.signedIdentityKey.public)),
			privateKey: Buffer.from(bob.creds.signedIdentityKey.private)
		},
		registrationId: bob.creds.registrationId,
		signedPreKey: {
			keyId: bob.creds.signedPreKey.keyId,
			keyPair: {
				publicKey: Buffer.from(generateSignalPubKey(bob.creds.signedPreKey.keyPair.public)),
				privateKey: Buffer.from(bob.creds.signedPreKey.keyPair.private)
			},
			signature: Buffer.from(bob.creds.signedPreKey.signature)
		},
		preKeys: []
	})
	bobCore.importState({ sessions: { [bobAddr]: tsSession } })
	await checkAsync('C1 imported TS session decrypts the next TS message', async () => {
		// (JS libsignal keeps sending pkmsg until the peer replies, so the
		// type is whatever Alice produces; the imported session must take it.)
		const enc = await alice.repo.encryptMessage({ jid: BOB_JID, data: text('c1 second') })
		const { plaintext } = bobCore.decrypt(addrOf(ALICE_JID), enc.type, enc.ciphertext)
		assert.equal(asText(plaintext), 'c1 second')
	})

	// C2: the Rust core's mutations export back into the TS store and
	// the TS side continues the same conversation.
	await checkAsync('C2 rust session exports into TS store and continues', async () => {
		const enc = bobCore.encrypt(addrOf(ALICE_JID), text('c2 from imported rust bob'))
		const pt = await alice.repo.decryptMessage({ jid: BOB_JID, type: enc.type, ciphertext: enc.ciphertext })
		assert.equal(asText(pt), 'c2 from imported rust bob')

		const mutations = bobCore.exportMutations()
		const exported = mutations.sessions[bobAddr]
		assert(exported, 'mutations must carry the session for the address')
		await bob.state.keys.set({ session: { [bobAddr]: exported } })
		bobCore.ackMutations()
		assert.deepEqual(bobCore.exportMutations().sessions, {})

		const enc2 = await alice.repo.encryptMessage({ jid: BOB_JID, data: text('c2 ts-side continues') })
		const pt2 = await bob.repo.decryptMessage({ jid: ALICE_JID, type: enc2.type, ciphertext: enc2.ciphertext })
		assert.equal(asText(pt2), 'c2 ts-side continues')
	})
	rmSync(bob.dir, { recursive: true, force: true })
	rmSync(alice.dir, { recursive: true, force: true })
	bobCore.destroy()
}

// =====================================================================
// D. Sender keys: both directions + late joiner
// =====================================================================
{
	const GROUP = '123456789@g.us'
	const alice = await makeTsPeer(ALICE_JID)
	const bob = await makeRustPeer()
	const carol = await makeTsPeer(CAROL_JID)

	// TS Alice distributes to Rust Bob
	const aliceSkdm = await alice.repo.getSenderKeyDistributionMessage({ group: GROUP, meId: ALICE_JID })
	bob.core.processSkdm(GROUP, addrOf(ALICE_JID), Buffer.from(aliceSkdm))
	await checkAsync('D1 TS group message decrypts on rust bob', async () => {
		const { ciphertext } = await alice.repo.encryptGroupMessage({ group: GROUP, meId: ALICE_JID, data: text('group hello from ts') })
		const pt = bob.core.decryptGroup(GROUP, addrOf(ALICE_JID), ciphertext)
		assert.equal(asText(pt), 'group hello from ts')
	})

	// Rust Bob distributes to TS Alice + TS Carol; Bob encrypts
	const bobSkdm = bob.core.createSkdm(GROUP, addrOf(BOB_JID))
	await alice.repo.processSenderKeyDistributionMessage({
		item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: bobSkdm },
		authorJid: BOB_JID
	})
	await checkAsync('D2 rust group message decrypts on TS alice', async () => {
		const ct = bob.core.encryptGroup(GROUP, addrOf(BOB_JID), text('group hello from rust'))
		const pt = await alice.repo.decryptGroupMessage({ group: GROUP, authorJid: BOB_JID, msg: ct })
		assert.equal(asText(pt), 'group hello from rust')
	})

	// Late joiner: Carol gets the SKDM only after two more messages,
	// then decrypts the next one.
	const late1 = bob.core.encryptGroup(GROUP, addrOf(BOB_JID), text('late 1'))
	const late2 = bob.core.encryptGroup(GROUP, addrOf(BOB_JID), text('late 2'))
	await alice.repo.decryptGroupMessage({ group: GROUP, authorJid: BOB_JID, msg: late1 })
	await alice.repo.decryptGroupMessage({ group: GROUP, authorJid: BOB_JID, msg: late2 })
	const bobSkdmNow = bob.core.createSkdm(GROUP, addrOf(BOB_JID))
	await carol.repo.processSenderKeyDistributionMessage({
		item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: bobSkdmNow },
		authorJid: BOB_JID
	})
	await checkAsync('D3 late joiner decrypts post-distribution messages', async () => {
		const ct = bob.core.encryptGroup(GROUP, addrOf(BOB_JID), text('after carol joined'))
		const pt = await carol.repo.decryptGroupMessage({ group: GROUP, authorJid: BOB_JID, msg: ct })
		assert.equal(asText(pt), 'after carol joined')
	})
	rmSync(alice.dir, { recursive: true, force: true })
	rmSync(carol.dir, { recursive: true, force: true })
	bob.core.destroy()
}

// =====================================================================
// E. LID mapping ops (bounded cache)
// =====================================================================
{
	const core = createSignalHybridCore()
	core.lidLearn([
		{ pn: '111@s.whatsapp.net', lid: '9001@lid' },
		{ pn: '222@s.whatsapp.net', lid: '9002@lid' }
	])
	check('E1 lid resolve splits known/unknown', () => {
		const { resolved, unknown } = core.lidResolve(['222@s.whatsapp.net', '999@s.whatsapp.net', '111@s.whatsapp.net'])
		assert.deepEqual(unknown, ['999@s.whatsapp.net'])
		assert.equal(resolved.length, 2)
		assert.equal(resolved.find(r => r.pn === '111@s.whatsapp.net').lid, '9001@lid')
	})
	check('E2 lid reverse resolve', () => {
		const { resolved, unknown } = core.lidResolveReverse(['9002@lid', '7777@lid'])
		assert.deepEqual(unknown, ['7777@lid'])
		assert.equal(resolved[0].pn, '222@s.whatsapp.net')
	})
	core.destroy()
}

// =====================================================================
// F. Identity change: session wiped, pkmsg re-establishes, flag set
// =====================================================================
{
	const bob = await makeRustPeer()
	const aliceV1 = await makeTsPeer(ALICE_JID)
	await aliceV1.repo.injectE2ESession({ jid: BOB_JID, session: bob.bundle })
	const m1 = await aliceV1.repo.encryptMessage({ jid: BOB_JID, data: text('before reinstall') })
	const d1 = bob.core.decrypt(addrOf(ALICE_JID), m1.type, m1.ciphertext)
	check('F1 first identity decrypts, no change flag', () => {
		assert.equal(asText(d1.plaintext), 'before reinstall')
		assert.equal(d1.identityChanged, false)
	})

	const aliceV2 = await makeTsPeer(ALICE_JID) // new identity keys, same JID
	await aliceV2.repo.injectE2ESession({ jid: BOB_JID, session: bob.bundleFor(2) })
	const m2 = await aliceV2.repo.encryptMessage({ jid: BOB_JID, data: text('after reinstall') })
	check('F2 identity change is reported and the pkmsg decrypts', () => {
		const d2 = bob.core.decrypt(addrOf(ALICE_JID), m2.type, m2.ciphertext)
		assert.equal(asText(d2.plaintext), 'after reinstall')
		assert.equal(d2.identityChanged, true)
	})
	rmSync(aliceV1.dir, { recursive: true, force: true })
	rmSync(aliceV2.dir, { recursive: true, force: true })
	bob.core.destroy()
}

// =====================================================================
// G. Mutations: consumed pre-key shows up as a deletion batch entry
// =====================================================================
{
	const bob = await makeRustPeer()
	const alice = await makeTsPeer(ALICE_JID)
	await alice.repo.injectE2ESession({ jid: BOB_JID, session: bob.bundle })
	const m = await alice.repo.encryptMessage({ jid: BOB_JID, data: text('consume my prekey') })
	bob.core.decrypt(addrOf(ALICE_JID), m.type, m.ciphertext)
	check('G1 consumed pre-key appears in mutations as null deletion', () => {
		const mutations = bob.core.exportMutations()
		assert.equal(mutations.preKeys['1'], null)
		const bobAddr = '111.0'
		assert(mutations.sessions[bobAddr], 'session mutation present')
		assert(Buffer.isBuffer(mutations.identities[bobAddr]), 'identity mutation present')
	})
	rmSync(alice.dir, { recursive: true, force: true })
	bob.core.destroy()
}

console.log(`signal-interop: all ${passed} checks passed`)
