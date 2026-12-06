import { EventEmitter } from 'events'
import { type InMemoryStoreSocket, makeInMemoryStore } from '../../Store/make-in-memory-store'
import type { BaileysEventEmitter } from '../../Types'
import type { GroupMetadata } from '../../Types/GroupMetadata'
import type { ILogger } from '../../Utils/logger'

const makeTestLogger = (): ILogger =>
	({
		level: 'silent',
		child: () => makeTestLogger(),
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		fatal: () => {}
	}) as unknown as ILogger

const flush = async () => {
	await new Promise(resolve => setTimeout(resolve, 50))
}

const setup = (socket?: InMemoryStoreSocket) => {
	const ev = new EventEmitter() as unknown as BaileysEventEmitter
	const store = makeInMemoryStore({ logger: makeTestLogger(), socket })
	store.bind(ev)
	return { ev, store }
}

describe('contacts.update merges payloads and skips unknown contacts', () => {
	it('merges notify/verifiedName from the exact chats.ts:1280 payload, pre-existing fields survive', async () => {
		const { ev, store } = setup()
		const jid = '123@s.whatsapp.net'
		ev.emit('contacts.upsert', [{ id: jid, name: 'Old' }])
		// Exact payload shape emitted by src/Socket/chats.ts:1280:
		// { id: jid, notify: msg.pushName, verifiedName: msg.verifiedBizName! }
		ev.emit('contacts.update', [{ id: jid, notify: 'NewPushName', verifiedName: 'Biz' }])
		await flush()
		expect(store.contacts[jid]?.notify).toBe('NewPushName')
		expect(store.contacts[jid]?.verifiedName).toBe('Biz')
		expect(store.contacts[jid]?.name).toBe('Old')
	})

	it('merges other non-imgUrl fields (name/status) from a contacts.update payload', async () => {
		const { ev, store } = setup()
		const jid = '124@s.whatsapp.net'
		ev.emit('contacts.upsert', [{ id: jid, name: 'Old', status: 'old-status' }])
		ev.emit('contacts.update', [{ id: jid, name: 'Renamed', status: 'new-status' }])
		await flush()
		expect(store.contacts[jid]?.name).toBe('Renamed')
		expect(store.contacts[jid]?.status).toBe('new-status')
	})

	it('batch: unknown contact first still applies a later known-contact update', async () => {
		const { ev, store } = setup()
		const jidA = '125@s.whatsapp.net'
		const jidB = '126@s.whatsapp.net'
		const unknown = '9999999999@s.whatsapp.net'
		ev.emit('contacts.upsert', [
			{ id: jidA, name: 'A', imgUrl: 'https://example.invalid/a.jpg' },
			{ id: jidB, name: 'B', imgUrl: 'https://example.invalid/b.jpg' }
		])
		// imgUrl:'removed' is the only observable non-merge effect of a
		// known-contact update, so it is the probe for "was this update reached".
		ev.emit('contacts.update', [
			{ id: unknown, imgUrl: 'removed' },
			{ id: jidA, imgUrl: 'removed' }
		])
		await flush()
		expect(store.contacts[jidA]?.imgUrl).toBeUndefined()
		// Control: same two updates, known contact first.
		ev.emit('contacts.update', [
			{ id: jidB, imgUrl: 'removed' },
			{ id: unknown, imgUrl: 'removed' }
		])
		await flush()
		expect(store.contacts[jidB]?.imgUrl).toBeUndefined()
	})

	it('imgUrl changed resolves via socket.profilePictureUrl', async () => {
		const profilePictureCalls: string[] = []
		const profilePictureUrl = async (jid: string) => {
			profilePictureCalls.push(jid)
			return 'https://example.invalid/new-pic.jpg'
		}

		const socket: InMemoryStoreSocket = {
			profilePictureUrl,
			groupMetadata: async (): Promise<GroupMetadata> => {
				throw new Error('unexpected groupMetadata call')
			}
		}
		const { ev, store } = setup(socket)
		const jid = '127@s.whatsapp.net'
		ev.emit('contacts.upsert', [{ id: jid, name: 'Pic' }])
		ev.emit('contacts.update', [{ id: jid, imgUrl: 'changed' }])
		await flush()
		expect(profilePictureCalls).toEqual([jid])
		expect(store.contacts[jid]?.imgUrl).toBe('https://example.invalid/new-pic.jpg')
	})

	it('imgUrl removed deletes imgUrl', async () => {
		const { ev, store } = setup()
		const jid = '128@s.whatsapp.net'
		ev.emit('contacts.upsert', [{ id: jid, name: 'Pic', imgUrl: 'https://example.invalid/old.jpg' }])
		ev.emit('contacts.update', [{ id: jid, imgUrl: 'removed' }])
		await flush()
		expect(store.contacts[jid]?.imgUrl).toBeUndefined()
		expect(store.contacts[jid]?.name).toBe('Pic')
	})

	it('imgUrl changed combined with notify: imgUrl side effect applies and notify is merged', async () => {
		const socket: InMemoryStoreSocket = {
			profilePictureUrl: async () => 'https://example.invalid/new-pic.jpg',
			groupMetadata: async (): Promise<GroupMetadata> => {
				throw new Error('unexpected groupMetadata call')
			}
		}
		const { ev, store } = setup(socket)
		const jid = '129@s.whatsapp.net'
		ev.emit('contacts.upsert', [{ id: jid, name: 'Combo' }])
		ev.emit('contacts.update', [{ id: jid, notify: 'NewPushName', imgUrl: 'changed' }])
		await flush()
		expect(store.contacts[jid]?.imgUrl).toBe('https://example.invalid/new-pic.jpg')
		expect(store.contacts[jid]?.notify).toBe('NewPushName')
	})
})
