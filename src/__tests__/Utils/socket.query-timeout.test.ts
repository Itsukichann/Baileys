import { Boom } from '@hapi/boom'
import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { ILogger } from '../../Utils/logger'
import type { BinaryNode } from '../../WABinary'

/**
 * Pins the `query()` timeout contract through the real socket plumbing:
 * a timed-out wait rejects with a typed `Boom` 408 instead of resolving
 * `undefined`, a second concurrent query with the same tag rejects 409,
 * and a duplicate response for the same tag logs a structured warning.
 *
 * The socket runs on the frame-dispatch fake client with the identity
 * noise handler, so outgoing frames are plain binary nodes and the sent
 * bytes decode directly with `decodeBinaryNode`.
 *
 * Note the two timeout races in `query()`: the outer `promiseTimeout`
 * is armed before `waitForMessage`'s own race, so a `query()` timeout
 * surfaces the outer race's plain `Timed Out` error. The `{ msgId,
 * timeoutMs }` enrichment lives in `waitForMessage` itself and is
 * pinned by calling it directly.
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

/** A stub logger that records every `warn` call for the duplicate-response test. */
const makeStubLogger = () => {
	const warnCalls: unknown[][] = []
	const warn = jest.fn((...args: unknown[]) => {
		warnCalls.push(args)
	})
	const logger: ILogger = {
		level: 'info',
		child: () => logger,
		trace: jest.fn(() => {}),
		debug: jest.fn(() => {}),
		info: jest.fn(() => {}),
		warn,
		error: jest.fn(() => {})
	}
	return { logger, warnCalls }
}

const setup = async () => {
	const { state, clear } = await makeSession()
	const { logger, warnCalls } = makeStubLogger()
	const suki = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, logger })
	const ws = suki.ws as unknown as FakeSocketClient
	return {
		suki,
		ws,
		warnCalls,
		teardown: async () => {
			await suki.end(undefined)
			await clear()
		}
	}
}

/** Wait until the socket has sent at least one frame, well inside the 25 ms query budget. */
const waitForSend = async (ws: FakeSocketClient) => {
	const deadline = Date.now() + 20
	while (ws.sent.length === 0 && Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, 1))
	}

	expect(ws.sent.length).toBeGreaterThan(0)
}

/** Decode the first sent frame and return its id, failing loudly when it carries none. */
const sentId = async (ws: FakeSocketClient) => {
	const [sent] = await Promise.all(ws.sent.map(frame => decodeBinaryNode(Buffer.from(frame))))
	const msgId = sent?.attrs.id
	expect(msgId).toBeTruthy()
	if (!msgId) {
		throw new Error('sent frame carried no id')
	}

	return msgId
}

describe('socket query — timeout behavior (M9)', () => {
	it('a timed-out wait rejects with the msgId and timeoutMs in the error data', async () => {
		const { suki, ws, teardown } = await setup()
		try {
			// The enrichment lives in waitForMessage: pin it directly (see
			// the file header for why query() cannot surface it).
			const msgId = 'timeout-pin-1'
			try {
				await suki.waitForMessage(msgId, 25)
				throw new Error('expected waitForMessage to reject')
			} catch (err) {
				expect(err).toBeInstanceOf(Boom)
				const boom = err as Boom
				expect(boom.output.statusCode).toBe(408)
				expect(boom.data).toEqual({ msgId, timeoutMs: 25 })
			}

			// Through query() the same timeout still surfaces as a Boom 408.
			const node: BinaryNode = { tag: 'iq', attrs: { type: 'get', xmlns: 'test' }, content: [] }
			const pending = suki.query(node, 25)
			pending.catch(() => {})
			await waitForSend(ws)
			const queryErr = await pending.catch(err => err)
			expect(queryErr).toBeInstanceOf(Boom)
			expect((queryErr as Boom).output.statusCode).toBe(408)
		} finally {
			await teardown()
		}
	})

	it('a response emitted for the sent tag resolves the query with the node', async () => {
		const { suki, ws, teardown } = await setup()
		try {
			const node: BinaryNode = { tag: 'iq', attrs: { type: 'get', xmlns: 'test' }, content: [] }
			const pending = suki.query(node, 25)
			pending.catch(() => {})
			await waitForSend(ws)
			const msgId = await sentId(ws)
			const resultNode: BinaryNode = { tag: 'iq', attrs: { id: msgId, type: 'result' }, content: [] }
			ws.emit(`TAG:${msgId}`, resultNode)
			await expect(pending).resolves.toBe(resultNode)
		} finally {
			await teardown()
		}
	})

	it('a second concurrent query with the same tag rejects with a duplicate-tag 409', async () => {
		const { suki, ws, teardown } = await setup()
		try {
			const msgId = 'dup-tag-1'
			const firstNode: BinaryNode = { tag: 'iq', attrs: { id: msgId, type: 'get', xmlns: 'test' }, content: [] }
			const secondNode: BinaryNode = { tag: 'iq', attrs: { id: msgId, type: 'get', xmlns: 'test' }, content: [] }
			const first = suki.query(firstNode, 25)
			first.catch(() => {})
			const second = suki.query(secondNode, 25)
			const secondErr = await second.catch(err => err)
			expect(secondErr).toBeInstanceOf(Boom)
			expect((secondErr as Boom).output.statusCode).toBe(409)
			expect((secondErr as Boom).data).toEqual({ msgId })
			await waitForSend(ws)
			const resultNode: BinaryNode = { tag: 'iq', attrs: { id: msgId, type: 'result' }, content: [] }
			ws.emit(`TAG:${msgId}`, resultNode)
			await expect(first).resolves.toBe(resultNode)
		} finally {
			await teardown()
		}
	})

	it('a duplicate response for the same tag logs a structured warning', async () => {
		const { suki, ws, warnCalls, teardown } = await setup()
		try {
			const node: BinaryNode = { tag: 'iq', attrs: { type: 'get', xmlns: 'test' }, content: [] }
			const pending = suki.query(node, 25)
			pending.catch(() => {})
			await waitForSend(ws)
			const msgId = await sentId(ws)
			const firstNode: BinaryNode = { tag: 'iq', attrs: { id: msgId, type: 'result' }, content: [] }
			const secondNode: BinaryNode = { tag: 'iq', attrs: { id: msgId, type: 'result' }, content: [] }
			// Both emits land synchronously, before waitForMessage's
			// finally cleanup removes the TAG listener: the second emit
			// is the duplicate the warning pins.
			ws.emit(`TAG:${msgId}`, firstNode)
			ws.emit(`TAG:${msgId}`, secondNode)
			await expect(pending).resolves.toBe(firstNode)
			expect(warnCalls).toContainEqual([
				{ msgId },
				'duplicate response for in-flight query tag (later response dropped)'
			])
		} finally {
			await teardown()
		}
	})
})
