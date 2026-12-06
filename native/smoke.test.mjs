// Smoke test for the Task 1 native bridge skeleton.
// Run AFTER `npm run build` and the native build (see native/build.sh):
//   node native/smoke.test.mjs
// Exits non-zero on the first failed assertion.
import assert from 'node:assert'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

// 1. Native module loads directly and exposes the lifecycle surface.
const native = require('./index.node')
for (const fn of ['createCore', 'destroyCore', 'coreCount', 'ping', 'testPanic']) {
	assert.equal(typeof native[fn], 'function', `native export ${fn} must be a function`)
}

// 2. create -> ping (flat Buffer round-trip) -> destroy.
const id = native.createCore()
assert.equal(native.coreCount(), 1, 'one live core after create')
const payload = Buffer.from([0, 1, 2, 3, 250, 251, 252])
const echoed = native.ping(id, payload)
assert.deepEqual(Buffer.from(echoed), payload, 'ping must round-trip the buffer unchanged')
assert.equal(native.destroyCore(id), true, 'destroy of a live core returns true')
assert.equal(native.coreCount(), 0, 'no live cores after destroy')
assert.equal(native.destroyCore(id), false, 'destroy of an unknown core returns false')

// 3. Ping on an unknown core is a structured error, not a crash.
assert.throws(() => native.ping(id, payload), /CORE_NOT_FOUND/, 'unknown core must raise CORE_NOT_FOUND')

// 4. A Rust panic is caught and returned as a structured error; the
//    Node process survives and the registry still works afterwards.
const id2 = native.createCore()
assert.throws(() => native.testPanic(id2), /PANIC/, 'test panic must surface as a PANIC error')
const echoed2 = native.ping(id2, payload)
assert.deepEqual(Buffer.from(echoed2), payload, 'core must stay usable after a caught panic')
assert.equal(native.destroyCore(id2), true)

// 5. TS bridge: flags + fallback surface.
const bridge = require('../lib/Hybrid/bridge.js')
assert.equal(typeof bridge.isHybridEnabled, 'function')
assert.equal(typeof bridge.createHybridCore, 'function')
// MODULE flag unset -> disabled even though native exists.
delete process.env.BAILEYS_HYBRID_CODEC
assert.equal(bridge.isHybridEnabled('codec'), false, 'flag off by default')

console.log('smoke: all assertions passed')
