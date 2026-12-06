// R-4 state + bounds harness: sender-key record import/export round
// trips between the Rust core and the TS store, the LID cache bound,
// and the flag-off fallback contract.
//   node native/signal-state.test.mjs
import assert from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import libsignalPkg from 'libsignal'
import { useMultiFileAuthState } from '../lib/index.js'
import { makeLibSignalRepository } from '../lib/Signal/libsignal.js'
import { generateSignalPubKey } from '../lib/Utils/crypto.js'
import { addTransactionCapability } from '../lib/Utils/auth-utils.js'
import { BufferJSON } from '../lib/Utils/generics.js'
import { createSignalHybridCore } from '../lib/Hybrid/bridge.js'

const libsignal = libsignalPkg.default ?? libsignalPkg
const silentLogger = new Proxy({}, { get: () => () => {} })
let passed = 0
const ok = name => {
	passed++
	console.log(`ok - ${name}`)
}

const ALICE_JID = '111@s.whatsapp.net'
const BOB_JID = '222@s.whatsapp.net'
const GROUP = '123456789@g.us'
const addrOf = jid => ({ name: jid.split('@')[0].split(':')[0], device: 0 })
const text = s => Buffer.from(s, 'utf8')
const asText = b => Buffer.from(b).toString('utf8')

// Flag-off contract first (env not yet set in this process).
assert.equal(createSignalHybridCore(), null)
ok('flag off -> createSignalHybridCore returns null (TS repository is the path)')
process.env.BAILEYS_HYBRID_SIGNAL = '1'

const makeTsPeer = async jid => {
	const dir = mkdtempSync(join(tmpdir(), 'baileys-r4s-'))
	const { state } = await useMultiFileAuthState(dir)
	const keys = addTransactionCapability(state.keys, silentLogger, { maxCommitRetries: 5, delayBetweenTriesMs: 10 })
	const repo = makeLibSignalRepository({ creds: state.creds, keys }, silentLogger)
	return { jid, dir, state: { creds: state.creds, keys }, repo, creds: state.creds }
}

const makeRustPeer = async () => {
	const core = createSignalHybridCore()
	assert(core)
	const identity = await libsignal.keyhelper.generateIdentityKeyPair()
	const signed = await libsignal.keyhelper.generateSignedPreKey(identity, 1)
	core.bootstrap({
		identityKeyPair: { publicKey: Buffer.from(identity.pubKey), privateKey: Buffer.from(identity.privKey) },
		registrationId: 4321,
		signedPreKey: {
			keyId: 1,
			keyPair: { publicKey: Buffer.from(signed.keyPair.pubKey), privateKey: Buffer.from(signed.keyPair.privKey) },
			signature: Buffer.from(signed.signature)
		},
		preKeys: []
	})
	return { core }
}

// --- Sender-key export: Rust -> TS store --------------------------------
{
	const alice = await makeRustPeer()
	const bob = await makeTsPeer(BOB_JID)
	const skdm = alice.core.createSkdm(GROUP, addrOf(ALICE_JID))
	await bob.repo.processSenderKeyDistributionMessage({
		item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: skdm },
		authorJid: ALICE_JID
	})
	const ct1 = alice.core.encryptGroup(GROUP, addrOf(ALICE_JID), text('export test 1'))
	; assert.equal(asText(await bob.repo.decryptGroupMessage({ group: GROUP, authorJid: ALICE_JID, msg: ct1 })), 'export test 1'); 

	// Export Alice's sender-key record from Rust and overwrite Bob's
	// TS-side record with it; the conversation must continue.
	const mutations = alice.core.exportMutations()
	const name = Object.keys(mutations.senderKeys)[0]
	assert(name && name.startsWith(`${GROUP}::111::0`), `sender key name is the Baileys store id (${name})`)
	const structures = mutations.senderKeys[name]
	assert(Array.isArray(structures))
	await bob.state.keys.set({ 'sender-key': { [name]: Buffer.from(JSON.stringify(structures)) } })
	alice.core.ackMutations()
	const ct2 = alice.core.encryptGroup(GROUP, addrOf(ALICE_JID), text('export test 2'))
	; assert.equal(asText(await bob.repo.decryptGroupMessage({ group: GROUP, authorJid: ALICE_JID, msg: ct2 })), 'export test 2'); 
	ok('sender-key record exports from Rust into the TS store and the conversation continues')
	rmSync(bob.dir, { recursive: true, force: true })
	alice.core.destroy()
}

// --- Sender-key import: TS store -> Rust --------------------------------
{
	const alice = await makeTsPeer(ALICE_JID)
	const bob = await makeRustPeer()
	const skdm = await alice.repo.getSenderKeyDistributionMessage({ group: GROUP, meId: ALICE_JID })
	bob.core.processSkdm(GROUP, addrOf(ALICE_JID), Buffer.from(skdm))
	const ct1 = (await alice.repo.encryptGroupMessage({ group: GROUP, meId: ALICE_JID, data: text('import test 1') })).ciphertext
	assert.equal(asText(bob.core.decryptGroup(GROUP, addrOf(ALICE_JID), ct1)), 'import test 1')

	// Read Alice's own sender-key record out of her TS store, import it
	// into a FRESH Rust core (as Alice), and encrypt with it: Bob (who
	// only has the SKDM state) must decrypt.
	const name = `${GROUP}::111::0`
	const { [name]: stored } = await alice.state.keys.get('sender-key', [name])
	assert(stored, 'TS store holds alice sender-key record')
	const structures = JSON.parse(Buffer.from(stored).toString('utf8'), BufferJSON.reviver)
	const aliceCore = createSignalHybridCore()
	const identity = {
		publicKey: Buffer.from(generateSignalPubKey(alice.creds.signedIdentityKey.public)),
		privateKey: Buffer.from(alice.creds.signedIdentityKey.private)
	}
	aliceCore.bootstrap({
		identityKeyPair: identity,
		registrationId: alice.creds.registrationId,
		signedPreKey: {
			keyId: alice.creds.signedPreKey.keyId,
			keyPair: {
				publicKey: Buffer.from(generateSignalPubKey(alice.creds.signedPreKey.keyPair.public)),
				privateKey: Buffer.from(alice.creds.signedPreKey.keyPair.private)
			},
			signature: Buffer.from(alice.creds.signedPreKey.signature)
		},
		preKeys: []
	})
	aliceCore.importState({ senderKeys: { [name]: structures } })
	const ct2 = aliceCore.encryptGroup(GROUP, addrOf(ALICE_JID), text('import test 2'))
	assert.equal(asText(bob.core.decryptGroup(GROUP, addrOf(ALICE_JID), ct2)), 'import test 2')
	ok('sender-key record imports from the TS store into Rust and encrypts compatibly')
	rmSync(alice.dir, { recursive: true, force: true })
	bob.core.destroy()
	aliceCore.destroy()
}

// --- LID cache bound (env override read at core creation) ---------------
{
	process.env.BAILEYS_HYBRID_SIGNAL_LID_MAX = '3'
	const core = createSignalHybridCore()
	for (let i = 1; i <= 5; i++) {
		core.lidLearn([{ pn: `${100 + i}@s.whatsapp.net`, lid: `${900 + i}@lid` }])
	}

	const { resolved, unknown } = core.lidResolve([
		'101@s.whatsapp.net',
		'102@s.whatsapp.net',
		'103@s.whatsapp.net',
		'104@s.whatsapp.net',
		'105@s.whatsapp.net'
	])
	assert.deepEqual(unknown, ['101@s.whatsapp.net', '102@s.whatsapp.net'])
	assert.equal(resolved.length, 3)
	ok('LID cache is hard-bounded (max=3 via env): oldest entries evicted, no timers')
	delete process.env.BAILEYS_HYBRID_SIGNAL_LID_MAX
	core.destroy()
}

console.log(`signal-state: all ${passed} checks passed`)
