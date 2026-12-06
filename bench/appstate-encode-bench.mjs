// R-7 tidy-up bench: app-state patch ENCODING, TS encodeSyncdPatch
// vs the Rust bridge op (encodeAppStatePatchHybrid). One encode is
// one mutation; the workload is a chain of N sequential encodes with
// the state threaded through (the production shape — outgoing
// patches chain onto the encoder state), reported as total ms and
// encodes/s, median of 3 runs, each run on a fresh state. The Rust
// side is fed a fixed IV per run so the measured path excludes the
// bridge's randomBytes draw (16 bytes; noted, immaterial next to a
// whole encode) — the TS side draws its own IV internally, as
// production does. Run with:
//   BAILEYS_HYBRID_APPSTATE=1 node bench/appstate-encode-bench.mjs
import { proto } from '../WAProto/index.js'
import { encodeAppStatePatchHybrid } from '../lib/Hybrid/bridge.js'
import { encodeSyncdPatch, newLTHashState } from '../lib/Utils/chat-utils.js'

const SET = proto.SyncdMutation.SyncdOperation.SET
const KEY_ID = Buffer.from('r7-key-id-1')
const KEY_DATA = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff))
const keyIdB64 = KEY_ID.toString('base64')
const getKey = async id => (id === keyIdB64 ? { keyData: KEY_DATA } : null)
const IV = Buffer.alloc(16, 9)

const create = i => ({
	type: 'regular',
	index: ['contact', `${100000 + i}@s.whatsapp.net`],
	syncAction: { contactAction: { fullName: `User ${i}`, firstName: 'User' } },
	apiVersion: 3,
	operation: SET
})

const median = xs => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]

const benchTs = async n => {
	const runs = []
	for (let r = 0; r < 3; r++) {
		let state = newLTHashState()
		const t0 = performance.now()
		for (let i = 0; i < n; i++) {
			;({ state } = await encodeSyncdPatch(create(i), keyIdB64, state, getKey))
		}

		runs.push(performance.now() - t0)
	}

	return median(runs)
}

const benchRs = n => {
	const runs = []
	for (let r = 0; r < 3; r++) {
		let state = newLTHashState()
		const t0 = performance.now()
		for (let i = 0; i < n; i++) {
			const out = encodeAppStatePatchHybrid({ patch: create(i), keyId: KEY_ID, keyData: KEY_DATA, state, iv: IV })
			state = out.state
		}

		runs.push(performance.now() - t0)
	}

	return median(runs)
}

console.log('workload: chained single-mutation patch encodes (state threaded), median of 3')
for (const n of [10, 500, 3000]) {
	const ts = await benchTs(n)
	const rs = benchRs(n)
	console.log(
		`${String(n).padStart(5)} mutations: TS ${ts.toFixed(1)} ms (${Math.round(n / (ts / 1000))} enc/s) | ` +
			`Rust ${rs.toFixed(1)} ms (${Math.round(n / (rs / 1000))} enc/s) | ${(ts / rs).toFixed(2)}x`
	)
}
