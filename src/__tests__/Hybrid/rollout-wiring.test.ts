// Rollout wiring tests.
//
// Each describe block exercises a wired Baileys code path with its
// BAILEYS_HYBRID_<MODULE> flag ON and asserts equivalence with the same
// path with the flag OFF on identical inputs, plus a routing-stat
// assertion proving the wired path actually went through the Rust
// bridge (the stat stays at its baseline when the wiring is absent).
// Flags are process.env switches read at call time by the bridge, so
// tests toggle them per case and always restore them.
import { createHash } from 'crypto'
import { randomBytes } from 'crypto'
import http from 'http'
import type { AddressInfo } from 'net'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { deflateSync, gzipSync } from 'zlib'
import { proto } from '../../../WAProto/index.js'
import { NOISE_WA_HEADER } from '../../Defaults'
import {
	createDecompressorStreamHybrid,
	createMediaDecryptorHybrid,
	getCodecRoutingStats,
	getHistoryRoutingStats,
	getMediaRoutingStats,
	makeNoiseHandlerForSocket
} from '../../Hybrid/bridge'
import { getAppStateRoutingStats, getSignalRoutingStats } from '../../Hybrid/bridge'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { LTHashState, WAPatchCreate } from '../../Types'
import type { KeyPair } from '../../Types'
import { addTransactionCapability } from '../../Utils/auth-utils'
import {
	decodePatches,
	decodeSyncdSnapshot,
	encodeSyncdPatch,
	LTHashMismatchError,
	newLTHashState
} from '../../Utils/chat-utils'
import { generateSignalPubKey } from '../../Utils/crypto'
import { aesDecryptGCM, aesEncryptGCM, Curve, hkdf } from '../../Utils/crypto'
import { downloadAndProcessHistorySyncNotification } from '../../Utils/history'
import { downloadEncryptedContent, encryptedStream, getMediaKeys } from '../../Utils/messages-media'
import { makeNoiseHandler } from '../../Utils/noise-handler'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'
import type { BinaryNode } from '../../WABinary'
import { decodeBinaryNode, encodeBinaryNode } from '../../WABinary'
import { decompressingIfRequired } from '../../WABinary/decode'

const HYBRID_FLAGS = [
	'BAILEYS_HYBRID_CODEC',
	'BAILEYS_HYBRID_COMPRESSION',
	'BAILEYS_HYBRID_NOISE',
	'BAILEYS_HYBRID_HISTORY',
	'BAILEYS_HYBRID_MEDIA',
	'BAILEYS_HYBRID_APPSTATE',
	'BAILEYS_HYBRID_SIGNAL',
	'BAILEYS_HYBRID_PROTO'
] as const

const setFlags = (on: Partial<Record<(typeof HYBRID_FLAGS)[number], string>>) => {
	for (const flag of HYBRID_FLAGS) {
		delete process.env[flag]
	}

	for (const [flag, value] of Object.entries(on)) {
		process.env[flag] = value
	}
}

afterEach(() => {
	setFlags({})
})

const fanoutNode = (count: number): BinaryNode => ({
	tag: 'message',
	attrs: { to: '1234567890@g.us', type: 'text', id: 'FANOUT1' },
	content: Array.from({ length: count }, (_, i) => ({
		tag: 'participant',
		attrs: { jid: `1000000000${i}@s.whatsapp.net` },
		content: [
			{
				tag: 'enc',
				attrs: { v: '2', type: 'pkmsg' },
				content: Buffer.alloc(300, i + 1)
			}
		]
	}))
})

describe('Fase 10 wiring: WABinary codec', () => {
	it('encodeBinaryNode routes large stanzas through Rust when the flag is on, byte-identical to TS', () => {
		const node = fanoutNode(24)
		setFlags({})
		const expected = encodeBinaryNode(node)
		const statsBefore = getCodecRoutingStats()

		setFlags({ BAILEYS_HYBRID_CODEC: '1' })
		const actual = encodeBinaryNode(node)
		const statsAfter = getCodecRoutingStats()

		expect(Buffer.from(actual).equals(Buffer.from(expected))).toBe(true)
		expect(statsAfter.rustEncode - statsBefore.rustEncode).toBeGreaterThan(0)
	})

	it('encodeBinaryNode keeps small stanzas on the TS side of the threshold, byte-identical either way', () => {
		const node: BinaryNode = { tag: 'ack', attrs: { id: 'ABC123', to: '123@s.whatsapp.net' } }
		setFlags({})
		const expected = encodeBinaryNode(node)

		setFlags({ BAILEYS_HYBRID_CODEC: '1' })
		const actual = encodeBinaryNode(node)
		expect(Buffer.from(actual).equals(Buffer.from(expected))).toBe(true)
	})

	it('decodeBinaryNode decodes identically with the flag on (decode stays TS per the R-1 ruling)', async () => {
		const node = fanoutNode(4)
		setFlags({})
		const wire = encodeBinaryNode(node)
		const expected = await decodeBinaryNode(wire)

		setFlags({ BAILEYS_HYBRID_CODEC: '1' })
		const actual = await decodeBinaryNode(wire)
		expect(actual).toEqual(expected)
	})
})

describe('Fase 10 wiring: compression at the WABinary boundary', () => {
	it('decompressingIfRequired routes through the bridge when the compression flag is on', async () => {
		const { getCompressionRoutingStats } = await import('../../Hybrid/bridge')
		const payload = Buffer.from('compressed stanza payload '.repeat(64))
		const flagged = Buffer.concat([Buffer.from([2]), deflateSync(payload)])

		setFlags({})
		const expected = await decompressingIfRequired(flagged)

		const before = getCompressionRoutingStats()
		setFlags({ BAILEYS_HYBRID_COMPRESSION: '1' })
		const actual = await decompressingIfRequired(flagged)
		const after = getCompressionRoutingStats()

		expect(Buffer.from(actual).equals(Buffer.from(expected))).toBe(true)
		expect(Buffer.from(actual).equals(payload)).toBe(true)
		expect(after.rustDecompresses - before.rustDecompresses).toBeGreaterThan(0)
	})

	it('decompressingIfRequired passes unflagged buffers through untouched in both modes', async () => {
		const raw = Buffer.from([1, 9, 8, 7, 6])
		setFlags({})
		expect(Buffer.from(await decompressingIfRequired(raw)).equals(raw.subarray(1))).toBe(true)
		setFlags({ BAILEYS_HYBRID_COMPRESSION: '1' })
		expect(Buffer.from(await decompressingIfRequired(raw)).equals(raw.subarray(1))).toBe(true)
	})
})

describe('Fase 10 wiring: compression stream adapter (link-preview decoder shape)', () => {
	const collectViaAdapter = async (format: 'zlib' | 'gzip', chunks: Buffer[]) => {
		const adapter = createDecompressorStreamHybrid(format)
		if (!adapter) {
			throw new Error('adapter unavailable with the compression flag on')
		}

		const parts: Buffer[] = []
		adapter.on('data', (chunk: Buffer) => parts.push(chunk))
		await pipeline(Readable.from(chunks), adapter).catch(err => {
			throw err
		})
		return Buffer.concat(parts)
	}

	it('returns null with the flag off so callers keep the Node zlib decoder', () => {
		setFlags({})
		expect(createDecompressorStreamHybrid('gzip')).toBeNull()
	})

	it('decodes gzip and zlib streams byte-identically to Node zlib', async () => {
		const payload = Buffer.from('<html><head><title>parity</title></head></html>'.repeat(300))
		setFlags({ BAILEYS_HYBRID_COMPRESSION: '1' })

		const gz = gzipSync(payload)
		const viaGzip = await collectViaAdapter('gzip', [gz.subarray(0, 17), gz.subarray(17, 53), gz.subarray(53)])
		expect(viaGzip.equals(payload)).toBe(true)

		const zl = deflateSync(payload)
		const viaZlib = await collectViaAdapter('zlib', [zl.subarray(0, 9), zl.subarray(9)])
		expect(viaZlib.equals(payload)).toBe(true)
	})

	it('surfaces corrupt input as a stream error carrying the bridge verdict', async () => {
		setFlags({ BAILEYS_HYBRID_COMPRESSION: '1' })
		const adapter = createDecompressorStreamHybrid('zlib')
		if (!adapter) {
			throw new Error('adapter unavailable with the compression flag on')
		}

		await expect(pipeline(Readable.from([Buffer.from('not a zlib stream at all')]), adapter)).rejects.toThrow(
			/COMPRESSION_/
		)
	})
})

// ---------------------------------------------------------------------------
// Noise: mock XX responder + certificate chain factory, ported from
// native/noise-interop.test.mjs (the noise parity harness).
// ---------------------------------------------------------------------------
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest()

const encodeCertDetails = (opts: { serial?: number | null; issuerSerial?: number | null; key?: Uint8Array | null }) =>
	proto.CertChain.NoiseCertificate.Details.encode({
		...(opts.serial !== null && opts.serial !== undefined ? { serial: opts.serial } : {}),
		...(opts.issuerSerial !== null && opts.issuerSerial !== undefined ? { issuerSerial: opts.issuerSerial } : {}),
		...(opts.key !== null && opts.key !== undefined ? { key: opts.key } : {}),
		notBefore: 0,
		notAfter: 253402300799
	}).finish()

const makeChainFactory = () => {
	const root = Curve.generateKeyPair()
	const intermediate = Curve.generateKeyPair()
	const serverStatic = Curve.generateKeyPair()
	const build = () => {
		const intermediateDetails = encodeCertDetails({ serial: 1, issuerSerial: 0, key: intermediate.public })
		const leafDetails = encodeCertDetails({ serial: 2, issuerSerial: 1, key: serverStatic.public })
		return Buffer.from(
			proto.CertChain.encode({
				intermediate: {
					details: intermediateDetails,
					signature: Buffer.from(Curve.sign(root.private, intermediateDetails))
				},
				leaf: {
					details: leafDetails,
					signature: Buffer.from(Curve.sign(intermediate.private, leafDetails))
				}
			}).finish()
		)
	}

	return { root, serverStatic, build, rootConfig: { publicKey: root.public, serial: 0 } }
}

const NOISE_MODE = Buffer.from('Noise_XX_25519_AESGCM_SHA256\0\0\0\0', 'utf8')
const ivFor = (counter: number) => {
	const b = Buffer.alloc(12)
	b.writeUInt32BE(counter >>> 0, 8)
	return b
}

class MockNoiseServer {
	private hash: Buffer
	private salt: Buffer
	private encKey: Buffer
	private decKey: Buffer
	private counter = 0
	private transport: { encKey: Buffer; decKey: Buffer; read: number; write: number } | undefined

	constructor(
		private readonly eph: KeyPair,
		private readonly staticPair: KeyPair
	) {
		this.hash = NOISE_MODE.byteLength === 32 ? Buffer.from(NOISE_MODE) : sha256(NOISE_MODE)
		this.salt = this.hash
		this.encKey = this.hash
		this.decKey = this.hash
		this.auth(NOISE_WA_HEADER)
	}

	private auth(d: Uint8Array) {
		if (!this.transport) {
			this.hash = sha256(Buffer.concat([this.hash, d]))
		}
	}

	private localHKDF(d: Uint8Array) {
		const key = hkdf(Buffer.from(d), 64, { salt: this.salt, info: '' })
		return [key.subarray(0, 32), key.subarray(32)] as const
	}

	private mix(d: Uint8Array) {
		const [w, r] = this.localHKDF(d)
		this.salt = Buffer.from(w)
		this.encKey = Buffer.from(r)
		this.decKey = Buffer.from(r)
		this.counter = 0
	}

	private encrypt(p: Uint8Array) {
		if (this.transport) {
			return this.transportEncrypt(p)
		}

		const out = aesEncryptGCM(p, this.encKey, ivFor(this.counter++), this.hash)
		this.auth(out)
		return out
	}

	private decrypt(c: Uint8Array) {
		if (this.transport) {
			return this.transportDecrypt(c)
		}

		const out = aesDecryptGCM(c, this.decKey, ivFor(this.counter++), this.hash)
		this.auth(c)
		return out
	}

	buildServerHello(clientEphPub: Uint8Array, certChain: Buffer) {
		this.auth(clientEphPub)
		this.auth(this.eph.public)
		this.mix(Curve.sharedKey(this.eph.private, clientEphPub))
		const encStatic = this.encrypt(this.staticPair.public)
		this.mix(Curve.sharedKey(this.staticPair.private, clientEphPub))
		const encPayload = this.encrypt(certChain)
		return { ephemeral: this.eph.public, static: Buffer.from(encStatic), payload: Buffer.from(encPayload) }
	}

	receiveClientFinish(keyEnc: Uint8Array, payloadEnc: Uint8Array) {
		const clientStaticPub = this.decrypt(keyEnc)
		this.mix(Curve.sharedKey(this.eph.private, clientStaticPub))
		const payload = this.decrypt(payloadEnc)
		return { clientStaticPub: Buffer.from(clientStaticPub), payload: Buffer.from(payload) }
	}

	finishInit() {
		const [w, r] = this.localHKDF(new Uint8Array(0))
		this.transport = { encKey: Buffer.from(r), decKey: Buffer.from(w), read: 0, write: 0 }
	}

	private transportEncrypt(p: Uint8Array) {
		const t = this.transport!
		return aesEncryptGCM(p, t.encKey, ivFor(t.write++), Buffer.alloc(0))
	}

	private transportDecrypt(c: Uint8Array) {
		const t = this.transport!
		return aesDecryptGCM(c, t.decKey, ivFor(t.read++), Buffer.alloc(0))
	}

	frame(data: Uint8Array) {
		const enc = this.transportEncrypt(data)
		const out = Buffer.alloc(3 + enc.length)
		out[0] = (enc.length >> 16) & 0xff
		out[1] = (enc.length >> 8) & 0xff
		out[2] = enc.length & 0xff
		Buffer.from(enc).copy(out, 3)
		return out
	}

	decryptFrame(wire: Buffer) {
		// the client's first frame is prefixed with the Noise intro
		// header, which only ever travels client -> server
		return Buffer.from(this.transportDecrypt(wire.subarray(NOISE_WA_HEADER.length + 3)))
	}
}

const silentLogger = () => {
	const logger = {
		level: 'silent',
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		fatal: () => {},
		child: () => logger
	}
	return logger as never
}

describe('Fase 10 wiring: noise handler at the socket interface', () => {
	const runHandshake = async (
		makeHandler: (opts: never) => {
			processHandshake: (h: proto.HandshakeMessage, k: KeyPair) => Uint8Array
			encrypt: (p: Uint8Array) => Uint8Array
			finishInit: () => Promise<void> | void
			encodeFrame: (d: Uint8Array) => Buffer
			decodeFrame: (d: Buffer, onFrame: (f: Uint8Array | BinaryNode) => void) => Promise<void>
		},
		useMockRoot: boolean
	) => {
		const { serverStatic, build, rootConfig } = makeChainFactory()
		const chain = build()
		const clientEph = Curve.generateKeyPair()
		const clientNoise = Curve.generateKeyPair()
		const serverEph = Curve.generateKeyPair()
		const server = new MockNoiseServer(serverEph, serverStatic)
		const hello = server.buildServerHello(clientEph.public, chain)

		const handler = makeHandler({
			keyPair: clientEph,
			NOISE_HEADER: NOISE_WA_HEADER,
			logger: silentLogger(),
			...(useMockRoot ? { certificateRoot: rootConfig } : {})
		} as never)

		const keyEnc = handler.processHandshake(proto.HandshakeMessage.create({ serverHello: hello }), clientNoise)
		const payload = Buffer.from('client-payload-bytes')
		const payloadEnc = handler.encrypt(payload)
		const finish = server.receiveClientFinish(keyEnc, payloadEnc)
		expect(Buffer.from(finish.clientStaticPub).equals(clientNoise.public)).toBe(true)
		expect(finish.payload.equals(payload)).toBe(true)

		await handler.finishInit()
		server.finishInit()
		return { handler, server }
	}

	it('returns null with the flag off so the socket keeps the stock handler', () => {
		setFlags({})
		expect(
			makeNoiseHandlerForSocket({
				keyPair: Curve.generateKeyPair(),
				NOISE_HEADER: NOISE_WA_HEADER,
				logger: silentLogger()
			})
		).toBeNull()
	})

	it('completes a mock-server handshake and transport round trip identical to the TS handler', async () => {
		setFlags({ BAILEYS_HYBRID_NOISE: '1' })
		const hybrid = await runHandshake(opts => {
			const h = makeNoiseHandlerForSocket(opts)
			if (!h) {
				throw new Error('hybrid noise adapter unavailable with the flag on')
			}

			expect(h.isNative).toBe(true)
			return h
		}, true)

		setFlags({})
		const ts = await runHandshake(opts => makeNoiseHandler(opts), true)

		// client -> server transport frame, decrypted by each side's server
		const node: BinaryNode = { tag: 'iq', attrs: { id: 'T1', type: 'get', xmlns: 'w:p' }, content: [] }
		for (const { handler, server } of [hybrid, ts]) {
			const wire = handler.encodeFrame(encodeBinaryNode(node))
			expect(server.decryptFrame(wire).equals(Buffer.from(encodeBinaryNode(node)))).toBe(true)
		}

		// server -> client: frames delivered decoded, even when the chunk
		// splits mid-frame and two frames arrive in one chunk
		for (const { handler, server } of [hybrid, ts]) {
			const stanza: BinaryNode = { tag: 'presence', attrs: { from: '1@s.whatsapp.net', type: 'available' } }
			const wireA = server.frame(encodeBinaryNode(stanza))
			const wireB = server.frame(encodeBinaryNode(node))
			const received: (Uint8Array | BinaryNode)[] = []
			const joined = Buffer.concat([wireA, wireB])
			await handler.decodeFrame(joined.subarray(0, 5), f => received.push(f))
			await handler.decodeFrame(joined.subarray(5), f => received.push(f))
			expect(received).toEqual([stanza, node])
		}

		;(hybrid.handler as { destroy?: () => void }).destroy?.()
	})

	it('rejects a foreign-root chain with the stock error message, on both paths', async () => {
		const { serverStatic, build } = makeChainFactory()
		const chain = build()

		const attempt = (
			makeHandler: (opts: never) => { processHandshake: (h: proto.HandshakeMessage, k: KeyPair) => Uint8Array }
		) => {
			const clientEph = Curve.generateKeyPair()
			const server = new MockNoiseServer(Curve.generateKeyPair(), serverStatic)
			const hello = server.buildServerHello(clientEph.public, chain)
			const handler = makeHandler({
				keyPair: clientEph,
				NOISE_HEADER: NOISE_WA_HEADER,
				logger: silentLogger()
				// no certificateRoot: the default WhatsApp root must reject
				// the factory chain, identically on both implementations
			} as never)
			return () =>
				handler.processHandshake(proto.HandshakeMessage.create({ serverHello: hello }), Curve.generateKeyPair())
		}

		setFlags({})
		expect(attempt(opts => makeNoiseHandler(opts) as never)).toThrow('noise intermediate certificate signature invalid')

		setFlags({ BAILEYS_HYBRID_NOISE: '1' })
		expect(
			attempt(opts => {
				const h = makeNoiseHandlerForSocket(opts)
				if (!h) {
					throw new Error('hybrid noise adapter unavailable with the flag on')
				}

				return h
			})
		).toThrow('noise intermediate certificate signature invalid')
	})
})

describe('Fase 10 wiring: history sync processing', () => {
	const buildInlinePayload = () => {
		const sync = proto.HistorySync.create({
			syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
			progress: 42,
			phoneNumberToLidMappings: [{ lidJid: '11111111111111@lid', pnJid: '1234567890123@s.whatsapp.net' }],
			conversations: [
				{
					id: '1234567890123@s.whatsapp.net',
					name: 'Alice',
					lastMsgTimestamp: 1_700_000_000,
					messages: [
						{
							message: {
								key: { remoteJid: '1234567890123@s.whatsapp.net', fromMe: false, id: 'HIST1' },
								messageTimestamp: 1_700_000_000,
								message: { conversation: 'hello from history' }
							}
						},
						{
							message: {
								key: { remoteJid: '1234567890123@s.whatsapp.net', fromMe: true, id: 'HIST2' },
								messageTimestamp: 1_700_000_100,
								message: { conversation: 'reply from history' }
							}
						}
					]
				},
				{
					id: '999999999@g.us',
					name: 'Group',
					lastMsgTimestamp: 1_700_000_200,
					messages: []
				}
			],
			pastParticipants: [
				{
					groupJid: '999999999@g.us',
					pastParticipants: [{ userJid: '555@s.whatsapp.net', leaveReason: 1, leaveTs: 1_699_000_000 }]
				}
			]
		})
		return deflateSync(Buffer.from(proto.HistorySync.encode(sync).finish()))
	}

	it('processes an inline payload through the Rust path with results identical to TS', async () => {
		const payload = buildInlinePayload()
		setFlags({})
		const expected = await downloadAndProcessHistorySyncNotification({ initialHistBootstrapInlinePayload: payload }, {})

		const before = getHistoryRoutingStats()
		setFlags({ BAILEYS_HYBRID_HISTORY: '1' })
		const actual = await downloadAndProcessHistorySyncNotification({ initialHistBootstrapInlinePayload: payload }, {})
		const after = getHistoryRoutingStats()

		expect(after.rustRuns - before.rustRuns).toBe(1)
		expect(actual.syncType).toBe(expected.syncType)
		expect(actual.progress).toBe(expected.progress)
		expect(actual.lidPnMappings).toEqual(expected.lidPnMappings)
		expect(actual.chats).toEqual(expected.chats)
		expect(actual.contacts).toEqual(expected.contacts)
		expect(actual.messages.map(m => ({ key: m.key, message: m.message }))).toEqual(
			expected.messages.map(m => ({ key: m.key, message: m.message }))
		)
		expect(actual.pastParticipants).toEqual(expected.pastParticipants)
	})

	it('rejects a corrupt inline payload on both paths (a failed blob must not silently succeed)', async () => {
		const corrupt = Buffer.from('definitely not a zlib history blob')
		setFlags({})
		await expect(
			downloadAndProcessHistorySyncNotification({ initialHistBootstrapInlinePayload: corrupt }, {})
		).rejects.toThrow()

		setFlags({ BAILEYS_HYBRID_HISTORY: '1' })
		await expect(
			downloadAndProcessHistorySyncNotification({ initialHistBootstrapInlinePayload: corrupt }, {})
		).rejects.toThrow(/HISTORY_/)
	})
})

describe('Fase 10 wiring: media crypto', () => {
	it('getMediaKeys derives identical keys through Rust when the flag is on', async () => {
		const mediaKey = Buffer.alloc(32, 11)
		setFlags({})
		const expected = await getMediaKeys(mediaKey, 'image')

		const before = getMediaRoutingStats()
		setFlags({ BAILEYS_HYBRID_MEDIA: '1' })
		const actual = await getMediaKeys(mediaKey, 'image')
		const after = getMediaRoutingStats()

		expect(after.rustKeys - before.rustKeys).toBe(1)
		expect(Buffer.from(actual.iv).equals(Buffer.from(expected.iv))).toBe(true)
		expect(Buffer.from(actual.cipherKey).equals(Buffer.from(expected.cipherKey))).toBe(true)
		expect(Buffer.from(actual.macKey!).equals(Buffer.from(expected.macKey!))).toBe(true)
	})

	it('encryptedStream output decrypts under the TS reference (and reports identical digests)', async () => {
		const { createHash, createHmac, createDecipheriv } = await import('crypto')
		const { readFile, unlink } = await import('fs/promises')
		const plaintext = Buffer.from('streamed media payload '.repeat(500))

		setFlags({ BAILEYS_HYBRID_MEDIA: '1' })
		const before = getMediaRoutingStats()
		const result = await encryptedStream(plaintext, 'image')
		const after = getMediaRoutingStats()
		expect(after.rustEncrypts - before.rustEncrypts).toBeGreaterThan(0)

		try {
			const encFile = await readFile(result.encFilePath)
			// TS reference decryption of the hybrid-produced file
			setFlags({})
			const keys = await getMediaKeys(result.mediaKey, 'image')
			const ct = encFile.subarray(0, encFile.length - 10)
			const mac = encFile.subarray(encFile.length - 10)
			const expectedMac = createHmac('sha256', keys.macKey!)
				.update(Buffer.concat([Buffer.from(keys.iv), ct]))
				.digest()
				.subarray(0, 10)
			expect(mac.equals(expectedMac)).toBe(true)
			expect(result.mac.equals(expectedMac)).toBe(true)

			const decipher = createDecipheriv('aes-256-cbc', keys.cipherKey, keys.iv)
			const decrypted = Buffer.concat([decipher.update(ct), decipher.final()])
			expect(decrypted.equals(plaintext)).toBe(true)
			expect(result.fileSha256.equals(createHash('sha256').update(plaintext).digest())).toBe(true)
			expect(result.fileEncSha256.equals(createHash('sha256').update(encFile).digest())).toBe(true)
			expect(result.fileLength).toBe(plaintext.length)
		} finally {
			await unlink(result.encFilePath).catch(() => {})
		}
	})

	describe('downloadEncryptedContent edge matrix (local server)', () => {
		const mediaKey = Buffer.alloc(32, 7)
		let server: http.Server
		let baseUrl = ''
		let current: Buffer = Buffer.alloc(0)

		const encryptRef = async (plaintext: Buffer, key: Buffer) => {
			const { createCipheriv, createHmac } = await import('crypto')
			const keys = await getMediaKeys(key, 'image')
			const cipher = createCipheriv('aes-256-cbc', keys.cipherKey, keys.iv)
			const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
			const mac = createHmac('sha256', keys.macKey!)
				.update(Buffer.concat([Buffer.from(keys.iv), ct]))
				.digest()
				.subarray(0, 10)
			return Buffer.concat([ct, mac])
		}

		const collect = (stream: Readable) =>
			new Promise<{ ok: boolean; bytes?: Buffer; error?: string }>(resolve => {
				const parts: Buffer[] = []
				stream.on('data', (c: Buffer) => parts.push(c))
				stream.on('end', () => resolve({ ok: true, bytes: Buffer.concat(parts) }))
				stream.on('error', (err: Error) => resolve({ ok: false, error: err.message }))
			})

		beforeAll(async () => {
			server = http.createServer((_req, res) => {
				res.end(current)
			})
			await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
			baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.enc`
		})

		afterAll(async () => {
			await new Promise<void>(resolve => server.close(() => resolve()))
		})

		const runCase = async (file: Buffer) => {
			current = file
			setFlags({})
			const tsKeys = await getMediaKeys(mediaKey, 'image')
			const tsResult = await collect(await downloadEncryptedContent(baseUrl, tsKeys, {}))

			setFlags({ BAILEYS_HYBRID_MEDIA: '1' })
			const hybridKeys = await getMediaKeys(mediaKey, 'image')
			const decryptor = createMediaDecryptorHybrid(mediaKey, 'image')
			if (!decryptor) {
				throw new Error('hybrid decryptor unavailable with the flag on')
			}

			const hybridResult = await collect(
				await downloadEncryptedContent(baseUrl, hybridKeys, { hybridDecryptor: decryptor })
			)
			return { tsResult, hybridResult }
		}

		it('normal and empty-plaintext files decrypt identically', async () => {
			for (const plain of [Buffer.from('hello media world, this is a test file!!'), Buffer.alloc(0)]) {
				const file = await encryptRef(plain, mediaKey)
				const { tsResult, hybridResult } = await runCase(file)
				expect(tsResult.ok).toBe(true)
				expect(hybridResult.ok).toBe(true)
				expect(hybridResult.bytes!.equals(plain)).toBe(true)
			}
		})

		it('zero-byte and truncated files fail with the truncated verdict on both paths', async () => {
			const good = await encryptRef(Buffer.from('hello media world, this is a test file!!'), mediaKey)
			for (const file of [Buffer.alloc(0), good.subarray(0, 20)]) {
				const { tsResult, hybridResult } = await runCase(file)
				expect(tsResult).toEqual({ ok: false, error: 'Media file is truncated or malformed' })
				expect(hybridResult).toEqual({ ok: false, error: 'Media file is truncated or malformed' })
			}
		})

		it('a corrupted MAC fails with the MAC verdict on both paths (plaintext before the error stays untrusted)', async () => {
			const good = await encryptRef(Buffer.from('hello media world, this is a test file!!'), mediaKey)
			const bad = Buffer.from(good)
			bad[bad.length - 1] = bad[bad.length - 1]! ^ 1
			const { tsResult, hybridResult } = await runCase(bad)
			expect(tsResult).toEqual({ ok: false, error: 'Media MAC mismatch' })
			expect(hybridResult).toEqual({ ok: false, error: 'Media MAC mismatch' })
		})
	})
})

describe('Fase 10 wiring: app-state sync', () => {
	const keyIdBytes = randomBytes(8)
	const keyIdB64 = keyIdBytes.toString('base64')
	const keyData = randomBytes(32)
	const fetcher = async (id: string) => (id === keyIdB64 ? { keyData } : null)

	const patchCreate = (n: number): WAPatchCreate => ({
		type: 'critical_block',
		index: ['setting', `key-${n}`],
		syncAction: { value: { localeSetting: { locale: `en_${n}` } } } as never,
		apiVersion: 3,
		operation: proto.SyncdMutation.SyncdOperation.SET
	})

	const buildChain = async () => {
		const s0 = newLTHashState()
		const e1 = await encodeSyncdPatch(patchCreate(1), keyIdB64, s0, fetcher)
		const e2 = await encodeSyncdPatch(patchCreate(2), keyIdB64, e1.state, fetcher)
		const stamp = (e: typeof e1) => ({ ...e.patch, version: { version: e.state.version } }) as proto.ISyncdPatch
		return { s0, e1, e2, patches: [stamp(e1), stamp(e2)] }
	}

	const runDecode = async (patches: proto.ISyncdPatch[], initial: LTHashState, fetch = fetcher, validateMacs = true) =>
		decodePatches('critical_block', patches, initial, fetch, {}, undefined, undefined, validateMacs)

	it('decodePatches applies a clean chain identically through Rust', async () => {
		const { s0, patches } = await buildChain()
		setFlags({})
		const expected = await runDecode(structuredClone(patches), structuredClone(s0))

		const before = getAppStateRoutingStats()
		setFlags({ BAILEYS_HYBRID_APPSTATE: '1' })
		const actual = await runDecode(structuredClone(patches), structuredClone(s0))
		const after = getAppStateRoutingStats()

		expect(after.rustPatches - before.rustPatches).toBe(2)
		expect(actual.state).toEqual(expected.state)
		expect(actual.mutationMap).toEqual(expected.mutationMap)
	})

	it('decodePatches throws LTHashMismatchError on a patch-MAC-invalid patch, identically on both paths (M7)', async () => {
		// A patch-MAC mismatch no longer skips-and-continues (which left
		// the stored hash diverged) — it throws so the caller can resync
		// from a snapshot. Both the TS and hybrid paths must throw the
		// identical error.
		const { s0, patches } = await buildChain()
		const tampered = structuredClone(patches)
		const mac = Buffer.from(tampered[0]!.patchMac!)
		mac[0] = mac[0]! ^ 0xff
		tampered[0]!.patchMac = mac

		setFlags({})
		const tsError = await runDecode(structuredClone(tampered), structuredClone(s0)).catch(e => e)
		setFlags({ BAILEYS_HYBRID_APPSTATE: '1' })
		const hybridError = await runDecode(structuredClone(tampered), structuredClone(s0)).catch(e => e)

		expect(tsError).toBeInstanceOf(LTHashMismatchError)
		expect(hybridError).toBeInstanceOf(LTHashMismatchError)
		expect(hybridError.patchName).toEqual(tsError.patchName)
		expect(hybridError.version).toEqual(tsError.version)
		expect(tsError.patchName).toBe('critical_block')
	})

	it('decodePatches handles an index-MAC-invalid patch identically (state keeps version only)', async () => {
		const { s0, patches } = await buildChain()
		const tampered = structuredClone(patches)
		const blob = Buffer.from(tampered[1]!.mutations![0]!.record!.index!.blob!)
		blob[0] = blob[0]! ^ 0xff
		tampered[1]!.mutations![0]!.record!.index!.blob = blob

		setFlags({})
		const expected = await runDecode(structuredClone(tampered), structuredClone(s0))
		setFlags({ BAILEYS_HYBRID_APPSTATE: '1' })
		const actual = await runDecode(structuredClone(tampered), structuredClone(s0))

		expect(actual.state).toEqual(expected.state)
		expect(actual.mutationMap).toEqual(expected.mutationMap)
	})

	it('decodePatches throws the missing-key Boom (with the patch as data.msg) on both paths', async () => {
		const { s0, patches } = await buildChain()
		const noKeys = async () => null

		setFlags({})
		const tsError = await runDecode(structuredClone(patches), structuredClone(s0), noKeys).catch(e => e)
		setFlags({ BAILEYS_HYBRID_APPSTATE: '1' })
		const hybridError = await runDecode(structuredClone(patches), structuredClone(s0), noKeys).catch(e => e)

		expect(tsError.message).toContain('to decode patch')
		expect(hybridError.message).toBe(tsError.message)
		expect(hybridError.data?.isMissingKey).toBe(true)
		expect(hybridError.data?.msg).toEqual(tsError.data?.msg)
	})

	it('decodeSyncdSnapshot returns identical state and mutations through Rust', async () => {
		const { e1 } = await buildChain()
		const snapshot: proto.ISyncdSnapshot = {
			version: { version: e1.state.version },
			keyId: { id: keyIdBytes },
			mac: e1.patch.snapshotMac,
			records: e1.patch.mutations!.map(m => m.record!)
		}

		setFlags({})
		const expected = await decodeSyncdSnapshot('critical_block', structuredClone(snapshot), fetcher, undefined)
		const before = getAppStateRoutingStats()
		setFlags({ BAILEYS_HYBRID_APPSTATE: '1' })
		const actual = await decodeSyncdSnapshot('critical_block', structuredClone(snapshot), fetcher, undefined)
		const after = getAppStateRoutingStats()

		expect(after.rustSnapshots - before.rustSnapshots).toBe(1)
		expect(actual.state).toEqual(expected.state)
		expect(actual.mutationMap).toEqual(expected.mutationMap)
	})

	it('encodeSyncdPatch through Rust yields a patch TS decodes back to the encoder state', async () => {
		const { s0 } = await buildChain()
		setFlags({})
		const tsEncoded = await encodeSyncdPatch(patchCreate(9), keyIdB64, structuredClone(s0), fetcher)

		const before = getAppStateRoutingStats()
		setFlags({ BAILEYS_HYBRID_APPSTATE: '1' })
		const hybridEncoded = await encodeSyncdPatch(patchCreate(9), keyIdB64, structuredClone(s0), fetcher)
		const after = getAppStateRoutingStats()

		expect(after.rustEncodes - before.rustEncodes).toBe(1)
		// the encode IV is random per call and the LTHash mixes the
		// IV-dependent value MAC, so two independent encodes never
		// produce equal states — not even TS vs TS. Equivalence is:
		// same version arithmetic, and each patch decodes (via TS) back
		// to exactly the state its own encoder reported, with identical
		// plaintext mutations.
		expect(hybridEncoded.state.version).toBe(tsEncoded.state.version)

		setFlags({})
		const stamp = (p: proto.ISyncdPatch, v: number) => ({ ...p, version: { version: v } }) as proto.ISyncdPatch
		const fromTs = await runDecode([stamp(tsEncoded.patch, tsEncoded.state.version)], structuredClone(s0))
		const fromHybrid = await runDecode([stamp(hybridEncoded.patch, hybridEncoded.state.version)], structuredClone(s0))
		expect(fromTs.state).toEqual(tsEncoded.state)
		expect(fromHybrid.state).toEqual(hybridEncoded.state)
		expect(fromHybrid.mutationMap).toEqual(fromTs.mutationMap)
	})
})

describe('Fase 10 wiring: signal repository', () => {
	const ALICE_JID = '111@s.whatsapp.net'
	const BOB_JID = '222@s.whatsapp.net'
	const CAROL_JID = '333@s.whatsapp.net'
	const GROUP_JID = '123456789@g.us'
	const text = (s: string) => Buffer.from(s, 'utf8')
	const asText = (b: Uint8Array) => Buffer.from(b).toString('utf8')

	type Peer = Awaited<ReturnType<typeof makePeer>>

	const makePeer = async (jid: string, hybrid: boolean) => {
		const { mkdtempSync } = await import('fs')
		const { tmpdir } = await import('os')
		const { join } = await import('path')
		// libsignal ships no types for the keyhelper surface
		const libsignal = (await import('libsignal')).default as unknown as {
			keyhelper: {
				generatePreKey: (id: number) => Promise<{ keyPair: { privKey: Uint8Array; pubKey: Uint8Array } }>
			}
		}
		const dir = mkdtempSync(join(tmpdir(), 'baileys-f10-signal-'))
		const { state } = await useMultiFileAuthState(dir)
		const keys = addTransactionCapability(state.keys, silentLogger(), {
			maxCommitRetries: 5,
			delayBetweenTriesMs: 10
		})
		const authState = { creds: state.creds, keys }
		const preKey = await libsignal.keyhelper.generatePreKey(1)
		await keys.set({
			'pre-key': {
				'1': { private: Buffer.from(preKey.keyPair.privKey), public: Buffer.from(preKey.keyPair.pubKey) }
			}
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

		setFlags(hybrid ? { BAILEYS_HYBRID_SIGNAL: '1' } : {})
		const repo = makeLibSignalRepository(authState, silentLogger())
		setFlags({})
		return { jid, dir, authState, creds, repo, bundle, libsignal }
	}

	const cleanup = (peer: Peer) => {
		peer.repo.close?.()
	}

	it('runs a full 1:1 conversation between a TS peer and a hybrid peer, in both directions', async () => {
		const statsBefore = getSignalRoutingStats()
		const alice = await makePeer(ALICE_JID, false)
		const bob = await makePeer(BOB_JID, true)
		try {
			// hybrid injects Alice's bundle, encrypts (pkmsg), TS decrypts
			await bob.repo.injectE2ESession({ jid: ALICE_JID, session: alice.bundle })
			const first = await bob.repo.encryptMessage({ jid: ALICE_JID, data: text('hello alice, from hybrid bob') })
			expect(first.type).toBe('pkmsg')
			const pt1 = await alice.repo.decryptMessage({ jid: BOB_JID, type: first.type, ciphertext: first.ciphertext })
			expect(asText(pt1)).toBe('hello alice, from hybrid bob')

			// TS injects Bob's bundle, encrypts (pkmsg), hybrid decrypts
			await alice.repo.injectE2ESession({ jid: BOB_JID, session: bob.bundle })
			const reply = await alice.repo.encryptMessage({ jid: BOB_JID, data: text('hi bob, from ts alice') })
			expect(reply.type).toBe('pkmsg')
			const pt2 = await bob.repo.decryptMessage({ jid: ALICE_JID, type: reply.type, ciphertext: reply.ciphertext })
			expect(asText(pt2)).toBe('hi bob, from ts alice')

			// established sessions: plain messages both ways
			for (let i = 0; i < 3; i++) {
				const a = await bob.repo.encryptMessage({ jid: ALICE_JID, data: text(`hybrid #${i}`) })
				expect(a.type).toBe('msg')
				expect(asText(await alice.repo.decryptMessage({ jid: BOB_JID, type: a.type, ciphertext: a.ciphertext }))).toBe(
					`hybrid #${i}`
				)
				const b = await alice.repo.encryptMessage({ jid: BOB_JID, data: text(`ts #${i}`) })
				expect(asText(await bob.repo.decryptMessage({ jid: ALICE_JID, type: b.type, ciphertext: b.ciphertext }))).toBe(
					`ts #${i}`
				)
			}

			const statsAfter = getSignalRoutingStats()
			expect(statsAfter.coresCreated - statsBefore.coresCreated).toBeGreaterThan(0)
			expect(statsAfter.mutationCommits - statsBefore.mutationCommits).toBeGreaterThan(0)

			// persist-before-resolve: a NEW hybrid repository over the
			// same store (fresh core) continues the conversation without
			// any in-core state from the first repository
			setFlags({ BAILEYS_HYBRID_SIGNAL: '1' })
			const bob2Repo = makeLibSignalRepository(bob.authState, silentLogger())
			setFlags({})
			try {
				const next = await alice.repo.encryptMessage({ jid: BOB_JID, data: text('after repo swap') })
				const pt = await bob2Repo.decryptMessage({ jid: ALICE_JID, type: next.type, ciphertext: next.ciphertext })
				expect(asText(pt)).toBe('after repo swap')
			} finally {
				bob2Repo.close?.()
			}
		} finally {
			cleanup(alice)
			cleanup(bob)
		}
	})

	it('imports a replenished pre-key on demand when a pkmsg references it', async () => {
		const bob = await makePeer(BOB_JID, true)
		const alice = await makePeer(ALICE_JID, false)
		try {
			// force Bob's core to bootstrap BEFORE pre-key 77 exists
			await bob.repo.injectE2ESession({ jid: ALICE_JID, session: alice.bundle })

			// replenishment: pre-key 77 lands in Bob's store afterwards
			const preKey77 = await bob.libsignal.keyhelper.generatePreKey(77)
			await bob.authState.keys.set({
				'pre-key': {
					'77': { private: Buffer.from(preKey77.keyPair.privKey), public: Buffer.from(preKey77.keyPair.pubKey) }
				}
			})

			// a fresh TS peer whose bundle for Bob references pre-key 77
			const bundle77 = {
				...bob.bundle,
				preKey: { keyId: 77, publicKey: Buffer.from(preKey77.keyPair.pubKey) }
			}
			await alice.repo.injectE2ESession({ jid: BOB_JID, session: bundle77 })
			const enc = await alice.repo.encryptMessage({ jid: BOB_JID, data: text('for your new pre-key') })
			expect(enc.type).toBe('pkmsg')
			const pt = await bob.repo.decryptMessage({ jid: ALICE_JID, type: enc.type, ciphertext: enc.ciphertext })
			expect(asText(pt)).toBe('for your new pre-key')

			// the consumed pre-key is deleted from the store (B3 batch)
			const { '77': consumed } = await bob.authState.keys.get('pre-key', ['77'])
			expect(consumed ?? null).toBeNull()
		} finally {
			cleanup(alice)
			cleanup(bob)
		}
	})

	it('runs group sender-key flows in both directions', async () => {
		const alice = await makePeer(ALICE_JID, false)
		const bob = await makePeer(BOB_JID, true)
		try {
			// hybrid -> TS
			const sent = await bob.repo.encryptGroupMessage({ group: GROUP_JID, meId: BOB_JID, data: text('group hello') })
			await alice.repo.processSenderKeyDistributionMessage({
				item: { groupId: GROUP_JID, axolotlSenderKeyDistributionMessage: sent.senderKeyDistributionMessage },
				authorJid: BOB_JID
			})
			const pt = await alice.repo.decryptGroupMessage({ group: GROUP_JID, authorJid: BOB_JID, msg: sent.ciphertext })
			expect(asText(pt)).toBe('group hello')

			// TS -> hybrid
			const sent2 = await alice.repo.encryptGroupMessage({
				group: GROUP_JID,
				meId: ALICE_JID,
				data: text('group reply')
			})
			await bob.repo.processSenderKeyDistributionMessage({
				item: { groupId: GROUP_JID, axolotlSenderKeyDistributionMessage: sent2.senderKeyDistributionMessage },
				authorJid: ALICE_JID
			})
			const pt2 = await bob.repo.decryptGroupMessage({ group: GROUP_JID, authorJid: ALICE_JID, msg: sent2.ciphertext })
			expect(asText(pt2)).toBe('group reply')
		} finally {
			cleanup(alice)
			cleanup(bob)
		}
	})

	// 600 sequential persisted cipher ops (150 iterations x 4 ops) against
	// the hardened adapter's atomic tmp+rename writes: the 5 s default
	// budget leaves no headroom, so this test alone gets a 15 s budget.
	it('sustains a long in-order conversation without skipped-key blowup', async () => {
		// Regression (a load-test finding): wacore's chains carry
		// a 64-key counter lease and the legacy projection exports the
		// chain key at the lease boundary, so re-importing the store
		// record before every op burned ~63 skipped keys per message
		// and the record hit the 2,000 skipped-key import cap after
		// ~33 messages. The wiring now re-imports only when the store
		// record's fingerprint changed. 150 messages each way would
		// have failed long before finishing under the old discipline.
		const alice = await makePeer(ALICE_JID, false)
		const bob = await makePeer(BOB_JID, true)
		try {
			await bob.repo.injectE2ESession({ jid: ALICE_JID, session: alice.bundle })
			await alice.repo.injectE2ESession({ jid: BOB_JID, session: bob.bundle })
			for (let i = 0; i < 150; i++) {
				const a2b = await alice.repo.encryptMessage({ jid: BOB_JID, data: text(`a2b ${i}`) })
				const ptB = await bob.repo.decryptMessage({ jid: ALICE_JID, type: a2b.type, ciphertext: a2b.ciphertext })
				expect(ptB.toString()).toBe(`a2b ${i}`)
				const b2a = await bob.repo.encryptMessage({ jid: ALICE_JID, data: text(`b2a ${i}`) })
				const ptA = await alice.repo.decryptMessage({ jid: BOB_JID, type: b2a.type, ciphertext: b2a.ciphertext })
				expect(ptA.toString()).toBe(`b2a ${i}`)
			}
		} finally {
			cleanup(alice)
			cleanup(bob)
		}
	}, 15000)

	it('survives a peer identity change on the hybrid decrypt path', async () => {
		const bob = await makePeer(BOB_JID, true)
		const carol = await makePeer(CAROL_JID, false)
		try {
			await carol.repo.injectE2ESession({ jid: BOB_JID, session: bob.bundle })
			const m1 = await carol.repo.encryptMessage({ jid: BOB_JID, data: text('before rotation') })
			expect(asText(await bob.repo.decryptMessage({ jid: CAROL_JID, type: m1.type, ciphertext: m1.ciphertext }))).toBe(
				'before rotation'
			)

			// Carol rotates her identity (new auth state, same JID). Her
			// fresh bundle fetch for Bob carries a different one-time
			// pre-key (key 1 was consumed by her first session), exactly
			// as a server-issued bundle would.
			const preKey2 = await bob.libsignal.keyhelper.generatePreKey(2)
			await bob.authState.keys.set({
				'pre-key': {
					'2': { private: Buffer.from(preKey2.keyPair.privKey), public: Buffer.from(preKey2.keyPair.pubKey) }
				}
			})
			const bobBundle2 = { ...bob.bundle, preKey: { keyId: 2, publicKey: Buffer.from(preKey2.keyPair.pubKey) } }
			const carol2 = await makePeer(CAROL_JID, false)
			try {
				await carol2.repo.injectE2ESession({ jid: BOB_JID, session: bobBundle2 })
				const m2 = await carol2.repo.encryptMessage({ jid: BOB_JID, data: text('after rotation') })
				expect(m2.type).toBe('pkmsg')
				expect(
					asText(await bob.repo.decryptMessage({ jid: CAROL_JID, type: m2.type, ciphertext: m2.ciphertext }))
				).toBe('after rotation')

				// Bob's store now trusts Carol's NEW identity, and Bob can reply
				const { [bob.repo.jidToSignalProtocolAddress(CAROL_JID)]: storedIdentity } = await bob.authState.keys.get(
					'identity-key',
					[bob.repo.jidToSignalProtocolAddress(CAROL_JID)]
				)
				expect(Buffer.from(storedIdentity!).equals(Buffer.from(carol2.bundle.identityKey))).toBe(true)

				const reply = await bob.repo.encryptMessage({ jid: CAROL_JID, data: text('welcome back') })
				expect(
					asText(await carol2.repo.decryptMessage({ jid: BOB_JID, type: reply.type, ciphertext: reply.ciphertext }))
				).toBe('welcome back')
			} finally {
				cleanup(carol2)
			}
		} finally {
			cleanup(carol)
			cleanup(bob)
		}
	})
})
