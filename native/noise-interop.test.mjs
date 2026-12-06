// Interop + certificate-verification harness for R-2 (Noise in Rust).
// Run AFTER `npm run build` and the native build (native/build.sh):
//   node native/noise-interop.test.mjs
//
// Proves, against the TS handler in lib/Utils/noise-handler.js:
//  - the Rust certificate-chain verification reproduces 7.0.2 semantics
//    and error messages exactly (full chain vs the configured root,
//    including the noiseCertificateRoot mock-server scenario),
//  - a Rust client and a TS client produce byte-identical handshake
//    output (keyEnc, payloadEnc, frames) from the same ServerHello,
//  - transport interop both ways: TS-encrypt -> Rust-decrypt and
//    Rust-encrypt -> TS-decrypt, with frames split at every byte,
//  - garbage input surfaces a structured error, never a process crash.
import assert from 'node:assert'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const native = require('./index.node')
const { makeNoiseHandler, verifyNoiseCertificateChain } = require('../lib/Utils/noise-handler.js')
const { Curve, aesEncryptGCM, aesDecryptGCM, hkdf, sha256 } = require('../lib/Utils/crypto.js')
const { NOISE_WA_HEADER, WA_CERT_DETAILS } = require('../lib/Defaults/index.js')
const { encodeBinaryNode } = require('../lib/WABinary/index.js')
const proto = require('../WAProto/index.js').proto
const bridge = require('../lib/Hybrid/bridge.js')

for (const fn of [
	'noiseInit',
	'noiseAuthenticate',
	'noiseMixIntoKey',
	'noiseProcessHandshakeInto',
	'noiseEncryptInto',
	'noiseDecryptInto',
	'noiseFinishInit',
	'noiseEncodeFrameInto',
	'noiseFeedBytesInto',
	'noisePendingSize',
	'noiseVerifyCertChain'
]) {
	assert.equal(typeof native[fn], 'function', `native must export ${fn}`)
}
// The Vec-returning exports were removed in the into-buffer retrofit:
// returning a Vec through napi costs ~3 us/KB (R-3 measurement). The
// stateful noise ops cannot be re-run for sizing (counters advance),
// so a too-small buffer leaves the result stashed in the core and
// noisePendingSize reports its exact length for the one retry.
for (const fn of ['noiseProcessHandshake', 'noiseEncrypt', 'noiseDecrypt', 'noiseEncodeFrame', 'noiseFeedBytes']) {
	assert.equal(native[fn], undefined, `${fn} must be removed (into-pattern only)`)
}
assert.equal(typeof bridge.makeNoiseHandlerHybrid, 'function', 'bridge must export makeNoiseHandlerHybrid')
assert.equal(typeof bridge.verifyNoiseCertificateChainHybrid, 'function', 'bridge must export verifyNoiseCertificateChainHybrid')

const stubLogger = () => {
	const l = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => l }
	return l
}

// ---------------------------------------------------------------------------
// Certificate chain fixtures (same construction as the 7.0.2 jest tests in
// src/__tests__/Utils/noise-certificate.test.ts).
// ---------------------------------------------------------------------------
const encodeDetails = ({ serial, issuerSerial, key }) =>
	proto.CertChain.NoiseCertificate.Details.encode({
		...(serial !== null && serial !== undefined ? { serial } : {}),
		...(issuerSerial !== null && issuerSerial !== undefined ? { issuerSerial } : {}),
		...(key !== null && key !== undefined ? { key } : {}),
		notBefore: 0,
		notAfter: 253402300799
	}).finish()

const makeChainFactory = () => {
	const root = Curve.generateKeyPair()
	const intermediate = Curve.generateKeyPair()
	const serverStatic = Curve.generateKeyPair()
	const build = (opts = {}) => {
		const intermediateDetails = encodeDetails({
			serial: 1,
			issuerSerial: 0,
			key: intermediate.public,
			...opts.intermediateDetails
		})
		const leafDetails = encodeDetails({ serial: 2, issuerSerial: 1, key: serverStatic.public, ...opts.leafDetails })
		return Buffer.from(
			proto.CertChain.encode({
				intermediate: {
					details: intermediateDetails,
					signature: Buffer.from(Curve.sign((opts.intermediateSigner ?? root).private, intermediateDetails))
				},
				...(opts.omitLeaf
					? {}
					: {
							leaf: {
								details: leafDetails,
								signature: Buffer.from(Curve.sign((opts.leafSigner ?? intermediate).private, leafDetails))
							}
						})
			}).finish()
		)
	}
	return { root, intermediate, serverStatic, build, rootConfig: { publicKey: root.public, serial: 0 } }
}

// ---------------------------------------------------------------------------
// Certificate verification: Rust must match TS decisions AND messages.
// ---------------------------------------------------------------------------
{
	const { root, serverStatic, build, rootConfig } = makeChainFactory()
	const chain = build()
	const rustVerify = (c, s, r) => bridge.verifyNoiseCertificateChainHybrid(c, s, r)
	const tsVerify = (c, s, r) => verifyNoiseCertificateChain(c, s, r)

	// valid chain under its own root (mock-server scenario)
	assert.equal(rustVerify(chain, serverStatic.public, rootConfig), true)
	assert.doesNotThrow(() => tsVerify(chain, serverStatic.public, rootConfig))

	const cases = [
		// [build opts, staticKey, root, expected message]
		[{}, serverStatic.public, undefined, 'noise intermediate certificate signature invalid'], // default WA root
		[{ intermediateSigner: Curve.generateKeyPair() }, serverStatic.public, rootConfig, 'noise intermediate certificate signature invalid'],
		[{ leafSigner: Curve.generateKeyPair() }, serverStatic.public, rootConfig, 'noise certificate signature invalid'],
		[{ intermediateDetails: { issuerSerial: 7 } }, serverStatic.public, rootConfig, 'noise intermediate certificate was not issued by the root'],
		[{ leafDetails: { issuerSerial: 9 } }, serverStatic.public, rootConfig, 'noise leaf certificate was not issued by the intermediate'],
		[{ leafDetails: { serial: null } }, serverStatic.public, rootConfig, 'noise leaf certificate is missing its serial'],
		[{ leafDetails: { issuerSerial: null } }, serverStatic.public, rootConfig, 'noise leaf certificate is missing its issuer serial'],
		[{ intermediateDetails: { key: null } }, serverStatic.public, rootConfig, 'noise intermediate certificate is missing its key'],
		[{ omitLeaf: true }, serverStatic.public, rootConfig, 'invalid noise leaf certificate']
	]
	for (const [opts, staticKey, rootCfg, message] of cases) {
		const c = build(opts)
		assert.throws(() => rustVerify(c, staticKey, rootCfg), new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `rust: ${message}`)
		assert.throws(() => tsVerify(c, staticKey, rootCfg), new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `ts: ${message}`)
	}
	// valid chain replayed next to a different static key
	const attacker = Curve.generateKeyPair()
	assert.throws(
		() => rustVerify(chain, attacker.public, rootConfig),
		/does not match the server static key/
	)
	// garbage bytes
	assert.throws(() => rustVerify(Buffer.from([0xff, 0xff, 0xff]), serverStatic.public, rootConfig), /invalid noise certificate chain/)
	// the default root really is WhatsApp's: the factory chain must fail
	// against it even though its intermediate names serial 0.
	assert.equal(WA_CERT_DETAILS.SERIAL, 0)
	console.log('noise-interop: certificate verification parity ok')
}

// ---------------------------------------------------------------------------
// Mock Noise XX responder, built from the same primitives the TS client
// uses, mirroring the transcript steps of makeNoiseHandler.
// ---------------------------------------------------------------------------
const NOISE_MODE = Buffer.from('Noise_XX_25519_AESGCM_SHA256\0\0\0\0', 'utf8')
const iv = counter => {
	const b = Buffer.alloc(12)
	b.writeUInt32BE(counter >>> 0, 8)
	return b
}

class MockServer {
	constructor(ephPair, staticPair) {
		this.eph = ephPair
		this.static = staticPair
		const data = NOISE_MODE
		this.hash = data.byteLength === 32 ? Buffer.from(data) : sha256(data)
		this.salt = this.hash
		this.encKey = this.hash
		this.decKey = this.hash
		this.counter = 0
		this.auth(NOISE_WA_HEADER)
	}
	auth(d) {
		if (!this.transport) this.hash = sha256(Buffer.concat([this.hash, d]))
	}
	localHKDF(d) {
		const key = hkdf(Buffer.from(d), 64, { salt: this.salt, info: '' })
		return [key.subarray(0, 32), key.subarray(32)]
	}
	mix(d) {
		const [w, r] = this.localHKDF(d)
		this.salt = w
		this.encKey = r
		this.decKey = r
		this.counter = 0
	}
	encrypt(p) {
		if (this.transport) return this.transportEncrypt(p)
		const out = aesEncryptGCM(p, this.encKey, iv(this.counter++), this.hash)
		this.auth(out)
		return out
	}
	decrypt(c) {
		if (this.transport) return this.transportDecrypt(c)
		const out = aesDecryptGCM(c, this.decKey, iv(this.counter++), this.hash)
		this.auth(c)
		return out
	}
	buildServerHello(clientEphPub, certChain) {
		this.auth(clientEphPub)
		this.auth(this.eph.public)
		this.mix(Curve.sharedKey(this.eph.private, clientEphPub))
		const encStatic = this.encrypt(this.static.public)
		this.mix(Curve.sharedKey(this.static.private, clientEphPub))
		const encPayload = this.encrypt(certChain)
		return { ephemeral: this.eph.public, static: Buffer.from(encStatic), payload: Buffer.from(encPayload) }
	}
	receiveClientFinish(keyEnc, payloadEnc) {
		const clientStaticPub = this.decrypt(keyEnc)
		this.mix(Curve.sharedKey(this.eph.private, clientStaticPub))
		const payload = this.decrypt(payloadEnc)
		return { clientStaticPub: Buffer.from(clientStaticPub), payload: Buffer.from(payload) }
	}
	finishInit() {
		const [w, r] = this.localHKDF(new Uint8Array(0))
		// client transport is (enc=write, dec=read); the server mirrors it
		this.transport = { encKey: r, decKey: w, read: 0, write: 0 }
	}
	transportEncrypt(p) {
		const t = this.transport
		return aesEncryptGCM(p, t.encKey, iv(t.write++), Buffer.alloc(0))
	}
	transportDecrypt(c) {
		const t = this.transport
		return aesDecryptGCM(c, t.decKey, iv(t.read++), Buffer.alloc(0))
	}
	frame(data) {
		const enc = this.transportEncrypt(data)
		const out = Buffer.alloc(3 + enc.length)
		out[0] = (enc.length >> 16) & 0xff
		out[1] = (enc.length >> 8) & 0xff
		out[2] = enc.length & 0xff
		Buffer.from(enc).copy(out, 3)
		return out
	}
}

// ---------------------------------------------------------------------------
// Full handshake: TS client and Rust client over the SAME ServerHello must
// produce byte-identical output; the mock server must accept both.
// ---------------------------------------------------------------------------
const runHandshake = async routingInfo => {
	const clientEph = Curve.generateKeyPair()
	const clientNoise = Curve.generateKeyPair()
	const serverEph = Curve.generateKeyPair()
	const { root, serverStatic, build, rootConfig } = makeChainFactory()
	const chain = build()
	const server = new MockServer(serverEph, serverStatic)
	const serverHello = server.buildServerHello(clientEph.public, chain)
	const clientPayload = Buffer.from('client-payload-fixture-0123456789abcdef')

	// A second, identical mock server for the Rust client: transport
	// peers must be MIRRORED states (server write == client read), so
	// two identical clients can never decrypt each other directly —
	// each client is therefore paired with its own deterministic
	// server, and equivalence is proven transitively through them.
	const serverB = new MockServer(serverEph, serverStatic)
	const serverHelloB = serverB.buildServerHello(clientEph.public, chain)
	assert.deepEqual(serverHelloB.static, serverHello.static, 'mock servers must be deterministic')
	assert.deepEqual(serverHelloB.payload, serverHello.payload)

	const tsClient = makeNoiseHandler({
		keyPair: clientEph,
		NOISE_HEADER: NOISE_WA_HEADER,
		logger: stubLogger(),
		routingInfo,
		certificateRoot: rootConfig
	})
	const tsKeyEnc = Buffer.from(tsClient.processHandshake({ serverHello }, clientNoise))
	const tsPayloadEnc = Buffer.from(tsClient.encrypt(clientPayload))
	await tsClient.finishInit()
	const finTs = server.receiveClientFinish(tsKeyEnc, tsPayloadEnc)
	assert.deepEqual(finTs.payload, clientPayload)
	server.finishInit()

	process.env.BAILEYS_HYBRID_NOISE = '1'
	const rustClient = bridge.makeNoiseHandlerHybrid({
		keyPair: clientEph,
		NOISE_HEADER: NOISE_WA_HEADER,
		logger: stubLogger(),
		routingInfo,
		certificateRoot: rootConfig
	})
	assert.equal(rustClient.isNative, true, 'flag on + native present must select the Rust handler')
	const rustKeyEnc = Buffer.from(rustClient.processHandshake({ serverHello: serverHelloB }, clientNoise))
	const rustPayloadEnc = Buffer.from(rustClient.encrypt(clientPayload))
	rustClient.finishInit()

	assert.deepEqual(rustKeyEnc, tsKeyEnc, 'keyEnc must be byte-identical')
	assert.deepEqual(rustPayloadEnc, tsPayloadEnc, 'payloadEnc must be byte-identical')

	// the mirrored server accepts the Rust client's finish
	const fin = serverB.receiveClientFinish(rustKeyEnc, rustPayloadEnc)
	assert.deepEqual(fin.clientStaticPub, Buffer.from(clientNoise.public))
	assert.deepEqual(fin.payload, clientPayload)
	serverB.finishInit()

	// transport frames: byte-identical encodeFrame, intro header only once
	const stanza = encodeBinaryNode({ tag: 'ack', attrs: { id: '3EB01', class: 'message', to: '123@s.whatsapp.net' } })
	const f1ts = tsClient.encodeFrame(stanza)
	const f1rust = rustClient.encodeFrame(stanza)
	assert.deepEqual(Buffer.from(f1rust), Buffer.from(f1ts), 'first transport frame must be byte-identical')
	const f2ts = tsClient.encodeFrame(stanza)
	const f2rust = rustClient.encodeFrame(stanza)
	assert.deepEqual(Buffer.from(f2rust), Buffer.from(f2ts), 'second transport frame must be byte-identical')

	// Frame-body extraction: the first frame carries the intro header,
	// which only ever travels client -> server (no decoder ever sees
	// it inbound); its bytes are already proven identical above.
	const introLen = routingInfo ? 7 + routingInfo.length + NOISE_WA_HEADER.length : NOISE_WA_HEADER.length
	const frameBody = (f, first) => Buffer.from(f).subarray((first ? introLen : 0) + 3)

	// TS-encrypt -> server-decrypt, and Rust-encrypt -> server-decrypt
	assert.deepEqual(Buffer.from(server.transportDecrypt(frameBody(f1ts, true))), Buffer.from(stanza))
	assert.deepEqual(Buffer.from(server.transportDecrypt(frameBody(f2ts, false))), Buffer.from(stanza))
	assert.deepEqual(Buffer.from(serverB.transportDecrypt(frameBody(f1rust, true))), Buffer.from(stanza))
	assert.deepEqual(Buffer.from(serverB.transportDecrypt(frameBody(f2rust, false))), Buffer.from(stanza))

	// server-encrypt -> TS-decrypt (via decodeFrame, which also decodes
	// the BinaryNode), and server-encrypt -> Rust-decrypt (raw bytes)
	const gotNodes = []
	await tsClient.decodeFrame(server.frame(stanza), n => gotNodes.push(n))
	assert.equal(gotNodes.length, 1)
	assert.equal(gotNodes[0].tag, 'ack')
	const fed = rustClient.feedBytes(serverB.frame(stanza))
	assert.equal(fed.length, 1)
	assert.deepEqual(Buffer.from(fed[0]), Buffer.from(stanza))

	rustClient.destroy()
	return { stanza }
}

await runHandshake(undefined)
await runHandshake(Buffer.from([1, 2, 3, 4, 5]))
console.log('noise-interop: handshake + transport interop ok (with and without routing info)')

// ---------------------------------------------------------------------------
// Chunk-splitting against a dedicated Rust client in transport state:
// one server frame fed at every split position (fresh pair per position
// is unnecessary because a failed/incomplete feed consumes nothing).
// ---------------------------------------------------------------------------
{
	const clientEph = Curve.generateKeyPair()
	const clientNoise = Curve.generateKeyPair()
	const serverEph = Curve.generateKeyPair()
	const { serverStatic, build, rootConfig } = makeChainFactory()
	const chain = build()

	const makePair = () => {
		const server = new MockServer(serverEph, serverStatic)
		const hello = server.buildServerHello(clientEph.public, chain)
		const client = bridge.makeNoiseHandlerHybrid({
			keyPair: clientEph,
			NOISE_HEADER: NOISE_WA_HEADER,
			logger: stubLogger(),
			certificateRoot: rootConfig
		})
		const keyEnc = client.processHandshake({ serverHello: hello }, clientNoise)
		const payloadEnc = client.encrypt(Buffer.from('x'))
		server.receiveClientFinish(keyEnc, payloadEnc)
		client.finishInit()
		server.finishInit()
		return { server, client }
	}

	const stanza = encodeBinaryNode({ tag: 'ack', attrs: { id: 'SPLIT1', class: 'message', to: '9@s.whatsapp.net' } })
	// split at every byte: fresh pair per position keeps counters aligned
	for (let split = 0; split <= 60; split++) {
		const { server, client } = makePair()
		const frame = server.frame(stanza)
		if (split > frame.length) break
		const out1 = client.feedBytes(frame.subarray(0, split))
		if (split >= frame.length) {
			// boundary: the first feed already carried the whole frame
			assert.equal(out1.length, 1, `split ${split}: whole frame in first feed`)
			assert.deepEqual(Buffer.from(out1[0]), Buffer.from(stanza))
			client.destroy()
			continue
		}
		assert.equal(out1.length, 0, `split ${split}: no frame before completion`)
		const out2 = client.feedBytes(frame.subarray(split))
		assert.equal(out2.length, 1, `split ${split}: exactly one frame after completion`)
		assert.deepEqual(Buffer.from(out2[0]), Buffer.from(stanza))
		client.destroy()
	}
	// two frames in one chunk, and a frame + partial next frame
	{
		const { server, client } = makePair()
		const a = server.frame(stanza)
		const b = server.frame(stanza)
		const out = client.feedBytes(Buffer.concat([a, b.subarray(0, 5)]))
		assert.equal(out.length, 1)
		const out2 = client.feedBytes(b.subarray(5))
		assert.equal(out2.length, 1)
		client.destroy()
	}
	// garbage ciphertext: structured error, process alive, core destroyable
	{
		const { client } = makePair()
		const bad = Buffer.alloc(3 + 20)
		bad[2] = 20
		assert.throws(() => client.feedBytes(bad), /.+/)
		client.destroy()
	}
	console.log('noise-interop: chunk splitting + garbage handling ok')
}

// ---------------------------------------------------------------------------
// Handshake against a foreign root without noiseCertificateRoot must fail
// in Rust exactly as in TS.
// ---------------------------------------------------------------------------
{
	const clientEph = Curve.generateKeyPair()
	const clientNoise = Curve.generateKeyPair()
	const serverEph = Curve.generateKeyPair()
	const { serverStatic, build } = makeChainFactory()
	const server = new MockServer(serverEph, serverStatic)
	const hello = server.buildServerHello(clientEph.public, build())
	const rustClient = bridge.makeNoiseHandlerHybrid({
		keyPair: clientEph,
		NOISE_HEADER: NOISE_WA_HEADER,
		logger: stubLogger()
		// no certificateRoot: only WhatsApp's real root is trusted
	})
	assert.throws(() => rustClient.processHandshake({ serverHello: hello }, clientNoise), /noise intermediate certificate signature invalid/)
	rustClient.destroy()
	console.log('noise-interop: foreign root rejected without noiseCertificateRoot')
}

// ---------------------------------------------------------------------------
// Fallback: flag off -> the hybrid factory returns the TS handler and it
// still completes the same handshake shape.
// ---------------------------------------------------------------------------
{
	delete process.env.BAILEYS_HYBRID_NOISE
	const clientEph = Curve.generateKeyPair()
	const clientNoise = Curve.generateKeyPair()
	const { build, rootConfig, serverStatic } = makeChainFactory()
	// the server's static key must match the chain's leaf key
	const server2 = new MockServer(Curve.generateKeyPair(), serverStatic)
	const hello = server2.buildServerHello(clientEph.public, build())
	const client = bridge.makeNoiseHandlerHybrid({
		keyPair: clientEph,
		NOISE_HEADER: NOISE_WA_HEADER,
		logger: stubLogger(),
		certificateRoot: rootConfig
	})
	assert.equal(client.isNative, false, 'flag off must select the TS fallback')
	const keyEnc = client.processHandshake({ serverHello: hello }, clientNoise)
	const payloadEnc = client.encrypt(Buffer.from('fallback-payload'))
	const fin = server2.receiveClientFinish(keyEnc, payloadEnc)
	assert.deepEqual(fin.payload, Buffer.from('fallback-payload'))
	console.log('noise-interop: TS fallback ok')
}

console.log('noise-interop: ALL ASSERTIONS PASSED')
