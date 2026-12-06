import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'

/** Controllable fake: starts NOT open, so the waiter must actually wait. */
class ControllableFake extends AbstractSocketClient {
	private _open = false
	private _closed = false
	private _closing = false

	get isOpen() {
		return this._open
	}
	get isClosed() {
		return this._closed
	}
	get isClosing() {
		return this._closing
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {
		if (this._closed || this._closing) {
			return
		}

		this._closed = true
		// A real socket emits 'close' here. After `end()` stripped the
		// listeners, nobody is left to hear it.
		this.emit('close', new Error('closed by fake'))
	}
	simulateOpen() {
		this._open = true
		this.emit('open')
	}
	send(_data: Uint8Array | string, cb?: (err?: Error) => void) {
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
		decodeFrame: async (_data: Uint8Array, _onFrame: (frame: BinaryNode) => void) => {}
	})
}))

const hybridNoiseFlag = process.env.BAILEYS_HYBRID_NOISE
delete process.env.BAILEYS_HYBRID_NOISE

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: ControllableFake
}))

const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { makeSocket } = await import('../../Socket/socket')
const { makeSession } = await import('../TestUtils/session')

const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms))

afterAll(() => {
	if (hybridNoiseFlag === undefined) {
		delete process.env.BAILEYS_HYBRID_NOISE
	} else {
		process.env.BAILEYS_HYBRID_NOISE = hybridNoiseFlag
	}
})

describe('fix(socket): settle pending waiters when the socket ends', () => {
	it('settles a pending waitForSocketOpen after end() is called', async () => {
		const { state, clear } = await makeSession()
		const suki = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state })
		try {
			let settled: 'resolved' | 'rejected' | null = null
			const waiter = suki.waitForSocketOpen()
			waiter.then(
				() => {
					settled = 'resolved'
				},
				() => {
					settled = 'rejected'
				}
			)
			await settle(100)
			expect(settled).toBeNull()

			await suki.end(undefined)

			const deadline = Date.now() + 1000
			while (settled === null && Date.now() < deadline) {
				await settle(50)
			}

			// The waiter must settle once `end()` drains the pending
			// rejecters; a still-pending waiter means the drain is missing.
			expect(settled).not.toBeNull()
		} finally {
			await clear()
		}
	}, 10000)

	it('control: waiter settles when the socket opens without end()', async () => {
		const { state, clear } = await makeSession()
		const suki = makeSocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state })
		const ws = suki.ws as unknown as ControllableFake
		try {
			let settled = false
			const waiter = suki.waitForSocketOpen()
			waiter.then(
				() => {
					settled = true
				},
				() => {
					settled = true
				}
			)
			await settle(100)
			expect(settled).toBe(false)
			ws.simulateOpen()
			await settle(100)
			expect(settled).toBe(true)
		} finally {
			await suki.end(undefined)
			await clear()
		}
	}, 10000)
})
