// Parity harness: Rust app-state patch ENCODING (bridge
// encodeAppStatePatchHybrid) vs the TS encoder (encodeSyncdPatch from
// src/Utils/chat-utils.ts), plus cross-decoding of the produced
// patches through BOTH decoders (TS decodePatches and the Rust
// engine).
//
// Nondeterminism, identified and controlled: encodeSyncdPatch's only
// nondeterministic input is the AES-CBC IV — aesEncrypt
// (src/Utils/crypto.ts) draws randomBytes(16) per call. Everything
// else (key expansion, MACs, LTHash, wire layout) is a pure function
// of (key, state, index, syncAction, apiVersion, operation). The
// harness therefore extracts the IV the TS encoder happened to use
// (the first 16 bytes of the record's encrypted value) and injects
// that same IV into the Rust encoder; with the IV fixed, the two
// SyncdPatch wires must be byte-identical. A separate check proves
// the TS encoder really is IV-random (two runs differ) and that a
// Rust patch encoded under a different IV still decodes identically
// through the TS decoder.
//
// The REMOVE-re-add quirk is covered by the chain case: the TS
// encoder re-adds a REMOVE'd index to its own state map after the
// LTHash mix, so the encoder's chained state — and the next patch's
// snapshotMac — diverges from what any decoder computes. Both
// decoders must agree with each other on such a patch and both must
// flag the mismatch, judged by an independent Node-crypto HMAC
// oracle (the same construction as the decode harness).
//
//   BAILEYS_HYBRID_APPSTATE=1 node native/appstate-encode-parity.test.mjs
import assert from 'node:assert'
import { createHmac } from 'node:crypto'
import { expandAppStateKeys } from 'whatsapp-rust-bridge'
import { proto } from '../WAProto/index.js'
import * as bridge from '../lib/Hybrid/bridge.js'
import { decodePatches, encodeSyncdPatch, LTHashMismatchError, newLTHashState } from '../lib/Utils/chat-utils.js'

const { applyAppStatePatchHybrid, encodeAppStatePatchHybrid, getAppStateRoutingStats, resetAppStateRoutingStats } =
	bridge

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

const SET = proto.SyncdMutation.SyncdOperation.SET
const REMOVE = proto.SyncdMutation.SyncdOperation.REMOVE

const KEY_ID = Buffer.from('r7-key-id-1')
const KEY_DATA = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff))
const keyIdB64 = KEY_ID.toString('base64')
const getKey = async id => (id === keyIdB64 ? { keyData: KEY_DATA } : null)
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

const patchWire = patch => proto.SyncdPatch.encode(proto.SyncdPatch.fromObject(patch)).finish()
const clonePatch = patch => proto.SyncdPatch.decode(patchWire(patch))

/** The IV the TS encoder drew for this patch (aesEncrypt prefixes it). */
const extractIv = patch => Buffer.from(patch.mutations[0].record.value.blob).subarray(0, 16)

const tsEncode = (create, state) => encodeSyncdPatch(create, keyIdB64, cloneState(state), getKey)

const rsEncode = (create, state, iv) =>
	encodeAppStatePatchHybrid({ patch: create, keyId: KEY_ID, keyData: KEY_DATA, state: cloneState(state), iv })

/** Encode one mutation through both encoders; assert wire + state identity. */
const encodeBoth = async (create, state, label) => {
	const ts = await tsEncode(create, state)
	const rs = rsEncode(create, state, extractIv(ts.patch))
	eq(rs.status, 'encoded', `${label}: rust status encoded`)
	ok(Buffer.from(rs.patchWire).equals(Buffer.from(patchWire(ts.patch))), `${label}: patch wire byte-identical to TS`)
	eq(stateCanon(rs.state), stateCanon(ts.state), `${label}: post-encode state identical to TS`)
	return ts
}

const tsApply = async (name, state, patch) => {
	const { state: s, mutationMap } = await decodePatches(
		name,
		[clonePatch(patch)],
		cloneState(state),
		getKey,
		{},
		undefined,
		silentLogger,
		true
	)
	return { state: s, mutations: Object.values(mutationMap) }
}

const u64be = n => {
	const b = Buffer.alloc(8)
	b.writeBigUInt64BE(BigInt(n))
	return b
}

const { snapshotMacKey, patchMacKey } = expandAppStateKeys(KEY_DATA)
const oracleStatus = (name, patch, stateAfter) => {
	const computed = createHmac('sha256', Buffer.from(snapshotMacKey))
		.update(Buffer.concat([Buffer.from(stateAfter.hash), u64be(stateAfter.version), Buffer.from(name, 'utf-8')]))
		.digest()
	return computed.equals(Buffer.from(patch.snapshotMac)) ? 'applied' : 'applied-snapshot-mac-mismatch'
}

/** Combine sequential single-mutation patches into one multi-mutation patch. */
const combinePatches = (name, stampedPatches) => {
	const last = stampedPatches[stampedPatches.length - 1]
	const mutations = stampedPatches.flatMap(p => p.mutations)
	const valueMacs = mutations.map(m => m.record.value.blob.slice(-32))
	const patchMac = createHmac('sha256', Buffer.from(patchMacKey))
		.update(
			Buffer.concat([
				Buffer.from(last.snapshotMac),
				...valueMacs.map(v => Buffer.from(v)),
				u64be(last.version.version),
				Buffer.from(name, 'utf-8')
			])
		)
		.digest()
	return { version: last.version, mutations, snapshotMac: last.snapshotMac, patchMac, keyId: { id: KEY_ID } }
}

const CONTACT = n => ({ contactAction: { fullName: n, firstName: n.split(' ')[0] } })

// ---------------------------------------------------------------------------
// 0. Flag-off contract: encode returns null, TS fallback is the caller's.
// ---------------------------------------------------------------------------
{
	const saved = process.env.BAILEYS_HYBRID_APPSTATE
	delete process.env.BAILEYS_HYBRID_APPSTATE
	const create = { type: 'regular', index: ['contact', '111@s.whatsapp.net'], syncAction: CONTACT('Alice'), apiVersion: 3, operation: SET }
	ok(encodeAppStatePatchHybrid({ patch: create, keyId: KEY_ID, keyData: KEY_DATA, state: newLTHashState() }) === null, 'flag off: encode returns null')
	process.env.BAILEYS_HYBRID_APPSTATE = saved ?? '1'
	ok(typeof encodeAppStatePatchHybrid === 'function', 'bridge exports encodeAppStatePatchHybrid')
}

// ---------------------------------------------------------------------------
// 1. Single SET in each of the five collections.
// ---------------------------------------------------------------------------
for (const name of ['critical_block', 'critical_unblock_low', 'regular', 'regular_high', 'regular_low']) {
	await encodeBoth(
		{ type: name, index: ['contact', '111@s.whatsapp.net'], syncAction: CONTACT('Alice'), apiVersion: 3, operation: SET },
		newLTHashState(),
		`${name}: single SET`
	)
}

// ---------------------------------------------------------------------------
// 2. Operation variety on one collection: SET new, SET overwrite,
//    REMOVE present, REMOVE never-present.
// ---------------------------------------------------------------------------
{
	let state = newLTHashState()
	const seq = [
		{ index: ['contact', '222@s.whatsapp.net'], syncAction: CONTACT('Bob'), operation: SET, label: 'SET new' },
		{ index: ['contact', '222@s.whatsapp.net'], syncAction: CONTACT('Bob Two'), operation: SET, label: 'SET overwrite' },
		{ index: ['mute', '333@g.us'], syncAction: { muteAction: { muted: true } }, operation: SET, label: 'SET mute' },
		{ index: ['contact', '222@s.whatsapp.net'], syncAction: CONTACT('Bob Two'), operation: REMOVE, label: 'REMOVE present' },
		{ index: ['contact', 'ghost@s.whatsapp.net'], syncAction: CONTACT('Ghost'), operation: REMOVE, label: 'REMOVE never-present' }
	]
	for (const step of seq) {
		const ts = await encodeBoth(
			{ type: 'regular', index: step.index, syncAction: step.syncAction, apiVersion: 3, operation: step.operation },
			state,
			`regular: ${step.label}`
		)
		state = ts.state
	}
}

// ---------------------------------------------------------------------------
// 3. Chained patches incl. the REMOVE-re-add quirk: encoder states and
//    wires agree at every step; both decoders then agree with each
//    other on every patch in the chain, judged by the HMAC oracle.
// ---------------------------------------------------------------------------
{
	const seq = [
		{ index: ['contact', '777@s.whatsapp.net'], syncAction: CONTACT('Sev'), operation: SET },
		{ index: ['contact', '777@s.whatsapp.net'], syncAction: CONTACT('Sev'), operation: REMOVE },
		{ index: ['contact', '777@s.whatsapp.net'], syncAction: CONTACT('Sev Two'), operation: SET },
		{ index: ['pin_v1', '444@g.us'], syncAction: { pinAction: { pinned: true } }, operation: SET },
		{ index: ['pin_v1', '444@g.us'], syncAction: { pinAction: { pinned: true } }, operation: REMOVE },
		{ index: ['archive', '555@g.us'], syncAction: { archiveChatAction: { archived: true } }, operation: SET }
	]
	let encState = newLTHashState()
	const stamped = []
	for (const [i, step] of seq.entries()) {
		const ts = await encodeBoth(
			{ type: 'regular', index: step.index, syncAction: step.syncAction, apiVersion: 3, operation: step.operation },
			encState,
			`chain step ${i}`
		)
		encState = ts.state
		stamped.push({ ...ts.patch, version: { version: ts.state.version } })
	}

	// decode the chain through both decoders from the empty state
	let tsState = newLTHashState()
	let rsState = newLTHashState()
	for (const [i, patch] of stamped.entries()) {
		const rs = applyAppStatePatchHybrid('regular', rsState, patchWire(patch), keysInput)
		if (rs.status === 'applied-snapshot-mac-mismatch') {
			// The TS decoder throws LTHashMismatchError at this
			// patch (the encoder/decoder REMOVE divergence the oracle models)
			// and the flow aborts — later patches have no TS counterpart.
			let tsErr
			try {
				await tsApply('regular', tsState, patch)
			} catch (err) {
				tsErr = err
			}

			ok(tsErr instanceof LTHashMismatchError, `chain decode ${i}: TS throws LTHashMismatchError (M7)`)
			eq(rs.status, oracleStatus('regular', patch, rs.state), `chain decode ${i}: rust status matches the TS post-check oracle`)
			rsState = rs.state
			break
		}

		const ts = await tsApply('regular', tsState, patch)
		eq(rs.status, oracleStatus('regular', patch, ts.state), `chain decode ${i}: rust status matches the TS post-check oracle`)
		eq(stateCanon(rs.state), stateCanon(ts.state), `chain decode ${i}: decoder states identical`)
		tsState = ts.state
		rsState = rs.state
	}

	// combined multi-mutation patch assembled from the chain's singles
	const combined = combinePatches('regular', stamped)
	const rsCombined = applyAppStatePatchHybrid('regular', newLTHashState(), patchWire(combined), keysInput)
	if (rsCombined.status === 'applied-snapshot-mac-mismatch') {
		// Same treatment: the combined patch's snapshotMac was computed
		// over the encoder's (diverged) chain state, so the TS decoder throws.
		let tsErr
		try {
			await tsApply('regular', newLTHashState(), combined)
		} catch (err) {
			tsErr = err
		}

		ok(tsErr instanceof LTHashMismatchError, 'combined chain patch: TS throws LTHashMismatchError (M7)')
		eq(rsCombined.status, oracleStatus('regular', combined, rsCombined.state), 'combined chain patch: rust status matches oracle')
	} else {
		const ts = await tsApply('regular', newLTHashState(), combined)
		eq(rsCombined.status, oracleStatus('regular', combined, ts.state), 'combined chain patch: rust status matches oracle')
		eq(stateCanon(rsCombined.state), stateCanon(ts.state), 'combined chain patch: decoder states identical')
	}
}

// ---------------------------------------------------------------------------
// 4. Cross-decode of a Rust-encoded patch (fresh IV, the production
//    shape): TS decodePatches applies it cleanly and lands on the
//    encoder's state; the Rust decoder agrees.
// ---------------------------------------------------------------------------
{
	const create = { type: 'regular', index: ['contact', '888@s.whatsapp.net'], syncAction: CONTACT('Oct'), apiVersion: 3, operation: SET }
	const rs = rsEncode(create, newLTHashState(), Buffer.alloc(16, 7))
	eq(rs.status, 'encoded', 'cross-decode: rust encode ok')
	const stamped = { ...rs.patch, version: { version: rs.state.version } }
	const ts = await tsApply('regular', newLTHashState(), stamped)
	eq(stateCanon(ts.state), stateCanon(rs.state), 'cross-decode: TS decoder lands on the rust encoder state')
	const rsDec = applyAppStatePatchHybrid('regular', newLTHashState(), patchWire(stamped), keysInput)
	eq(rsDec.status, 'applied', 'cross-decode: rust decoder applies the rust patch')
	eq(stateCanon(rsDec.state), stateCanon(rs.state), 'cross-decode: rust decoder lands on the rust encoder state')
}

// ---------------------------------------------------------------------------
// 5. Nondeterminism source: the TS encoder's IV is random per call —
//    two TS wires for identical inputs differ, yet decode identically;
//    two Rust encodes under one IV are byte-identical.
// ---------------------------------------------------------------------------
{
	const create = { type: 'regular', index: ['contact', '999@s.whatsapp.net'], syncAction: CONTACT('Nia'), apiVersion: 3, operation: SET }
	const a = await tsEncode(create, newLTHashState())
	const b = await tsEncode(create, newLTHashState())
	ok(!Buffer.from(patchWire(a.patch)).equals(Buffer.from(patchWire(b.patch))), 'nondeterminism: two TS encodes of one input differ (random IV)')
	ok(!extractIv(a.patch).equals(extractIv(b.patch)), 'nondeterminism: the differing component is the IV prefix')
	const iv = Buffer.alloc(16, 42)
	const r1 = rsEncode(create, newLTHashState(), iv)
	const r2 = rsEncode(create, newLTHashState(), iv)
	ok(Buffer.from(r1.patchWire).equals(Buffer.from(r2.patchWire)), 'determinism: rust encode is a pure function of (inputs, IV)')
}

// ---------------------------------------------------------------------------
// 6. Missing key: TS throws isMissingKey; the bridge reports it.
// ---------------------------------------------------------------------------
{
	const create = { type: 'regular', index: ['contact', '111@s.whatsapp.net'], syncAction: CONTACT('Alice'), apiVersion: 3, operation: SET }
	let tsThrewMissing = false
	try {
		await encodeSyncdPatch(create, keyIdB64, newLTHashState(), async () => null)
	} catch (err) {
		tsThrewMissing = err?.data?.isMissingKey === true
	}

	ok(tsThrewMissing, 'missing key: TS reference throws isMissingKey')
	const rs = encodeAppStatePatchHybrid({ patch: create, keyId: KEY_ID, keyData: null, state: newLTHashState() })
	eq(rs.status, 'missing-key', 'missing key: bridge status')
	eq(rs.patchWire, null, 'missing key: no patch')
	eq(rs.state, null, 'missing key: no state')
}

// ---------------------------------------------------------------------------
// 7. Routing stats move; no key material in any result surface.
// ---------------------------------------------------------------------------
{
	resetAppStateRoutingStats()
	rsEncode(
		{ type: 'regular', index: ['contact', '111@s.whatsapp.net'], syncAction: CONTACT('Alice'), apiVersion: 3, operation: SET },
		newLTHashState(),
		Buffer.alloc(16, 1)
	)
	const stats = getAppStateRoutingStats()
	ok(stats.rustEncodes >= 1, 'routing stats: rust encode counted')
	const rs = rsEncode(
		{ type: 'regular', index: ['contact', '111@s.whatsapp.net'], syncAction: CONTACT('Alice'), apiVersion: 3, operation: SET },
		newLTHashState(),
		Buffer.alloc(16, 1)
	)
	const surface = JSON.stringify(rs, (k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v))
	ok(!surface.includes(KEY_DATA.toString('hex')), 'no key material in encode result surface')
}

console.log(`\nappstate encode parity: ${checks} checks passed`)
