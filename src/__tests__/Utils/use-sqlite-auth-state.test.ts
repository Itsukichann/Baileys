import { randomBytes } from 'crypto'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { BufferJSON } from '../../Utils/generics'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'

const asJson = (value: unknown) => JSON.stringify(value, BufferJSON.replacer)

describe('useSqliteAuthState', () => {
	let dir: string
	let dbPath: string

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'baileys-sqlite-auth-'))
		dbPath = join(dir, 'auth.db')
	})

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	it('round-trips creds through save and reload from the same file', async () => {
		const first = await useSqliteAuthState({ dbPath })
		Object.assign(first.state.creds, { registrationId: 4242 })
		first.state.creds.me = { id: '5511999999999@s.whatsapp.net', name: 'Test' }
		await first.saveCreds()
		const saved = asJson(first.state.creds)
		first.close()

		const second = await useSqliteAuthState({ dbPath })
		expect(asJson(second.state.creds)).toBe(saved)
		expect(second.state.creds.registrationId).toBe(4242)
		second.close()
	})

	it('sets, gets and deletes keys, with null meaning delete', async () => {
		const { state, close } = await useSqliteAuthState({ dbPath })
		const sessionValue = randomBytes(64)
		await state.keys.set({
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			session: { '5511999999999@s.whatsapp.net': sessionValue as any },
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			'pre-key': { '1': { keyId: 1, public: randomBytes(32) } as any }
		})

		const sessions = await state.keys.get('session', ['5511999999999@s.whatsapp.net'])
		expect(Buffer.from(sessions['5511999999999@s.whatsapp.net'] as unknown as Uint8Array).equals(sessionValue)).toBe(
			true
		)

		await state.keys.set({
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			'pre-key': { '1': null as any }
		})
		expect(await state.keys.get('pre-key', ['1'])).toEqual({})
		close()
	})

	it('a second instance over the same database sees the first instance data', async () => {
		const first = await useSqliteAuthState({ dbPath })
		await first.state.keys.set({
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			'app-state-sync-version': { critical_block: 7 as any }
		})
		first.close()

		const second = await useSqliteAuthState({ dbPath })
		const versions = await second.state.keys.get('app-state-sync-version', ['critical_block'])
		expect(versions['critical_block']).toBe(7)
		second.close()
	})

	it('lists ids and records for migration', async () => {
		const { state, close } = await useSqliteAuthState({ dbPath })
		await state.keys.set({
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			'pre-key': { '1': { keyId: 1 } as any, '2': { keyId: 2 } as any }
		})

		const ids: string[] = []
		for await (const id of state.keys.listIds!('pre-key')) {
			ids.push(id)
		}

		expect(ids.sort()).toEqual(['1', '2'])

		const entries: string[] = []
		for await (const [id] of state.keys.list!('pre-key')) {
			entries.push(id)
		}

		expect(entries.sort()).toEqual(['1', '2'])
		close()
	})
})
