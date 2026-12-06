// R-2 bench: TS noise handler vs Rust (bridge) noise handler.
// Same methodology as bench/codec-bench.mjs: median of 3 rounds.
// Run AFTER `npm run build` and the native build:
//   node bench/noise-bench.mjs
// Workloads:
// - handshake: client-side processHandshake on a pre-generated
//   ServerHello (fresh handler per iteration; server cost excluded).
// - transport encrypt: encodeFrame in transport state.
// - transport decrypt: handler.decrypt / noiseDecrypt over
//   pre-generated server ciphertexts (primitive level; the TS
//   decodeFrame additionally decodes a BinaryNode, so it is not used
//   here — that asymmetry would penalise TS for codec work, not noise
//   work).
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { makeNoiseHandler } = require('../lib/Utils/noise-handler.js')
const { Curve, aesEncryptGCM, aesDecryptGCM, hkdf, sha256 } = require('../lib/Utils/crypto.js')
const { NOISE_WA_HEADER } = require('../lib/Defaults/index.js')
const proto = require('../WAProto/index.js').proto
const bridge = require('../lib/Hybrid/bridge.js')
const native = require('../native/index.node')

const stubLogger = () => {
	const l = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => l }
	return l
}
const NOISE_MODE = Buffer.from('Noise_XX_25519_AESGCM_SHA256\0\0\0\0', 'utf8')
const iv = c => {
	const b = Buffer.alloc(12)
	b.writeUInt32BE(c >>> 0, 8)
	return b
}
const encodeDetails = ({ serial, issuerSerial, key }) =>
	proto.CertChain.NoiseCertificate.Details.encode({ serial, issuerSerial, key, notBefore: 0, notAfter: 253402300799 }).finish()
const root = Curve.generateKeyPair()
const inter = Curve.generateKeyPair()
const serverStatic = Curve.generateKeyPair()
const iDet = encodeDetails({ serial: 1, issuerSerial: 0, key: inter.public })
const lDet = encodeDetails({ serial: 2, issuerSerial: 1, key: serverStatic.public })
const chain = Buffer.from(
	proto.CertChain.encode({
		intermediate: { details: iDet, signature: Buffer.from(Curve.sign(root.private, iDet)) },
		leaf: { details: lDet, signature: Buffer.from(Curve.sign(inter.private, lDet)) }
	}).finish()
)
const rootConfig = { publicKey: root.public, serial: 0 }
const clientEph = Curve.generateKeyPair()
const clientNoise = Curve.generateKeyPair()
const serverEph = Curve.generateKeyPair()

// one deterministic mock server, used for hello generation and for
// producing server->client transport ciphertexts
const makeServerState = () => {
	let hash = NOISE_MODE
	let salt = hash
	let enc = hash
	let dec = hash
	let counter = 0
	const auth = d => {
		hash = sha256(Buffer.concat([hash, d]))
	}
	const mix = d => {
		const k = hkdf(Buffer.from(d), 64, { salt, info: '' })
		salt = k.subarray(0, 32)
		enc = k.subarray(32)
		dec = k.subarray(32)
		counter = 0
	}
	const encrypt = p => {
		const out = aesEncryptGCM(p, enc, iv(counter++), hash)
		auth(out)
		return out
	}
	const decrypt = c => {
		const out = aesDecryptGCM(c, dec, iv(counter++), hash)
		auth(c)
		return out
	}
	auth(NOISE_WA_HEADER)
	auth(clientEph.public)
	auth(serverEph.public)
	mix(Curve.sharedKey(serverEph.private, clientEph.public))
	const encStatic = encrypt(serverStatic.public)
	mix(Curve.sharedKey(serverStatic.private, clientEph.public))
	const encPayload = encrypt(chain)
	const hello = { ephemeral: serverEph.public, static: Buffer.from(encStatic), payload: Buffer.from(encPayload) }
	return {
		hello,
		finish(keyEnc, payloadEnc) {
			const clientPub = decrypt(keyEnc)
			mix(Curve.sharedKey(serverEph.private, clientPub))
			decrypt(payloadEnc)
			const k = hkdf(Buffer.from(new Uint8Array(0)), 64, { salt, info: '' })
			// server transport: enc = client's read half, dec = write half
			return { encKey: k.subarray(32), write: 0 }
		}
	}
}

const median = xs => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const bench = (label, iterations, fn, setup) => {
	const rates = []
	for (let round = 0; round < 3; round++) {
		const ctx = setup ? setup() : undefined
		const t0 = process.hrtime.bigint()
		fn(iterations, ctx)
		const ms = Number(process.hrtime.bigint() - t0) / 1e6
		rates.push(Math.round(iterations / (ms / 1000)))
	}
	console.log(`${label}: ${median(rates)} ops/s (rounds: ${rates.join(', ')})`)
	return median(rates)
}

const payload = Buffer.from('bench-payload')
process.env.BAILEYS_HYBRID_NOISE = '1'

// --- handshake (client side only) ---
{
	const { hello } = makeServerState()
	bench('handshake TS', 60, n => {
		for (let i = 0; i < n; i++) {
			const c = makeNoiseHandler({ keyPair: clientEph, NOISE_HEADER: NOISE_WA_HEADER, logger: stubLogger(), certificateRoot: rootConfig })
			c.processHandshake({ serverHello: hello }, clientNoise)
		}
	})
	bench('handshake Rust', 60, n => {
		for (let i = 0; i < n; i++) {
			const c = bridge.makeNoiseHandlerHybrid({ keyPair: clientEph, NOISE_HEADER: NOISE_WA_HEADER, logger: stubLogger(), certificateRoot: rootConfig })
			c.processHandshake({ serverHello: hello }, clientNoise)
			c.destroy()
		}
	})
}

// --- transport pairs ---
const makePair = useRust => {
	const server = makeServerState()
	const client = useRust
		? bridge.makeNoiseHandlerHybrid({ keyPair: clientEph, NOISE_HEADER: NOISE_WA_HEADER, logger: stubLogger(), certificateRoot: rootConfig })
		: makeNoiseHandler({ keyPair: clientEph, NOISE_HEADER: NOISE_WA_HEADER, logger: stubLogger(), certificateRoot: rootConfig })
	const keyEnc = client.processHandshake({ serverHello: server.hello }, clientNoise)
	const payloadEnc = client.encrypt(payload)
	const transport = server.finish(keyEnc, payloadEnc)
	const maybePromise = client.finishInit()
	return { client, serverTransport: transport, maybePromise }
}

const transportPairs = async () => {
	const ts = makePair(false)
	await ts.maybePromise
	const rust = makePair(true)
	return { ts, rust }
}

const { ts, rust } = await transportPairs()

for (const size of [245, 16384]) {
	const data = Buffer.alloc(size, 7)
	const iters = size > 1000 ? 300 : 3000
	bench(`transport encrypt ${size}B TS`, iters, n => {
		for (let i = 0; i < n; i++) ts.client.encodeFrame(data)
	})
	bench(`transport encrypt ${size}B Rust`, iters, n => {
		for (let i = 0; i < n; i++) rust.client.encodeFrame(data)
	})
	// decrypt: fresh pair + pre-generated server ciphertexts per round
	// (setup is untimed; counters start aligned at 0 for both sides)
	const decIters = size > 1000 ? 2000 : 3000
	const decSetup = useRust => () => {
		const server = makeServerState()
		const client = useRust
			? bridge.makeNoiseHandlerHybrid({ keyPair: clientEph, NOISE_HEADER: NOISE_WA_HEADER, logger: stubLogger(), certificateRoot: rootConfig })
			: makeNoiseHandler({ keyPair: clientEph, NOISE_HEADER: NOISE_WA_HEADER, logger: stubLogger(), certificateRoot: rootConfig })
		const keyEnc = client.processHandshake({ serverHello: server.hello }, clientNoise)
		const payloadEnc = client.encrypt(payload)
		const t = server.finish(keyEnc, payloadEnc)
		client.finishInit()
		const bodies = []
		for (let i = 0; i < decIters; i++) {
			bodies.push(Buffer.from(aesEncryptGCM(data, t.encKey, iv(t.write++), Buffer.alloc(0))))
		}
		return { client, bodies }
	}
	bench(`transport decrypt ${size}B TS`, decIters, (_n, { client, bodies }) => {
		for (const b of bodies) client.decrypt(b)
	}, decSetup(false))
	bench(`transport decrypt ${size}B Rust`, decIters, (_n, { client, bodies }) => {
		for (const b of bodies) client.decrypt(b)
		client.destroy()
	}, decSetup(true))
}

// --- feed path: the real socket inbound shape. One chunk carrying
// 8 x 16KB frames; Rust decrypts all of them inside ONE crossing,
// TS decrypts frame-by-frame through handler.decrypt (primitive
// equivalent; decodeFrame would add BinaryNode decoding on top).
{
	const size = 16384
	const framesPerChunk = 8
	const data = Buffer.alloc(size, 5)
	const chunksPerRound = 300
	const setup = useRust => () => {
		const server = makeServerState()
		const client = useRust
			? bridge.makeNoiseHandlerHybrid({ keyPair: clientEph, NOISE_HEADER: NOISE_WA_HEADER, logger: stubLogger(), certificateRoot: rootConfig })
			: makeNoiseHandler({ keyPair: clientEph, NOISE_HEADER: NOISE_WA_HEADER, logger: stubLogger(), certificateRoot: rootConfig })
		const keyEnc = client.processHandshake({ serverHello: server.hello }, clientNoise)
		const payloadEnc = client.encrypt(payload)
		const t = server.finish(keyEnc, payloadEnc)
		client.finishInit()
		const chunks = []
		for (let c = 0; c < chunksPerRound; c++) {
			const parts = []
			for (let i = 0; i < framesPerChunk; i++) {
				const body = Buffer.from(aesEncryptGCM(data, t.encKey, iv(t.write++), Buffer.alloc(0)))
				const head = Buffer.alloc(3)
				head[0] = (body.length >> 16) & 0xff
				head[1] = (body.length >> 8) & 0xff
				head[2] = body.length & 0xff
				parts.push(head, body)
			}
			chunks.push(Buffer.concat(parts))
		}
		return { client, chunks }
	}
	// ops/s here counts FRAMES (chunksPerRound x framesPerChunk per round)
	bench(`feed ${framesPerChunk}x16KB frames TS (decrypt loop)`, chunksPerRound * framesPerChunk, (_n, { client, chunks }) => {
		for (const chunk of chunks) {
			// split the chunk back into frames and decrypt each, the
			// primitive equivalent of what decodeFrame does pre-decode
			let pos = 0
			while (pos < chunk.length) {
				const size = (chunk[pos] << 16) | (chunk[pos + 1] << 8) | chunk[pos + 2]
				client.decrypt(chunk.subarray(pos + 3, pos + 3 + size))
				pos += 3 + size
			}
		}
	}, setup(false))
	bench(`feed ${framesPerChunk}x16KB frames Rust (feedBytes)`, chunksPerRound * framesPerChunk, (_n, { client, chunks }) => {
		for (const chunk of chunks) {
			const out = client.feedBytes(chunk)
			if (out.length !== framesPerChunk) throw new Error('frame count mismatch')
		}
	}, setup(true))
}

console.log('noise bench done. native exports present:', typeof native.noiseInit === 'function')
