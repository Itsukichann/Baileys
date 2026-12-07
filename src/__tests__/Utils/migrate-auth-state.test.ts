import { randomBytes } from 'crypto'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { BufferJSON } from '../../Utils/generics'
import { migrateAuthState } from '../../Utils/migrate-auth-state'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'
import { useSqliteAuthState } from '../../Utils/use-sqlite-auth-state'

const asJson = (value: unknown) => JSON.stringify(value, BufferJSON.replacer)

describe('migrateAuthState (multi-file -> sqlite)', () => {
	let dir: string
	let folder: string
	let dbPath: string

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'baileys-migrate-auth-'))
		folder = join(dir, 'auth_info')
		dbPath = join(dir, 'auth.db')
	})

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	const seedSource = async () => {
		const source = await useMultiFileAuthState(folder)
		source.state.creds.me = { id: '5511999999999@s.whatsapp.net', name: 'Test' }
		await source.saveCreds()
		await source.state.keys.set({
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			'pre-key': { '1': { keyId: 1, public: randomBytes(32) } as any, '2': { keyId: 2 } as any },
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			session: { '5511888888888@s.whatsapp.net': randomBytes(48) as any },
			// a sender-key id exercises the filename decode (`::` is mangled to `--` on disk)
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			'sender-key': { '120207123456789@g.us::5511999999999.0': randomBytes(40) as any }
		})
		return source.state
	}

	it('copies creds and every key with an identical id set', async () => {
		const from = await seedSource()
		const dest = await useSqliteAuthState({ dbPath })

		const result = await migrateAuthState({ from, to: dest.state })
		expect(result.verified).toBe(true)
		expect(result.creds.copied).toBe(true)
		expect(result.counts['pre-key']).toBe(2)
		expect(result.counts['session']).toBe(1)
		expect(result.counts['sender-key']).toBe(1)

		expect(asJson(dest.state.creds)).toBe(asJson(from.creds))

		for (const [type, ids] of [
			['pre-key', ['1', '2']],
			['session', ['5511888888888@s.whatsapp.net']],
			['sender-key', ['120207123456789@g.us::5511999999999.0']]
		] as const) {
			const expected = await from.keys.get(type, [...ids])
			const actual = await dest.state.keys.get(type, [...ids])
			expect(asJson(actual)).toBe(asJson(expected))
		}

		dest.close()
	})

	it('resumes safely: a second run copies nothing and leaves data intact', async () => {
		const from = await seedSource()
		const dest = await useSqliteAuthState({ dbPath })

		await migrateAuthState({ from, to: dest.state })
		const before = asJson(await dest.state.keys.get('pre-key', ['1', '2']))

		const second = await migrateAuthState({ from, to: dest.state })
		expect(second.verified).toBe(true)
		// creds are re-assigned onto the destination object on every run
		// (idempotent — same values); skipExisting applies to key records,
		// which must not be copied again.
		expect(second.counts['pre-key'] ?? 0).toBe(0)
		expect(second.counts['session'] ?? 0).toBe(0)
		expect(second.counts['sender-key'] ?? 0).toBe(0)

		expect(asJson(await dest.state.keys.get('pre-key', ['1', '2']))).toBe(before)
		dest.close()
	})
})
