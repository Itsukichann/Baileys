import KeyedDBImport from '@adiwajshing/keyed-db'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { proto } from '../../WAProto/index.js'
import { DEFAULT_CONNECTION_CONFIG } from '../Defaults'
import type {
	BaileysEventEmitter,
	Chat,
	ConnectionState,
	Contact,
	GroupMetadata,
	PresenceData,
	WAMessage,
	WAMessageCursor,
	WAMessageKey
} from '../Types'
import type { Label } from '../Types/Label'
import { type LabelAssociation, LabelAssociationType } from '../Types/LabelAssociation'
import { md5, toNumber, updateMessageWithReaction, updateMessageWithReceipt } from '../Utils'
import type { ILogger } from '../Utils/logger'
import { jidDecode, jidNormalizedUser } from '../WABinary'
import { makeOrderedDictionary, type OrderedDictionary } from './make-ordered-dictionary'
import { ObjectRepository } from './object-repository'

// The package ships CommonJS with the class on `exports.default`, so the
// default import is the exports object and the constructor lives on `.default`.
const KeyedDB = (KeyedDBImport as unknown as { default: typeof KeyedDBImport }).default

type KeyComparator<T> = {
	key: (value: T) => string
	compare: (a: string, b: string) => number
}

/** The socket surface the store reads profile pictures and group metadata from. */
export type InMemoryStoreSocket = {
	profilePictureUrl: (jid: string) => Promise<string | undefined>
	groupMetadata: (jid: string) => Promise<GroupMetadata>
}

export type InMemoryStoreConfig = {
	socket?: InMemoryStoreSocket
	chatKey?: KeyComparator<Chat>
	labelAssociationKey?: KeyComparator<LabelAssociation>
	logger?: ILogger
}

/** The shape `toJSON` serializes to and `fromJSON` reads back. */
export type InMemoryStoreJSON = {
	chats: Chat[]
	contacts: { [jid: string]: Contact }
	messages: { [jid: string]: WAMessage[] }
	labels: Label[]
	labelAssociations: LabelAssociation[]
}

export const waChatKey = (pin: boolean): KeyComparator<Chat> => ({
	key: c =>
		`${pin ? (c.pinned ? '1' : '0') : ''}${c.archived ? '0' : '1'}${c.conversationTimestamp ? c.conversationTimestamp.toString(16).padStart(8, '0') : ''}${c.id}`,
	compare: (k1, k2) => k2.localeCompare(k1)
})

export const waMessageID = (m: WAMessage) => m.key.id || ''

export const waLabelAssociationKey: KeyComparator<LabelAssociation> = {
	key: la => (la.type === LabelAssociationType.Chat ? la.chatId + la.labelId : la.chatId + la.messageId + la.labelId),
	compare: (k1, k2) => k2.localeCompare(k1)
}

const makeMessagesDictionary = () => makeOrderedDictionary(waMessageID)

export const makeInMemoryStore = (config: InMemoryStoreConfig) => {
	const socket = config.socket
	const chatKey = config.chatKey || waChatKey(true)
	const labelAssociationKey = config.labelAssociationKey || waLabelAssociationKey
	const logger = config.logger || DEFAULT_CONNECTION_CONFIG.logger.child({ stream: 'in-mem-store' })
	const chats = new KeyedDB(chatKey, c => c.id ?? '')
	const messages: { [jid: string]: OrderedDictionary<WAMessage> } = {}
	const contacts: { [jid: string]: Contact } = {}
	const groupMetadata: { [jid: string]: GroupMetadata } = {}
	const presences: { [id: string]: { [participant: string]: PresenceData } } = {}
	const state: ConnectionState = { connection: 'close' }
	const labels = new ObjectRepository<Label>()
	const labelAssociations = new KeyedDB(labelAssociationKey, labelAssociationKey.key)

	const assertMessageList = (jid: string) => {
		let list = messages[jid]
		if (!list) {
			list = makeMessagesDictionary()
			messages[jid] = list
		}

		return list
	}

	const contactsUpsert = (newContacts: Contact[]) => {
		const oldContacts = new Set(Object.keys(contacts))
		for (const contact of newContacts) {
			oldContacts.delete(contact.id)
			contacts[contact.id] = Object.assign(contacts[contact.id] || {}, contact)
		}

		return oldContacts
	}

	const labelsUpsert = (newLabels: Label[]) => {
		for (const label of newLabels) {
			labels.upsertById(label.id, label)
		}
	}

	/**
	 * binds to a BaileysEventEmitter.
	 * It listens to all events and constructs a state that you can query accurate data from.
	 * Eg. can use the store to fetch chats, contacts, messages etc.
	 * @param ev typically the event emitter from the socket connection
	 */
	const bind = (ev: BaileysEventEmitter) => {
		ev.on('connection.update', update => {
			Object.assign(state, update)
		})
		ev.on(
			'messaging-history.set',
			({ chats: newChats, contacts: newContacts, messages: newMessages, isLatest, syncType }) => {
				if (syncType === proto.HistorySync.HistorySyncType.ON_DEMAND) {
					return // FOR NOW,
					//TODO: HANDLE
				}

				if (isLatest) {
					chats.clear()
					for (const id in messages) {
						delete messages[id]
					}
				}

				const chatsAdded = chats.insertIfAbsent(...newChats).length
				logger.debug({ chatsAdded }, 'synced chats')
				const oldContacts = contactsUpsert(newContacts)
				if (isLatest) {
					for (const jid of oldContacts) {
						delete contacts[jid]
					}
				}

				logger.debug({ deletedContacts: isLatest ? oldContacts.size : 0, newContacts }, 'synced contacts')
				for (const msg of newMessages) {
					const jid = msg.key.remoteJid
					const list = assertMessageList(jid ?? '')
					list.upsert(msg, 'prepend')
				}

				logger.debug({ messages: newMessages.length }, 'synced messages')
			}
		)
		ev.on('contacts.upsert', contacts => {
			contactsUpsert(contacts)
		})
		ev.on('contacts.update', async updates => {
			for (const update of updates) {
				let contact: Contact | undefined
				if (update.id && contacts[update.id]) {
					contact = contacts[update.id]
				} else {
					// The picture-change notification carries the contact's hash in
					// place of its JID when the sender is not saved as a contact, so
					// the contact is found by matching that hash against the stored
					// JIDs. The digest is wrapped in a Buffer because the hash
					// helper here returns raw bytes, and the prefix compared is the
					// base64 encoding of those bytes.
					const contactHashes = await Promise.all(
						Object.keys(contacts).map(async contactId => {
							const user = jidDecode(contactId)?.user ?? ''
							const hash = Buffer.from(md5(Buffer.from(`${user}WA_ADD_NOTIF`, 'utf8')))
								.toString('base64')
								.slice(0, 3)
							return [contactId, hash] as const
						})
					)
					const match = contactHashes.find(([, hash]) => hash === update.id)
					contact = match ? contacts[match[0]] : undefined
				}

				if (!contact) {
					logger.debug({ update }, 'got update for non-existant contact')
					continue
				}

				const rest = { ...update }
				delete rest.id
				delete rest.imgUrl
				const storedContact = contacts[contact.id]
				if (storedContact) {
					Object.assign(storedContact, rest)
				}

				if (update.imgUrl === 'changed') {
					contact.imgUrl = socket ? await socket.profilePictureUrl(contact.id) : undefined
				} else if (update.imgUrl === 'removed') {
					delete contact.imgUrl
				}
			}
		})
		ev.on('chats.upsert', newChats => {
			chats.upsert(...newChats)
		})
		ev.on('chats.update', updates => {
			for (let update of updates) {
				const result = chats.update(update.id || '', chat => {
					if ((update.unreadCount ?? 0) > 0) {
						update = { ...update }
						update.unreadCount = (chat.unreadCount || 0) + (update.unreadCount ?? 0)
					}

					Object.assign(chat, update)
				})
				if (!result) {
					logger.debug({ update }, 'got update for non-existant chat')
				}
			}
		})
		ev.on('labels.edit', label => {
			if (label.deleted) {
				return labels.deleteById(label.id)
			}

			// WhatsApp can store only up to 20 labels
			if (labels.count() < 20) {
				return labels.upsertById(label.id, label)
			}

			logger.error('Labels count exceed')
		})
		ev.on('labels.association', ({ type, association }) => {
			switch (type) {
				case 'add':
					labelAssociations.upsert(association)
					break
				case 'remove':
					labelAssociations.delete(association)
					break
				default:
					logger.error({ type }, 'unknown label association operation type')
			}
		})
		ev.on('presence.update', ({ id, presences: update }) => {
			const chatPresences = presences[id] || {}
			presences[id] = chatPresences
			Object.assign(chatPresences, update)
		})
		ev.on('chats.delete', deletions => {
			for (const item of deletions) {
				if (chats.get(item)) {
					chats.deleteById(item)
				}
			}
		})
		ev.on('messages.upsert', ({ messages: newMessages, type }) => {
			switch (type) {
				case 'append':
				case 'notify':
					for (const msg of newMessages) {
						const jid = jidNormalizedUser(msg.key.remoteJid ?? undefined)
						const list = assertMessageList(jid)
						list.upsert(msg, 'append')
						if (type === 'notify' && !chats.get(jid)) {
							ev.emit('chats.upsert', [
								{
									id: jid,
									conversationTimestamp: toNumber(msg.messageTimestamp),
									unreadCount: 1
								}
							])
						}
					}

					break
			}
		})
		ev.on('messages.update', updates => {
			for (const { update, key } of updates) {
				const list = assertMessageList(jidNormalizedUser(key.remoteJid ?? undefined))
				if (update?.status) {
					const listStatus = list.get(key.id ?? '')?.status
					if (listStatus && (update?.status ?? 0) <= listStatus) {
						logger.debug({ update, storedStatus: listStatus }, 'status stored newer then update')
						delete update.status
						logger.debug({ update }, 'new update object')
					}
				}

				const result = list.updateAssign(key.id ?? '', update)
				if (!result) {
					logger.debug({ update }, 'got update for non-existent message')
				}
			}
		})
		ev.on('messages.delete', item => {
			if ('all' in item) {
				const list = messages[item.jid]
				list?.clear()
			} else {
				const jid = item.keys[0]?.remoteJid
				const list = jid ? messages[jid] : undefined
				if (list) {
					const idSet = new Set(item.keys.map(k => k.id))
					list.filter(m => !idSet.has(m.key.id))
				}
			}
		})
		ev.on('groups.update', updates => {
			for (const update of updates) {
				const id = update.id
				const metadata = id ? groupMetadata[id] : undefined
				if (metadata) {
					Object.assign(metadata, update)
				} else {
					logger.debug({ update }, 'got update for non-existant group metadata')
				}
			}
		})
		ev.on('group-participants.update', ({ id, participants, action }) => {
			const metadata = groupMetadata[id]
			if (metadata) {
				// Participants arrive as group participant objects in this tree,
				// so the ids they carry are used here.
				const participantIds = participants.map(participant => participant.id)
				switch (action) {
					case 'add':
						metadata.participants.push(
							...participantIds.map(participantId => ({ id: participantId, isAdmin: false, isSuperAdmin: false }))
						)
						break
					case 'demote':
					case 'promote':
						for (const participant of metadata.participants) {
							if (participantIds.includes(participant.id)) {
								participant.isAdmin = action === 'promote'
							}
						}

						break
					case 'remove':
						metadata.participants = metadata.participants.filter(p => !participantIds.includes(p.id))
						break
				}
			}
		})
		ev.on('message-receipt.update', updates => {
			for (const { key, receipt } of updates) {
				const obj = messages[key.remoteJid ?? '']
				const msg = obj?.get(key.id ?? '')
				if (msg) {
					updateMessageWithReceipt(msg, receipt)
				}
			}
		})
		ev.on('messages.reaction', reactions => {
			for (const { key, reaction } of reactions) {
				const obj = messages[key.remoteJid ?? '']
				const msg = obj?.get(key.id ?? '')
				if (msg) {
					updateMessageWithReaction(msg, reaction)
				}
			}
		})
	}

	const toJSON = () => ({
		chats,
		contacts,
		messages,
		labels,
		labelAssociations
	})

	const fromJSON = (json: InMemoryStoreJSON) => {
		chats.upsert(...json.chats)
		labelAssociations.upsert(...(json.labelAssociations || []))
		contactsUpsert(Object.values(json.contacts))
		labelsUpsert(Object.values(json.labels || []))
		for (const jid in json.messages) {
			const list = assertMessageList(jid)
			for (const msg of json.messages[jid] || []) {
				list.upsert(proto.WebMessageInfo.fromObject(msg) as WAMessage, 'append')
			}
		}
	}

	return {
		chats,
		contacts,
		messages,
		groupMetadata,
		state,
		presences,
		labels,
		labelAssociations,
		bind,
		/** loads messages from the store, if not found -- uses the legacy connection */
		loadMessages: async (jid: string, count: number, cursor?: WAMessageCursor) => {
			const list = assertMessageList(jid)
			const mode = !cursor || 'before' in cursor ? 'before' : 'after'
			const cursorKey = cursor ? ('before' in cursor ? cursor.before : cursor.after) : undefined
			const cursorValue = cursorKey ? list.get(cursorKey.id ?? '') : undefined
			let messages: WAMessage[]
			if (list && mode === 'before' && (!cursorKey || cursorValue)) {
				if (cursorValue) {
					const msgIdx = list.array.findIndex(m => m.key.id === cursorKey?.id)
					messages = list.array.slice(0, msgIdx)
				} else {
					messages = list.array
				}

				const diff = count - messages.length
				if (diff < 0) {
					messages = messages.slice(-count) // get the last X messages
				}
			} else {
				messages = []
			}

			return messages
		},
		/**
		 * Get all available labels for profile
		 *
		 * Keep in mind that the list is formed from predefined tags and tags
		 * that were "caught" during their editing.
		 */
		getLabels: () => {
			return labels
		},
		/**
		 * Get labels for chat
		 *
		 * @returns Label IDs
		 **/
		getChatLabels: (chatId: string) => {
			return labelAssociations.filter(la => la.chatId === chatId).all()
		},
		/**
		 * Get labels for message
		 *
		 * @returns Label IDs
		 **/
		getMessageLabels: (messageId: string) => {
			const associations = labelAssociations.filter(la => 'messageId' in la && la.messageId === messageId).all()
			return associations.map(({ labelId }) => labelId)
		},
		loadMessage: async (jid: string, id: string) => messages[jid]?.get(id),
		mostRecentMessage: async (jid: string) => {
			const message = messages[jid]?.array.slice(-1)[0]
			return message
		},
		fetchImageUrl: async (jid: string, suki?: InMemoryStoreSocket) => {
			const contact = contacts[jid]
			if (!contact) {
				return suki?.profilePictureUrl(jid)
			}

			if (typeof contact.imgUrl === 'undefined') {
				contact.imgUrl = await suki?.profilePictureUrl(jid)
			}

			return contact.imgUrl
		},
		fetchGroupMetadata: async (jid: string, suki?: InMemoryStoreSocket) => {
			if (!groupMetadata[jid]) {
				const metadata = await suki?.groupMetadata(jid)
				if (metadata) {
					groupMetadata[jid] = metadata
				}
			}

			return groupMetadata[jid]
		},
		fetchMessageReceipts: async ({ remoteJid, id }: WAMessageKey) => {
			const list = messages[remoteJid ?? '']
			const msg = list?.get(id ?? '')
			return msg?.userReceipt
		},
		toJSON,
		fromJSON,
		writeToFile: (path: string) => {
			writeFileSync(path, JSON.stringify(toJSON()))
		},
		readFromFile: (path: string) => {
			if (existsSync(path)) {
				logger.debug({ path }, 'reading from file')
				const jsonStr = readFileSync(path, { encoding: 'utf-8' })
				const json = JSON.parse(jsonStr) as InMemoryStoreJSON
				fromJSON(json)
			}
		}
	}
}

export type InMemoryStore = ReturnType<typeof makeInMemoryStore>
