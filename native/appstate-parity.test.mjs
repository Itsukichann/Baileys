// Parity harness: Rust app-state engine (bridge) vs the TS pipeline
// (decodePatches / decodeSyncdSnapshot from src/Utils/chat-utils.ts).
//
// Fixtures are built through the TS pipeline itself: valid snapshots and
// patches are produced by encodeSyncdPatch with a fixed app-state sync
// key (real key expansion, real MACs, real LTHash), then applied through
// both implementations and compared on a canonicalised deep-equal
// (mutations, version, hash, indexValueMap). Tamper fixtures flip MAC
// bytes on those valid fixtures. No live WhatsApp account is involved.
//
//   BAILEYS_HYBRID_APPSTATE=1 node native/appstate-parity.test.mjs
import assert from 'node:assert'
import { createHmac } from 'node:crypto'
import { expandAppStateKeys } from 'whatsapp-rust-bridge'
import { proto } from '../WAProto/index.js'
import {
	applyAppStatePatchHybrid,
	applyAppStateSnapshotHybrid,
	getAppStateRoutingStats,
	resetAppStateRoutingStats
} from '../lib/Hybrid/bridge.js'
import {
	decodePatches,
	decodeSyncdSnapshot,
	encodeSyncdPatch,
	LTHashMismatchError,
	newLTHashState
} from '../lib/Utils/chat-utils.js'

let checks = 0
const ok = (cond, label) => {
	assert.ok(cond, label)
	checks++
	console.log(`ok - ${label}`)
}
const eq = (a, b, label) => {
	assert.deepStrictEqual(a, b, label)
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

// ---------------------------------------------------------------------------
// Fixture construction through the TS pipeline itself.
// ---------------------------------------------------------------------------

const SET = proto.SyncdMutation.SyncdOperation.SET
const REMOVE = proto.SyncdMutation.SyncdOperation.REMOVE

const KEY_ID = Buffer.from('r7-key-id-1')
const KEY_DATA = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff))
const keyIdB64 = KEY_ID.toString('base64')
const keyStore = new Map([[keyIdB64, { keyData: KEY_DATA }]])
const getKey = async idB64 => keyStore.get(idB64) ?? null
const keysInput = [{ keyId: KEY_ID, keyData: KEY_DATA }]
const silentLogger = { warn() {}, info() {}, debug() {}, trace() {}, error() {} }

const cloneState = s => ({
	version: s.version,
	hash: Buffer.from(s.hash),
	indexValueMap: Object.fromEntries(
		Object.entries(s.indexValueMap).map(([k, v]) => [k, { valueMac: Buffer.from(v.valueMac) }])
	)
})

const stateCanon = s => ({
	version: s.version,
	hash: Buffer.from(s.hash).toString('hex'),
	map: Object.entries(s.indexValueMap)
		.map(([k, v]) => [k, Buffer.from(v.valueMac).toString('hex')])
		.sort()
})

// TS surfaces mutations through ChatMutationMap (keyed by the index
// string, last write wins — a repeated index in one patch/snapshot
// collapses to its final mutation), while the bridge returns the full
// ordered emission list. Folding the list through the same map
// semantics is the equivalence relation; the fold is idempotent, so
// both sides go through it.
const mutationsCanon = mutations => {
	const map = new Map()
	for (const m of mutations) {
		map.set(JSON.stringify(m.index), {
			index: m.index,
			syncAction: canon(proto.SyncActionData.decode(proto.SyncActionData.encode(m.syncAction).finish()))
		})
	}

	return [...map.values()].sort((a, b) => JSON.stringify(a.index).localeCompare(JSON.stringify(b.index)))
}

const ACTIONS = [
	{ index: ['contact', '111@s.whatsapp.net'], syncAction: { contactAction: { fullName: 'Alice', firstName: 'Alice' } } },
	{ index: ['contact', '222@s.whatsapp.net'], syncAction: { contactAction: { fullName: 'Bob', firstName: 'Bob' } } },
	{ index: ['mute', '333@g.us'], syncAction: { muteAction: { muted: true } } },
	{ index: ['pin_v1', '444@g.us'], syncAction: { pinAction: { pinned: true } } },
	{ index: ['contact', '111@s.whatsapp.net'], syncAction: { contactAction: { fullName: 'Alice Cooper', firstName: 'Alice' } } }
]

const buildChain = async (name, actions) => {
	let state = newLTHashState()
	const patches = []
	for (const a of actions) {
		const { patch, state: next } = await encodeSyncdPatch(
			{ type: name, index: a.index, syncAction: a.syncAction, apiVersion: 3, operation: a.operation ?? SET },
			keyIdB64,
			state,
			getKey
		)
		// encodeSyncdPatch does not stamp the patch version (the stanza
		// layer does, from the collection version); mirror that here.
		patches.push({ ...patch, version: { version: next.version } })
		state = next
	}

	return { patches, state }
}

const u64be = n => {
	const b = Buffer.alloc(8)
	b.writeBigUInt64BE(BigInt(n))
	return b
}

/** Combine sequential single-mutation patches into one multi-mutation patch. */
const combinePatches = (name, patches) => {
	const last = patches[patches.length - 1]
	const mutations = patches.flatMap(p => p.mutations)
	const valueMacs = mutations.map(m => m.record.value.blob.slice(-32))
	const { patchMacKey } = expandAppStateKeys(KEY_DATA)
	const patchMac = createHmac('sha256', Buffer.from(patchMacKey))
		.update(Buffer.concat([Buffer.from(last.snapshotMac), ...valueMacs.map(v => Buffer.from(v)), u64be(last.version.version), Buffer.from(name, 'utf-8')]))
		.digest()
	return {
		version: last.version,
		mutations,
		snapshotMac: last.snapshotMac,
		patchMac,
		keyId: { id: KEY_ID }
	}
}

const patchWire = patch => proto.SyncdPatch.encode(proto.SyncdPatch.fromObject(patch)).finish()
const clonePatch = patch => proto.SyncdPatch.decode(patchWire(patch))
const snapshotWire = snap => proto.SyncdSnapshot.encode(proto.SyncdSnapshot.fromObject(snap)).finish()
const cloneSnapshot = snap => proto.SyncdSnapshot.decode(snapshotWire(snap))

const tsPatch = async (name, state, patch, validateMacs = true) => {
	const { state: s, mutationMap } = await decodePatches(
		name,
		[clonePatch(patch)],
		cloneState(state),
		getKey,
		{},
		undefined,
		silentLogger,
		validateMacs
	)
	return { state: s, mutations: Object.values(mutationMap) }
}

const tsSnapshot = async (name, snapshot, validateMacs = true) => {
	const { state: s, mutationMap } = await decodeSyncdSnapshot(
		name,
		cloneSnapshot(snapshot),
		getKey,
		undefined,
		validateMacs,
		silentLogger
	)
	return { state: s, mutations: Object.values(mutationMap) }
}

const flip = (buf, at = 0) => {
	const b = Buffer.from(buf)
	b[at] ^= 0xff
	return b
}

// ---------------------------------------------------------------------------
// 0. Flag-off contract: both ops return null, TS fallback is the caller's.
// ---------------------------------------------------------------------------
{
	const saved = process.env.BAILEYS_HYBRID_APPSTATE
	delete process.env.BAILEYS_HYBRID_APPSTATE
	const { patches, state } = await buildChain('regular', ACTIONS.slice(0, 1))
	ok(applyAppStatePatchHybrid('regular', state, patchWire(patches[0]), keysInput) === null, 'flag off: patch op returns null')
	ok(applyAppStateSnapshotHybrid('regular', snapshotWire({ version: { version: 0 }, records: [], keyId: { id: KEY_ID } }), keysInput) === null, 'flag off: snapshot op returns null')
	process.env.BAILEYS_HYBRID_APPSTATE = saved ?? '1'
}

// ---------------------------------------------------------------------------
// 1. Snapshot built from a chain applies identically (state + mutations).
// ---------------------------------------------------------------------------
const chain1 = await buildChain('regular', ACTIONS)
const snapshot1 = {
	version: { version: chain1.state.version },
	records: chain1.patches.map(p => p.mutations[0].record),
	mac: chain1.patches[chain1.patches.length - 1].snapshotMac,
	keyId: { id: KEY_ID }
}
{
	const ts = await tsSnapshot('regular', snapshot1)
	const rs = applyAppStateSnapshotHybrid('regular', snapshotWire(snapshot1), keysInput)
	ok(rs !== null, 'snapshot: bridge engaged')
	eq(rs.status, 'applied', 'snapshot: status applied')
	eq(rs.snapshotMacValid, true, 'snapshot: mac valid')
	eq(rs.resyncRequired, false, 'snapshot: no resync')
	eq(stateCanon(rs.state), stateCanon(ts.state), 'snapshot: state identical to TS (version, hash, map)')
	eq(mutationsCanon(rs.mutations), mutationsCanon(ts.mutations), 'snapshot: mutations identical to TS')
	eq(stateCanon(rs.state), stateCanon(chain1.state), 'snapshot: reproduces the chain state')
}

// ---------------------------------------------------------------------------
// 2. Valid patches apply identically, sequentially and combined.
// ---------------------------------------------------------------------------
{
	// sequential single-mutation patches, state chained through both engines
	let tsState = newLTHashState()
	let rsState = newLTHashState()
	for (const [i, patch] of chain1.patches.entries()) {
		const ts = await tsPatch('regular', tsState, patch)
		const rs = applyAppStatePatchHybrid('regular', rsState, patchWire(patch), keysInput)
		eq(rs.status, 'applied', `patch ${i}: status applied`)
		eq(rs.snapshotMacValid, true, `patch ${i}: snapshot mac valid`)
		eq(stateCanon(rs.state), stateCanon(ts.state), `patch ${i}: state identical to TS`)
		eq(mutationsCanon(rs.mutations), mutationsCanon(ts.mutations), `patch ${i}: mutations identical to TS`)
		tsState = ts.state
		rsState = rs.state
	}

	// one combined 5-mutation patch onto the empty state
	const combined = combinePatches('regular', chain1.patches)
	const ts = await tsPatch('regular', newLTHashState(), combined)
	const rs = applyAppStatePatchHybrid('regular', newLTHashState(), patchWire(combined), keysInput)
	eq(rs.status, 'applied', 'combined patch: status applied')
	eq(stateCanon(rs.state), stateCanon(ts.state), 'combined patch: state identical to TS')
	eq(mutationsCanon(rs.mutations), mutationsCanon(ts.mutations), 'combined patch: mutations identical to TS')
	eq(stateCanon(rs.state), stateCanon(chain1.state), 'combined patch: reproduces the chain state')
}

// ---------------------------------------------------------------------------
// 3. Tampered patch MAC -> resync signal, no mutations, version advanced.
// ---------------------------------------------------------------------------
{
	const base = chain1.state
	const { patch: rawPatch, state: eveState } = await encodeSyncdPatch(
		{ type: 'regular', index: ['contact', '555@s.whatsapp.net'], syncAction: { contactAction: { fullName: 'Eve', firstName: 'Eve' } }, apiVersion: 3, operation: SET },
		keyIdB64,
		cloneState(base),
		getKey
	)
	const patch = { ...rawPatch, version: { version: eveState.version } }
	const tampered = { ...patch, patchMac: flip(patch.patchMac) }
	const ts = await tsPatch('regular', base, tampered)
	const rs = applyAppStatePatchHybrid('regular', cloneState(base), patchWire(tampered), keysInput)
	eq(rs.status, 'patch-mac-invalid', 'tampered patch mac: status')
	eq(rs.resyncRequired, true, 'tampered patch mac: resync required')
	eq(rs.mutations.length, 0, 'tampered patch mac: no mutations')
	eq(stateCanon(rs.state), stateCanon(ts.state), 'tampered patch mac: state identical to TS (version advanced, hash/map untouched)')
}

// ---------------------------------------------------------------------------
// 4. Tampered index MAC (2nd record) -> resync, earlier mutations kept,
//    state hash/map untouched.
// ---------------------------------------------------------------------------
{
	const combined = combinePatches('regular', chain1.patches.slice(0, 3))
	const tampered = clonePatch(combined)
	tampered.mutations[1].record.index.blob = flip(tampered.mutations[1].record.index.blob)
	const ts = await tsPatch('regular', newLTHashState(), tampered)
	const rs = applyAppStatePatchHybrid('regular', newLTHashState(), patchWire(tampered), keysInput)
	eq(rs.status, 'index-mac-invalid', 'tampered index mac: status')
	eq(rs.resyncRequired, true, 'tampered index mac: resync required')
	eq(mutationsCanon(rs.mutations), mutationsCanon(ts.mutations), 'tampered index mac: partial mutations identical to TS')
	eq(rs.mutations.length, 1, 'tampered index mac: only the first mutation survives')
	eq(stateCanon(rs.state), stateCanon(ts.state), 'tampered index mac: state identical to TS')
}

// ---------------------------------------------------------------------------
// 5. Tampered ciphertext (the record's value MAC no longer matches its
//    content, but the patch MAC — computed over the value MACs — still
//    verifies): the record is skipped by both, and the post-apply
//    snapshot MAC mismatch surfaces as a resync signal. (Flipping the
//    value MAC itself would break the patch MAC instead — that is
//    case 3's territory.)
// ---------------------------------------------------------------------------
{
	const combined = combinePatches('regular', chain1.patches.slice(0, 3))
	const tampered = clonePatch(combined)
	const blob = Buffer.from(tampered.mutations[1].record.value.blob)
	blob[20] ^= 0xff
	tampered.mutations[1].record.value.blob = blob
	// decodePatches no longer resolves with the diverged state
	// on a snapshot MAC mismatch — it throws LTHashMismatchError so the caller
	// resyncs from a snapshot. There is no TS result to compare against; the
	// parity claim is now the throw itself + the bridge's structured status.
	let tsErr
	try {
		await tsPatch('regular', newLTHashState(), tampered)
	} catch (err) {
		tsErr = err
	}

	ok(tsErr instanceof LTHashMismatchError, 'tampered value mac: decodePatches throws LTHashMismatchError (M7)')
	eq(tsErr?.patchName, 'regular', 'tampered value mac: error patch name')
	const rs = applyAppStatePatchHybrid('regular', newLTHashState(), patchWire(tampered), keysInput)
	eq(rs.status, 'applied-snapshot-mac-mismatch', 'tampered value mac: status')
	eq(rs.resyncRequired, true, 'tampered value mac: resync required')
	eq(rs.snapshotMacValid, false, 'tampered value mac: snapshot mac invalid')
}

// ---------------------------------------------------------------------------
// 6. Snapshot MAC mismatch -> resync signal, partial state kept like TS.
// ---------------------------------------------------------------------------
{
	const tampered = { ...snapshot1, mac: flip(snapshot1.mac) }
	const ts = await tsSnapshot('regular', tampered)
	const rs = applyAppStateSnapshotHybrid('regular', snapshotWire(tampered), keysInput)
	eq(rs.status, 'snapshot-mac-invalid', 'tampered snapshot mac: status')
	eq(rs.resyncRequired, true, 'tampered snapshot mac: resync required')
	eq(rs.snapshotMacValid, false, 'tampered snapshot mac: mac invalid')
	eq(stateCanon(rs.state), stateCanon(ts.state), 'tampered snapshot mac: partial state identical to TS')
	eq(mutationsCanon(rs.mutations), mutationsCanon(ts.mutations), 'tampered snapshot mac: mutations identical to TS')
}

// ---------------------------------------------------------------------------
// 7. Patch against the wrong base state -> snapshot MAC mismatch; the TS
//    entry throws LTHashMismatchError and the bridge reports the
//    structured mismatch status.
// ---------------------------------------------------------------------------
{
	const other = await buildChain('regular', [
		{ index: ['contact', '999@s.whatsapp.net'], syncAction: { contactAction: { fullName: 'Zed', firstName: 'Zed' } } }
	])
	const patch = chain1.patches[0]
	// As in case 5, the TS entry now throws on the diverged
	// state instead of returning it — assert the throw + the bridge status.
	let tsErr
	try {
		await tsPatch('regular', other.state, patch)
	} catch (err) {
		tsErr = err
	}

	ok(tsErr instanceof LTHashMismatchError, 'wrong base: decodePatches throws LTHashMismatchError (M7)')
	const rs = applyAppStatePatchHybrid('regular', cloneState(other.state), patchWire(patch), keysInput)
	eq(rs.status, 'applied-snapshot-mac-mismatch', 'wrong base: status')
	eq(rs.resyncRequired, true, 'wrong base: resync required')
}

// ---------------------------------------------------------------------------
// 8. Missing key -> structured missing-key result; TS throws isMissingKey.
// ---------------------------------------------------------------------------
{
	let tsThrewMissing = false
	try {
		await decodePatches('regular', [clonePatch(chain1.patches[0])], newLTHashState(), async () => null, {}, undefined, silentLogger, true)
	} catch (err) {
		tsThrewMissing = err?.data?.isMissingKey === true
	}

	ok(tsThrewMissing, 'missing key: TS reference throws isMissingKey')
	const rs = applyAppStatePatchHybrid('regular', newLTHashState(), patchWire(chain1.patches[0]), [])
	eq(rs.status, 'missing-key', 'missing key: status')
	eq(rs.resyncRequired, false, 'missing key: not a resync (collection is parked, per TS)')
	eq(rs.state, null, 'missing key: no state returned')
	const rsSnap = applyAppStateSnapshotHybrid('regular', snapshotWire(snapshot1), [])
	eq(rsSnap.status, 'missing-key', 'missing key (snapshot): status')
	eq(rsSnap.state, null, 'missing key (snapshot): no state returned')
}

// ---------------------------------------------------------------------------
// 9. Multiple collections: name is bound into the MACs.
// ---------------------------------------------------------------------------
{
	const crit = await buildChain('critical_block', ACTIONS.slice(0, 2))
	const rs = applyAppStatePatchHybrid('critical_block', newLTHashState(), patchWire(crit.patches[0]), keysInput)
	eq(rs.status, 'applied', 'critical_block patch: applied under its own name')
	const rsWrong = applyAppStatePatchHybrid('regular', newLTHashState(), patchWire(crit.patches[0]), keysInput)
	eq(rsWrong.status, 'patch-mac-invalid', 'critical_block patch under regular: patch mac invalid')
	const tsWrong = await tsPatch('regular', newLTHashState(), crit.patches[0])
	eq(stateCanon(rsWrong.state), stateCanon(tsWrong.state), 'wrong-name patch: state identical to TS')
	for (const name of ['critical_unblock_low', 'regular_high', 'regular_low']) {
		const c = await buildChain(name, ACTIONS.slice(0, 1))
		const r = applyAppStatePatchHybrid(name, newLTHashState(), patchWire(c.patches[0]), keysInput)
		eq(r.status, 'applied', `${name}: patch applied`)
	}
}

// ---------------------------------------------------------------------------
// 10. REMOVE flow: set, remove, set again — states agree at every step.
// ---------------------------------------------------------------------------
{
	const seq = [
		{ index: ['contact', '777@s.whatsapp.net'], syncAction: { contactAction: { fullName: 'Sev', firstName: 'Sev' } }, operation: SET },
		{ index: ['contact', '777@s.whatsapp.net'], syncAction: { contactAction: { fullName: 'Sev', firstName: 'Sev' } }, operation: REMOVE },
		{ index: ['contact', '777@s.whatsapp.net'], syncAction: { contactAction: { fullName: 'Sev2', firstName: 'Sev2' } }, operation: SET },
		// REMOVE of an index that was never present: TS mix() no-ops it
		{ index: ['contact', 'never@s.whatsapp.net'], syncAction: { contactAction: { fullName: 'Ghost', firstName: 'Ghost' } }, operation: REMOVE }
	]
	const { patches } = await buildChain('regular', seq)
	// Oracle for the post-apply snapshot-MAC check, computed with the
	// TS formula: encodeSyncdPatch re-adds a REMOVE'd index to its own
	// state map after the LTHash mix (chat-utils.ts, the unconditional
	// indexValueMap assignment after generator.finish()), so the
	// encoder's chain state — and therefore the NEXT patch's
	// snapshotMac — diverges from what any decoder computes. Both
	// decoders must agree with each other and both must flag it.
	const { snapshotMacKey } = expandAppStateKeys(KEY_DATA)
	const oracleStatus = (patch, stateAfter) => {
		const computed = createHmac('sha256', Buffer.from(snapshotMacKey))
			.update(Buffer.concat([Buffer.from(stateAfter.hash), u64be(stateAfter.version), Buffer.from('regular', 'utf-8')]))
			.digest()
		return computed.equals(Buffer.from(patch.snapshotMac)) ? 'applied' : 'applied-snapshot-mac-mismatch'
	}

	let tsState = newLTHashState()
	let rsState = newLTHashState()
	for (const [i, patch] of patches.entries()) {
		const rs = applyAppStatePatchHybrid('regular', rsState, patchWire(patch), keysInput)
		if (rs.status === 'applied-snapshot-mac-mismatch') {
			// At this patch the TS entry throws instead of
			// returning the diverged state, and the sync flow aborts (caller
			// resyncs) — later patches have no TS counterpart to compare.
			let tsErr
			try {
				await tsPatch('regular', tsState, patch)
			} catch (err) {
				tsErr = err
			}

			ok(tsErr instanceof LTHashMismatchError, `remove-flow patch ${i}: decodePatches throws LTHashMismatchError (M7)`)
			eq(rs.status, oracleStatus(patch, rs.state), `remove-flow patch ${i}: status matches the TS post-check oracle`)
			break
		}

		const ts = await tsPatch('regular', tsState, patch)
		eq(rs.status, oracleStatus(patch, ts.state), `remove-flow patch ${i}: status matches the TS post-check oracle`)
		eq(stateCanon(rs.state), stateCanon(ts.state), `remove-flow patch ${i}: state identical to TS`)
		tsState = ts.state
		rsState = rs.state
	}
}

// ---------------------------------------------------------------------------
// 11. validateMacs=false: a tampered patch MAC is not checked by either.
// ---------------------------------------------------------------------------
{
	const tampered = { ...chain1.patches[0], patchMac: flip(chain1.patches[0].patchMac) }
	const ts = await tsPatch('regular', newLTHashState(), tampered, false)
	const rs = applyAppStatePatchHybrid('regular', newLTHashState(), patchWire(tampered), keysInput, { validateMacs: false })
	eq(rs.status, 'applied', 'validateMacs=false: tampered patch applies')
	eq(rs.snapshotMacValid, null, 'validateMacs=false: snapshot mac not evaluated')
	eq(stateCanon(rs.state), stateCanon(ts.state), 'validateMacs=false: state identical to TS')
}

// ---------------------------------------------------------------------------
// 12. collectMutations=false: state advances, no mutations returned.
// ---------------------------------------------------------------------------
{
	const ts = await tsPatch('regular', newLTHashState(), chain1.patches[0])
	const rs = applyAppStatePatchHybrid('regular', newLTHashState(), patchWire(chain1.patches[0]), keysInput, { collectMutations: false })
	eq(rs.status, 'applied', 'collectMutations=false: applied')
	eq(rs.mutations.length, 0, 'collectMutations=false: no mutations')
	eq(stateCanon(rs.state), stateCanon(ts.state), 'collectMutations=false: state identical to TS')
}

// ---------------------------------------------------------------------------
// 13. Malformed wire -> structured malformed result, never a crash.
// ---------------------------------------------------------------------------
{
	const wire = patchWire(chain1.patches[0])
	const truncated = wire.subarray(0, wire.length - 3)
	const rs = applyAppStatePatchHybrid('regular', newLTHashState(), truncated, keysInput)
	eq(rs.status, 'malformed', 'truncated patch wire: malformed status')
	eq(rs.resyncRequired, true, 'truncated patch wire: resync required')
	const garbage = applyAppStatePatchHybrid('regular', newLTHashState(), Buffer.from('not an ASF1 frame'), keysInput)
	eq(garbage.status, 'malformed', 'garbage patch wire: malformed status, no crash')
	eq(garbage.state, null, 'garbage patch wire: no state')
}

// ---------------------------------------------------------------------------
// 14. Large patch (3000 mutations): states and mutation sets identical.
// ---------------------------------------------------------------------------
{
	const many = []
	for (let i = 0; i < 3000; i++) {
		many.push({
			index: ['contact', `${100000 + i}@s.whatsapp.net`],
			syncAction: { contactAction: { fullName: `User ${i}`, firstName: `User` } }
		})
	}

	const { patches } = await buildChain('regular', many)
	const combined = combinePatches('regular', patches)
	const ts = await tsPatch('regular', newLTHashState(), combined)
	const rs = applyAppStatePatchHybrid('regular', newLTHashState(), patchWire(combined), keysInput)
	eq(rs.status, 'applied', 'large patch: applied')
	eq(stateCanon(rs.state), stateCanon(ts.state), 'large patch: state identical to TS')
	eq(rs.mutations.length, 3000, 'large patch: all mutations present')
	eq(mutationsCanon(rs.mutations), mutationsCanon(ts.mutations), 'large patch: mutations identical to TS')
}

// ---------------------------------------------------------------------------
// 15. Routing stats move; no key material in any result surface.
// ---------------------------------------------------------------------------
{
	resetAppStateRoutingStats()
	applyAppStatePatchHybrid('regular', newLTHashState(), patchWire(chain1.patches[0]), keysInput)
	const stats = getAppStateRoutingStats()
	ok(stats.rustPatches >= 1, 'routing stats: rust patch counted')
	const rs = applyAppStatePatchHybrid('regular', newLTHashState(), patchWire(chain1.patches[0]), keysInput)
	const surface = JSON.stringify(rs, (k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v))
	ok(!surface.includes(KEY_DATA.toString('hex')), 'no key material in result surface')
}

console.log(`\nappstate parity: ${checks} checks passed`)
