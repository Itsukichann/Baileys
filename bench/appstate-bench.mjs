// R-7 bench: app-state patch/snapshot application, TS pipeline
// (decodePatches / decodeSyncdSnapshot) vs the Rust bridge op.
// Fixtures are built through the TS pipeline itself (encodeSyncdPatch
// chains combined into one multi-mutation patch), median of 3 runs,
// each run on a fresh state clone. Run with:
//   BAILEYS_HYBRID_APPSTATE=1 node bench/appstate-bench.mjs
import { createHmac } from 'node:crypto'
import { expandAppStateKeys } from 'whatsapp-rust-bridge'
import { proto } from '../WAProto/index.js'
import { applyAppStatePatchHybrid, applyAppStateSnapshotHybrid } from '../lib/Hybrid/bridge.js'
import { decodePatches, decodeSyncdSnapshot, encodeSyncdPatch, newLTHashState } from '../lib/Utils/chat-utils.js'

const SET = proto.SyncdMutation.SyncdOperation.SET
const KEY_ID = Buffer.from('r7-key-id-1')
const KEY_DATA = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff))
const keyIdB64 = KEY_ID.toString('base64')
const getKey = async id => (id === keyIdB64 ? { keyData: KEY_DATA } : null)
const keysInput = [{ keyId: KEY_ID, keyData: KEY_DATA }]
const silentLogger = { warn() {}, info() {}, debug() {}, trace() {}, error() {} }

const cloneState = s => ({
	version: s.version,
	hash: Buffer.from(s.hash),
	indexValueMap: Object.fromEntries(Object.entries(s.indexValueMap).map(([k, v]) => [k, { valueMac: Buffer.from(v.valueMac) }]))
})

const u64be = n => {
	const b = Buffer.alloc(8)
	b.writeBigUInt64BE(BigInt(n))
	return b
}

const buildPatch = async count => {
	let state = newLTHashState()
	const patches = []
	for (let i = 0; i < count; i++) {
		const { patch, state: next } = await encodeSyncdPatch(
			{
				type: 'regular',
				index: ['contact', `${100000 + i}@s.whatsapp.net`],
				syncAction: { contactAction: { fullName: `User ${i}`, firstName: 'User' } },
				apiVersion: 3,
				operation: SET
			},
			keyIdB64,
			state,
			getKey
		)
		patches.push({ ...patch, version: { version: next.version } })
		state = next
	}

	const last = patches[patches.length - 1]
	const mutations = patches.flatMap(p => p.mutations)
	const valueMacs = mutations.map(m => m.record.value.blob.slice(-32))
	const { patchMacKey } = expandAppStateKeys(KEY_DATA)
	const patchMac = createHmac('sha256', Buffer.from(patchMacKey))
		.update(Buffer.concat([Buffer.from(last.snapshotMac), ...valueMacs.map(v => Buffer.from(v)), u64be(last.version.version), Buffer.from('regular', 'utf-8')]))
		.digest()
	const combined = { version: last.version, mutations, snapshotMac: last.snapshotMac, patchMac, keyId: { id: KEY_ID } }
	const snapshot = {
		version: { version: state.version },
		records: mutations.map(m => m.record),
		mac: last.snapshotMac,
		keyId: { id: KEY_ID }
	}
	return { combined, snapshot, finalState: state }
}

const median = xs => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]

const timeIt = async (fn, runs = 3) => {
	const times = []
	for (let i = 0; i < runs; i++) {
		const t0 = performance.now()
		await fn()
		times.push(performance.now() - t0)
	}

	return median(times)
}

const patchWire = p => proto.SyncdPatch.encode(proto.SyncdPatch.fromObject(p)).finish()
const snapWire = s => proto.SyncdSnapshot.encode(proto.SyncdSnapshot.fromObject(s)).finish()
const clonePatch = p => proto.SyncdPatch.decode(patchWire(p))
const cloneSnapshot = s => proto.SyncdSnapshot.decode(snapWire(s))

for (const count of [10, 500, 3000]) {
	const { combined, snapshot } = await buildPatch(count)
	const wire = patchWire(combined)
	const sWire = snapWire(snapshot)

	const tsPatchMs = await timeIt(async () => {
		await decodePatches('regular', [clonePatch(combined)], newLTHashState(), getKey, {}, undefined, silentLogger, true)
	})
	const rsPatchMs = await timeIt(async () => {
		const r = applyAppStatePatchHybrid('regular', newLTHashState(), wire, keysInput)
		if (r.status !== 'applied') throw new Error(`patch status ${r.status}`)
	})
	const tsSnapMs = await timeIt(async () => {
		await decodeSyncdSnapshot('regular', cloneSnapshot(snapshot), getKey, undefined, true, silentLogger)
	})
	const rsSnapMs = await timeIt(async () => {
		const r = applyAppStateSnapshotHybrid('regular', sWire, keysInput)
		if (r.status !== 'applied') throw new Error(`snapshot status ${r.status}`)
	})

	console.log(
		`mutations=${count} patch: TS ${tsPatchMs.toFixed(1)} ms | Rust ${rsPatchMs.toFixed(1)} ms (${(tsPatchMs / rsPatchMs).toFixed(2)}x) | ` +
			`snapshot: TS ${tsSnapMs.toFixed(1)} ms | Rust ${rsSnapMs.toFixed(1)} ms (${(tsSnapMs / rsSnapMs).toFixed(2)}x)`
	)
}

console.log(`bench process RSS: ${(process.memoryUsage().rss / 1048576).toFixed(1)} MB (harness footprint, not per-account)`)
