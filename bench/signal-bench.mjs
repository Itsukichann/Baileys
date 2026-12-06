// R-4: Signal encrypt/decrypt throughput, Rust bridge (wacore-
// libsignal via the into-pattern signalCallInto) vs the JS libsignal
// repository Baileys uses today. Methodology follows the other
// benches: median of 3 runs, both paths in the same process, results
// consumed into a sink so V8 cannot dead-code-eliminate the work.
// Decrypt is measured on pre-generated ciphertext batches (decrypting
// the same ciphertext twice is a protocol error), encrypt in a
// TARGET_MS loop. Payload sizes: 32 B (chat-sized) and 1024 B
// (group-size). Run: node bench/signal-bench.mjs (build first).
process.env.BAILEYS_HYBRID_SIGNAL = '1'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import libsignalPkg from 'libsignal'
import { useMultiFileAuthState } from '../lib/index.js'
import { makeLibSignalRepository } from '../lib/Signal/libsignal.js'
import { addTransactionCapability } from '../lib/Utils/auth-utils.js'
import { createSignalHybridCore } from '../lib/Hybrid/bridge.js'

const libsignal = libsignalPkg.default ?? libsignalPkg
const silentLogger = new Proxy({}, { get: () => () => {} })
const RUNS = 3
// Fixed counts per run instead of a time window: ratchet state is
// stateful, and JS libsignal refuses to decrypt a message whose
// counter is more than 2000 ahead of the receiver's chain, so an
// unbounded encrypt loop would strand the decrypt side.
const ENC_COUNT = 400
const DECRYPT_BATCH = 400
// The JS repository's group encrypt advances the sender chain by 2
// per message (observed: iterations 0, 2, 4, ...), so group counts
// are halved to stay inside the same 2000-step decrypt window.
const GROUP_ENC_COUNT = 200
const GROUP_DECRYPT_BATCH = 200
const median = xs => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]

const ALICE_JID = '111@s.whatsapp.net'
const BOB_JID = '222@s.whatsapp.net'
const GROUP = '123456789@g.us'
const addrOf = jid => ({ name: jid.split('@')[0].split(':')[0], device: 0 })

let sink = 0

const makeTsPeer = async (jid, registrationId) => {
	const dir = mkdtempSync(join(tmpdir(), 'baileys-r4b-'))
	const { state, saveCreds } = await useMultiFileAuthState(dir)
	const identity = await libsignal.keyhelper.generateIdentityKeyPair()
	const signed = await libsignal.keyhelper.generateSignedPreKey(identity, 1)
	const preKey = await libsignal.keyhelper.generatePreKey(1)
	state.creds.signedIdentityKey = { public: Buffer.from(identity.pubKey), private: Buffer.from(identity.privKey) }
	state.creds.signedPreKey = {
		keyId: 1,
		keyPair: { public: Buffer.from(signed.keyPair.pubKey), private: Buffer.from(signed.keyPair.privKey) },
		signature: Buffer.from(signed.signature)
	}
	state.creds.registrationId = registrationId
	await saveCreds()
	await state.keys.set({ 'pre-key': { 1: { public: Buffer.from(preKey.keyPair.pubKey), private: Buffer.from(preKey.keyPair.privKey) } } })
	const keys = addTransactionCapability(state.keys, silentLogger, { maxCommitRetries: 5, delayBetweenTriesMs: 10 })
	const repo = makeLibSignalRepository({ creds: state.creds, keys }, silentLogger)
	const bundle = {
		registrationId,
		identityKey: Buffer.from(identity.pubKey),
		signedPreKey: { keyId: 1, publicKey: Buffer.from(signed.keyPair.pubKey), signature: Buffer.from(signed.signature) },
		preKey: { keyId: 1, publicKey: Buffer.from(preKey.keyPair.pubKey) }
	}
	return { jid, dir, repo, bundle }
}

const makeRustPeer = async registrationId => {
	const core = createSignalHybridCore()
	if (!core) throw new Error('signal hybrid core unavailable')
	const identity = await libsignal.keyhelper.generateIdentityKeyPair()
	const signed = await libsignal.keyhelper.generateSignedPreKey(identity, 1)
	const preKey = await libsignal.keyhelper.generatePreKey(1)
	core.bootstrap({
		identityKeyPair: { publicKey: Buffer.from(identity.pubKey), privateKey: Buffer.from(identity.privKey) },
		registrationId,
		signedPreKey: {
			keyId: 1,
			keyPair: { publicKey: Buffer.from(signed.keyPair.pubKey), privateKey: Buffer.from(signed.keyPair.privKey) },
			signature: Buffer.from(signed.signature)
		},
		preKeys: [
			{ keyId: 1, keyPair: { publicKey: Buffer.from(preKey.keyPair.pubKey), privateKey: Buffer.from(preKey.keyPair.privKey) } }
		]
	})
	const bundle = {
		registrationId,
		identityKey: Buffer.from(identity.pubKey),
		signedPreKey: { keyId: 1, publicKey: Buffer.from(signed.keyPair.pubKey), signature: Buffer.from(signed.signature) },
		preKey: { keyId: 1, publicKey: Buffer.from(preKey.keyPair.pubKey) }
	}
	return { core, bundle }
}

function benchEncrypt(fn, count = ENC_COUNT) {
	for (let i = 0; i < 20; i++) sink += fn()
	const rates = []
	for (let r = 0; r < RUNS; r++) {
		const start = performance.now()
		for (let i = 0; i < count; i++) sink += fn()
		rates.push(count / ((performance.now() - start) / 1000))
	}
	return Math.round(median(rates))
}

async function benchEncryptAsync(fn, count = ENC_COUNT) {
	for (let i = 0; i < 20; i++) sink += await fn()
	const rates = []
	for (let r = 0; r < RUNS; r++) {
		const start = performance.now()
		for (let i = 0; i < count; i++) sink += await fn()
		rates.push(count / ((performance.now() - start) / 1000))
	}
	return Math.round(median(rates))
}

async function benchDecrypt(makeBatch, decryptOne, batchSize = DECRYPT_BATCH) {
	const rates = []
	for (let r = 0; r < RUNS; r++) {
		const batch = await makeBatch(batchSize)
		const start = performance.now()
		for (const ct of batch) {
			sink += await decryptOne(ct)
		}
		rates.push(batch.length / ((performance.now() - start) / 1000))
	}
	return Math.round(median(rates))
}

const payload = size => Buffer.alloc(size, 7)

const results = []
for (const size of [32, 1024]) {
	const data = payload(size)

	// --- JS libsignal (TS repository) ---
	const tsAlice = await makeTsPeer(ALICE_JID, 5101)
	const tsBob = await makeTsPeer(BOB_JID, 5102)
	await tsAlice.repo.injectE2ESession({ jid: BOB_JID, session: tsBob.bundle })
	await tsBob.repo.decryptMessage({ jid: ALICE_JID, type: 'pkmsg', ciphertext: (await tsAlice.repo.encryptMessage({ jid: BOB_JID, data })).ciphertext })
	// Bob replies once so Alice's session is confirmed and she sends
	// plain 'msg' ciphertexts from here on (same on the Rust side).
	await tsAlice.repo.decryptMessage({ jid: BOB_JID, type: 'msg', ciphertext: (await tsBob.repo.encryptMessage({ jid: ALICE_JID, data })).ciphertext })
	const jsEnc = await benchEncryptAsync(async () => (await tsAlice.repo.encryptMessage({ jid: BOB_JID, data })).ciphertext.length)
	const jsDec = await benchDecrypt(
		async n => {
			const batch = []
			for (let i = 0; i < n; i++) batch.push((await tsAlice.repo.encryptMessage({ jid: BOB_JID, data })).ciphertext)
			return batch
		},
		async ct => (await tsBob.repo.decryptMessage({ jid: ALICE_JID, type: 'msg', ciphertext: ct })).length
	)
	const tsSkdm = await tsAlice.repo.getSenderKeyDistributionMessage({ group: GROUP, meId: ALICE_JID })
	await tsBob.repo.processSenderKeyDistributionMessage({ item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: tsSkdm }, authorJid: ALICE_JID })
	const jsGroupEnc = await benchEncryptAsync(async () => (await tsAlice.repo.encryptGroupMessage({ group: GROUP, meId: ALICE_JID, data })).ciphertext.length, GROUP_ENC_COUNT)
	const jsGroupDec = await benchDecrypt(
		async n => {
			const batch = []
			for (let i = 0; i < n; i++) batch.push((await tsAlice.repo.encryptGroupMessage({ group: GROUP, meId: ALICE_JID, data })).ciphertext)
			return batch
		},
		async ct => (await tsBob.repo.decryptGroupMessage({ group: GROUP, authorJid: ALICE_JID, msg: ct })).length,
		GROUP_DECRYPT_BATCH
	)
	rmSync(tsAlice.dir, { recursive: true, force: true })
	rmSync(tsBob.dir, { recursive: true, force: true })

	// --- Rust bridge ---
	const rsAlice = await makeRustPeer(5201)
	const rsBob = await makeRustPeer(5202)
	rsAlice.core.processBundle(addrOf(BOB_JID), rsBob.bundle)
	const first = rsAlice.core.encrypt(addrOf(BOB_JID), data)
	rsBob.core.decrypt(addrOf(ALICE_JID), first.type, first.ciphertext)
	const reply = rsBob.core.encrypt(addrOf(ALICE_JID), data)
	rsAlice.core.decrypt(addrOf(BOB_JID), reply.type, reply.ciphertext)
	const rsEnc = benchEncrypt(() => rsAlice.core.encrypt(addrOf(BOB_JID), data).ciphertext.length)
	const rsDec = await benchDecrypt(
		async n => {
			const batch = []
			for (let i = 0; i < n; i++) batch.push(rsAlice.core.encrypt(addrOf(BOB_JID), data).ciphertext)
			return batch
		},
		async ct => rsBob.core.decrypt(addrOf(ALICE_JID), 'msg', ct).plaintext.length
	)
	const rsSkdm = rsAlice.core.createSkdm(GROUP, addrOf(ALICE_JID))
	rsBob.core.processSkdm(GROUP, addrOf(ALICE_JID), rsSkdm)
	const rsGroupEnc = benchEncrypt(() => rsAlice.core.encryptGroup(GROUP, addrOf(ALICE_JID), data).length, GROUP_ENC_COUNT)
	const rsGroupDec = await benchDecrypt(
		async n => {
			const batch = []
			for (let i = 0; i < n; i++) batch.push(rsAlice.core.encryptGroup(GROUP, addrOf(ALICE_JID), data))
			return batch
		},
		async ct => rsBob.core.decryptGroup(GROUP, addrOf(ALICE_JID), ct).length,
		GROUP_DECRYPT_BATCH
	)
	rsAlice.core.destroy()
	rsBob.core.destroy()

	results.push({ size, jsEnc, rsEnc, jsDec, rsDec, jsGroupEnc, rsGroupEnc, jsGroupDec, rsGroupDec })
}

console.log('| payload | path | JS libsignal ops/s | Rust bridge ops/s | ratio |')
console.log('|---|---|---|---|---|')
for (const r of results) {
	const row = (label, js, rs) =>
		console.log(`| ${r.size} B | ${label} | ${js} | ${rs} | ${(rs / js).toFixed(2)}x |`)
	row('1:1 encrypt', r.jsEnc, r.rsEnc)
	row('1:1 decrypt', r.jsDec, r.rsDec)
	row('group encrypt', r.jsGroupEnc, r.rsGroupEnc)
	row('group decrypt', r.jsGroupDec, r.rsGroupDec)
}
console.log(`sink=${sink}`)
