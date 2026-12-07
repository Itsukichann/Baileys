import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects */
class FakeSocketClient extends AbstractSocketClient {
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
		decodeFrame: async (_data: Uint8Array, _onFrame: (frame: BinaryNode) => void) => {
			void _data
			void _onFrame
		}
	})
}))

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

// Same pin as frame-dispatch: hybrid noise selection is env-driven at
// socket creation; this suite exercises layer composition, not noise.
const hybridNoiseFlag = process.env.BAILEYS_HYBRID_NOISE
delete process.env.BAILEYS_HYBRID_NOISE

const { default: makeWASocket } = await import('../../Socket')
const { makeSession } = await import('../TestUtils/session')

afterAll(() => {
	if (hybridNoiseFlag === undefined) {
		delete process.env.BAILEYS_HYBRID_NOISE
	} else {
		process.env.BAILEYS_HYBRID_NOISE = hybridNoiseFlag
	}
})

describe('makeWASocket — user property', () => {
	it('stays live: reflects creds.me assigned after the socket was created', async () => {
		const { state, clear } = await makeSession()
		// Simulate the not-yet-paired state the layers are composed in:
		// `creds.me` is only assigned when the pair-success stanza lands,
		// which is after every layer has spread the base socket object.
		state.creds.me = undefined
		const suki = makeWASocket({ auth: state })
		try {
			expect(suki.user).toBeUndefined()

			state.creds.me = { id: '12345@s.whatsapp.net', name: 'Paired Later' }

			expect(suki.user).toEqual({ id: '12345@s.whatsapp.net', name: 'Paired Later' })
		} finally {
			await suki.end(undefined)
			await clear()
		}
	})
})
