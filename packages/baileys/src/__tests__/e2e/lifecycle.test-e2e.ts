import { jest } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Agent } from 'node:https'
import P from 'pino'
import makeWASocket, {
	bindWaitForEvent,
	type ConnectionState,
	initAuthCreds,
	type SignalDataTypeMap,
	type SignalKeyStore
} from '../../index'
import { postQrToMockPhone } from './helpers/mock-phone'

jest.setTimeout(90_000)

const SOCKET_URL = process.env.SOCKET_URL ?? 'wss://127.0.0.1:8080/ws/chat'
const ADV_SECRET_KEY = process.env.ADV_SECRET_KEY ?? 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
/** Bartender's Noise root: SHA-256("mock_root_key"), as in helpers/test-client.ts */
const NOISE_ROOT_PUBLIC_KEY =
	process.env.NOISE_ROOT_PUBLIC_KEY ?? '705e3c5b8de052e7b646ffd569fe6f7984d3f24b45ed4b3a21ff715d303ecf73'

describe('socket lifecycle (autoConnect: false) against the mock server', () => {
	let suki: ReturnType<typeof makeWASocket> | undefined

	afterAll(async () => {
		await suki?.destroy()
	})

	test('one connect() pairs, survives the 515 restart, and the same socket reconnects after disconnect()', async () => {
		const records = new Map<string, unknown>()
		const keys: SignalKeyStore = {
			get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
				const values: Record<string, SignalDataTypeMap[T]> = {}
				for (const id of ids) {
					const value = records.get(`${type}:${id}`)
					if (value !== undefined) values[id] = value as SignalDataTypeMap[T]
				}

				return values
			},
			set(data) {
				for (const [type, entries] of Object.entries(data)) {
					for (const [id, value] of Object.entries(entries)) {
						const key = `${type}:${id}`
						if (value === null) records.delete(key)
						else records.set(key, value)
					}
				}
			}
		}
		const state = { creds: { ...initAuthCreds(), advSecretKey: ADV_SECRET_KEY }, keys }
		const agent = new Agent({ rejectUnauthorized: false })

		suki = makeWASocket({
			auth: state,
			autoConnect: false,
			waWebSocketUrl: SOCKET_URL,
			noiseCertificateRoot: { publicKey: Buffer.from(NOISE_ROOT_PUBLIC_KEY, 'hex') },
			pushName: `baileys-e2e-lifecycle-${randomUUID()}`,
			logger: P({ level: 'warn' }),
			agent,
			fetchAgent: agent
		})

		const updates: Partial<ConnectionState>[] = []
		let scanned = false
		suki.ev.on('connection.update', update => {
			updates.push(update)
			if (update.qr && !scanned) {
				scanned = true
				void postQrToMockPhone(SOCKET_URL, update.qr)
			}
		})

		expect(suki.status).toBe('idle')
		expect(suki.user).toBeUndefined()

		// QR, pairing, the server's restart request (515) and the login on the new connection
		await suki.connect()
		expect(suki.status).toBe('open')
		expect(suki.user?.id).toBeTruthy()
		const restarted = updates.find(
			u =>
				u.connection === 'close' &&
				(u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode === 515
		)
		expect(restarted?.lastDisconnect?.initiatedBy).toBe('server')

		await suki.disconnect()
		expect(suki.status).toBe('closed')
		expect(updates.at(-1)?.lastDisconnect?.initiatedBy).toBe('local')

		// same socket, same listeners, saved creds: logs straight back in
		await suki.connect()
		expect(suki.status).toBe('open')

		const echo = `lifecycle ${Date.now()}`
		const sent = await suki.sendMessage(suki.user!.id, { text: echo })
		expect(sent?.key.id).toBeTruthy()

		if (!state.creds.myAppStateKeyId) {
			await bindWaitForEvent(suki.ev, 'creds.update')(async update => !!update.myAppStateKeyId, 15_000)
		}

		await suki.updateProfileName('Rust app-state round trip')
		const { critical_block: appState } = await state.keys.get('app-state-sync-version', ['critical_block'])
		expect(appState?.version).toBeGreaterThan(1)
		expect(appState?.hash).toHaveLength(128)

		await suki.destroy()
		expect(suki.status).toBe('destroyed')
		await expect(suki.connect()).rejects.toThrow('destroyed')
	})
})
