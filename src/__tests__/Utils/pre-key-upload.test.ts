import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { ILogger } from '../../Utils/logger'
import type { BinaryNode } from '../../WABinary'

/**
 * Pins the `uploadPreKeys` sequencing contract through the real socket
 * plumbing: keys are generated once, the same node is retried on
 * failure, and `firstUnuploadedPreKeyId` advances only after the
 * server confirms the upload. The assertions read the `creds.update`
 * emissions — allocation updates (`nextPreKeyId`) and commit updates
 * (`firstUnuploadedPreKeyId`) separately — never the creds object
 * itself, which no listener advances in this test.
 *
 * The socket runs on the frame-dispatch fake client with the identity
 * noise handler, so outgoing frames are plain binary nodes and the
 * sent bytes decode directly with `decodeBinaryNode`. Responses are
 * injected by emitting the decoded tag on the fake client.
 */

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Utils/noise-handler', () => ({
	verifyNoiseCertificateChain: () => {},
	makeNoiseHandler: () => ({
		encodeFrame: (data: Uint8Array) => data,
		encrypt: (data: Uint8Array) => data,
		processHandshake: async () => new Uint8Array(),
		finishInit: async () => {},
		decodeFrame: async () => {}
	})
}))

// The hybrid noise selection is env-driven at socket creation, so pin
// it off for this suite: with BAILEYS_HYBRID_NOISE=1 the socket would
// (correctly) prefer the real Rust-backed handler and the fake would
// never see a frame.
const hybridNoiseFlag = process.env.BAILEYS_HYBRID_NOISE
delete process.env.BAILEYS_HYBRID_NOISE

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeSocket } = await import('../../Socket/socket')
const { decodeBinaryNode } = await import('../../WABinary')
const { makeSession } = await import('../TestUtils/session')

afterAll(() => {
	if (hybridNoiseFlag === undefined) {
		delete process.env.BAILEYS_HYBRID_NOISE
	} else {
		process.env.BAILEYS_HYBRID_NOISE = hybridNoiseFlag
	}
})

/** A stub logger that stays silent: retries log an error on every failed attempt. */
const makeStubLogger = () => {
	const logger: ILogger = {
		level: 'info',
		child: () => logger,
		trace: jest.fn(() => {}),
		debug: jest.fn(() => {}),
		info: jest.fn(() => {}),
		warn: jest.fn(() => {}),
		error: jest.fn(() => {})
	}
	return logger
}

const setup = async () => {
	const { state, clear } = await makeSession()
	const suki = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, logger: makeStubLogger() })
	const ws = suki.ws as unknown as FakeSocketClient
	const allocUpdates: number[] = []
	const commitUpdates: number[] = []
	suki.ev.on('creds.update', update => {
		if (update.nextPreKeyId !== undefined) {
			allocUpdates.push(update.nextPreKeyId)
		}

		if (update.firstUnuploadedPreKeyId !== undefined) {
			commitUpdates.push(update.firstUnuploadedPreKeyId)
		}
	})

	let answered = 0
	/** Answer the next frame the socket sends, returning the node id it carried. */
	const answerNext = async (kind: 'error' | 'success') => {
		const deadline = Date.now() + 10000
		while (ws.sent.length <= answered && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 5))
		}

		const frame = ws.sent[answered]
		expect(frame).toBeTruthy()
		if (!frame) {
			throw new Error('no sent frame to answer')
		}

		answered++
		const node = await decodeBinaryNode(Buffer.from(frame))
		const msgId = node.attrs.id
		expect(msgId).toBeTruthy()
		if (!msgId) {
			throw new Error('sent frame carried no id')
		}

		const content: BinaryNode[] = []
		if (kind === 'error') {
			content.push({ tag: 'error', attrs: { code: '500', text: 'injected failure' } })
		}

		const response: BinaryNode = { tag: 'iq', attrs: { id: msgId, type: 'result' }, content }
		ws.emit(`TAG:${msgId}`, response)

		return msgId
	}

	return {
		suki,
		answerNext,
		allocUpdates,
		commitUpdates,
		teardown: async () => {
			await suki.end(undefined)
			await clear()
		}
	}
}

describe('uploadPreKeys — id advancement gated on upload success (M2)', () => {
	it('rejects after consecutive failures with one allocation and no commit', async () => {
		const { suki, answerNext, allocUpdates, commitUpdates, teardown } = await setup()
		try {
			const count = 3
			const beforeNext = suki.authState.creds.nextPreKeyId
			const beforeFirst = suki.authState.creds.firstUnuploadedPreKeyId
			const pending = suki.uploadPreKeys(count)
			pending.catch(() => {})
			const ids: string[] = []
			for (let attempt = 0; attempt < 4; attempt++) {
				ids.push(await answerNext('error'))
			}

			let thrown: unknown
			try {
				await pending
			} catch (err) {
				thrown = err
			}

			expect(thrown).toBeInstanceOf(Boom)
			expect((thrown as Boom).message).toContain('injected failure')
			expect((thrown as Boom).data).toBe(500)
			expect(ids[0]).toBeTruthy()
			expect(new Set(ids).size).toBe(1)
			expect(ids).toHaveLength(4)
			expect(allocUpdates).toEqual([beforeNext + count])
			expect(commitUpdates).toEqual([])
		} finally {
			await teardown()
		}
	}, 20_000)

	it('advances ids by exactly one batch when a retry succeeds', async () => {
		const { suki, answerNext, allocUpdates, commitUpdates, teardown } = await setup()
		try {
			const count = 3
			const beforeNext = suki.authState.creds.nextPreKeyId
			const beforeFirst = suki.authState.creds.firstUnuploadedPreKeyId
			const pending = suki.uploadPreKeys(count)
			pending.catch(() => {})
			const firstId = await answerNext('error')
			const secondId = await answerNext('success')
			await expect(pending).resolves.toBeUndefined()
			expect(firstId).toBeTruthy()
			expect(secondId).toBe(firstId)
			expect(allocUpdates).toEqual([beforeNext + count])
			expect(commitUpdates).toEqual([beforeFirst + count])
		} finally {
			await teardown()
		}
	})

	it.todo(
		'a timed-out upload is cancelled, not allowed to continue in the background — Stage 2 rewrites uploadPreKeys with AbortSignal threading; the integration assertion lands in socket.ts unit tests at that stage'
	)
})
