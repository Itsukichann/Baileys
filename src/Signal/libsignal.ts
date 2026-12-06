// @ts-ignore
import * as libsignal from 'libsignal'
// @ts-ignore
import { PreKeyWhisperMessage } from 'libsignal/src/protobufs'
import { LRUCache } from 'lru-cache'
import {
	createSignalHybridCore,
	type HybridSignalCore,
	isHybridEnabled,
	type SignalAddressInput
} from '../Hybrid/bridge'
import type {
	LIDMapping,
	RecordRef,
	SignalAuthState,
	SignalKeyStoreWithRecordTransaction,
	SignalKeyStoreWithTransaction
} from '../Types'
import type { SignalRepositoryWithLIDStore } from '../Types/Signal'
import { generateSignalPubKey } from '../Utils'
import { BufferJSON } from '../Utils/generics'
import type { ILogger } from '../Utils/logger'
import {
	isHostedLidUser,
	isHostedPnUser,
	isLidUser,
	isPnUser,
	jidDecode,
	jidEncode,
	transferDevice,
	WAJIDDomains
} from '../WABinary'
import type { SenderKeyStore } from './Group/group_cipher'
import { SenderKeyName } from './Group/sender-key-name'
import { SenderKeyRecord } from './Group/sender-key-record'
import { GroupCipher, GroupSessionBuilder, SenderKeyDistributionMessage } from './Group'
import { LIDMappingStore } from './lid-mapping'

/**
 * libsignal 6.0.0 passes whole session entries to console.info/console.warn when sessions
 * open and close. Its SessionEntry only redacts through a plain inspect() method, which
 * Node no longer calls, so the root, chain and private ratchet keys end up on stdout.
 * libsignal 6.0.1 fixes this; redact here too so installs still on 6.0.0 are covered.
 */
const redactLibsignalSessionEntries = () => {
	const inspectSymbol = Symbol.for('nodejs.util.inspect.custom')
	let entryPrototype: object | null | undefined
	try {
		entryPrototype = Object.getPrototypeOf((libsignal.SessionRecord as any).createEntry())
	} catch {
		// a libsignal without createEntry has its own logging; nothing to patch
		return
	}

	if (entryPrototype && !Object.prototype.hasOwnProperty.call(entryPrototype, inspectSymbol)) {
		Object.defineProperty(entryPrototype, inspectSymbol, {
			value(this: { toString(): string }) {
				return this.toString()
			},
			configurable: true,
			writable: true
		})
	}
}

redactLibsignalSessionEntries()

/** group (`123-456@g.us`, `120363...@g.us`) and broadcast (`status@broadcast`, `123@broadcast`) JIDs */
const SENDER_KEY_GROUP_ID = /^(?:\d+(?:-\d+)?@g\.us|(?:status|\d+)@broadcast)$/

/** Extract identity key from PreKeyWhisperMessage for identity change detection */
function extractIdentityFromPkmsg(ciphertext: Uint8Array): Uint8Array | undefined {
	try {
		if (!ciphertext || ciphertext.length < 2) {
			return undefined
		}

		// Version byte check (version 3)
		const version = ciphertext[0]!
		if ((version & 0xf) !== 3) {
			return undefined
		}

		// Parse protobuf (skip version byte)
		const preKeyProto = PreKeyWhisperMessage.decode(ciphertext.slice(1))
		if (preKeyProto.identityKey?.length === 33) {
			return new Uint8Array(preKeyProto.identityKey)
		}

		return undefined
	} catch {
		return undefined
	}
}

export function makeLibSignalRepository(
	auth: SignalAuthState,
	logger: ILogger,
	pnToLIDFunc?: (jids: string[]) => Promise<LIDMapping[] | undefined>
): SignalRepositoryWithLIDStore {
	const lidMapping = new LIDMappingStore(auth.keys as SignalKeyStoreWithTransaction, logger, pnToLIDFunc)

	// Shared function to resolve PN signal address to LID if mapping exists
	const resolveLIDSignalAddress = async (id: string): Promise<string> => {
		if (id.includes('.')) {
			const [deviceId, device] = id.split('.')
			const [user, domainType_] = deviceId!.split('_')
			const domainType = parseInt(domainType_ || '0')

			if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID) return id

			const pnJid = `${user!}${device !== '0' ? `:${device}` : ''}@${domainType === WAJIDDomains.HOSTED ? 'hosted' : 's.whatsapp.net'}`

			const lidForPN = await lidMapping.getLIDForPN(pnJid)
			if (lidForPN) {
				const lidAddr = jidToSignalProtocolAddress(lidForPN)
				return lidAddr.toString()
			}
		}

		return id
	}

	const storage = signalStorage(auth, resolveLIDSignalAddress)

	/**
	 * Build a per-call `signalStorage` instance whose resolver returns
	 * `wireJid` for `rawAddr` (and falls through to the standard `lidMapping`
	 * lookup for any other id libsignal might pass — e.g. the participant
	 * field on a sender-key operation, which is not the one we pre-resolved).
	 *
	 * This is what closes the TOCTOU on resolved-address divergence: the
	 * outer transactWith locks on `wireJid`, and every storage call libsignal
	 * makes inside that scope uses the SAME `wireJid` for the row it
	 * reads/writes — no independent re-resolution that could land on a
	 * different row if the mapping changed mid-flight.
	 * (Our signalStorage already takes the resolver as a parameter, so
	 * pinning needs no signature change.)
	 */
	const pinResolutionForStorage = (rawAddr: string, wireJid: string) =>
		signalStorage(auth, async (id: string) => {
			if (id === rawAddr) return wireJid
			return resolveLIDSignalAddress(id)
		})

	// Baileys' `addTransactionCapability` returns a store with `transactWith`
	// implemented; narrow to the record-transaction variant so the internal
	// call sites don't have to null-check the (publicly optional) method.
	const parsedKeys = auth.keys as SignalKeyStoreWithRecordTransaction
	const migratedSessionCache = new LRUCache<string, true>({
		ttl: 3 * 24 * 60 * 60 * 1000, // 7 days
		ttlAutopurge: true,
		updateAgeOnGet: true
	})

	const ensureSenderKeyAndCreateSkdm = async (group: string, meId: string) => {
		const senderName = jidToSignalSenderKeyName(group, meId)
		const senderNameStr = senderName.toString()
		const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr])
		if (!senderKey) {
			await storage.storeSenderKey(senderName, new SenderKeyRecord())
		}

		const skdm = await new GroupSessionBuilder(storage).create(senderName)
		return { senderName, skdm }
	}

	const repository: SignalRepositoryWithLIDStore = {
		decryptGroupMessage({ group, authorJid, msg }) {
			const senderName = jidToSignalSenderKeyName(group, authorJid)
			const cipher = new GroupCipher(storage, senderName)

			return parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderName.toString() }] }, async () => {
				return cipher.decrypt(msg)
			})
		},
		async processSenderKeyDistributionMessage({ item, authorJid }) {
			const builder = new GroupSessionBuilder(storage)
			if (!item.groupId) {
				throw new Error('Group ID is required for sender key distribution message')
			}

			// groupId comes from the sender and becomes part of a key store id (a file name in
			// useMultiFileAuthState), so only accept well-formed group and broadcast JIDs
			if (!SENDER_KEY_GROUP_ID.test(item.groupId)) {
				throw new Error('Invalid group ID in sender key distribution message')
			}

			const senderName = jidToSignalSenderKeyName(item.groupId, authorJid)

			const senderMsg = new SenderKeyDistributionMessage(
				null,
				null,
				null,
				null,
				item.axolotlSenderKeyDistributionMessage
			)
			const senderNameStr = senderName.toString()

			// The "ensure a SenderKeyRecord exists" check runs INSIDE the
			// per-record transactWith below. The previous pre-lock get + write
			// here was both redundant and unsafe: a concurrent writer could
			// commit a populated record between our pre-lock read and our
			// pre-lock write, which our write would then clobber with an
			// empty record (upstream a969df4).
			return parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderNameStr }] }, async () => {
				const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr])
				if (!senderKey) {
					await storage.storeSenderKey(senderName, new SenderKeyRecord())
				}

				await builder.process(senderName, senderMsg)
			})
		},
		async decryptMessage({ jid, type, ciphertext }) {
			const addr = jidToSignalProtocolAddress(jid)
			const addrStr = addr.toString()

			// Pre-resolve the wire id ONCE, then thread it through libsignal's
			// internal storage calls via a pinned `signalStorage` instance.
			// Without pinning, `storage.loadSession`/`storeSession`/`saveIdentity`
			// each independently re-resolve via `lidMapping` — if a mapping
			// change lands between our pre-resolve (for the lock) and any of
			// those internal calls, the actual row hit can drift away from
			// the locked record. Pinning makes the entire operation use
			// `wireJid` everywhere `addrStr` would appear.
			const wireJid = await resolveLIDSignalAddress(addrStr)
			const pinnedStorage = pinResolutionForStorage(addrStr, wireJid)
			const session = new libsignal.SessionCipher(pinnedStorage, addr)

			// The pkmsg identity-key save runs INSIDE the per-jid transaction
			// scope, sharing the session+identity-key locks with the decrypt
			// itself. Previously the save happened before the transaction was
			// opened, so a concurrent send for the same jid could load the stale
			// session under its own lock and then commit it back over the
			// cleared one.
			const records: RecordRef[] = [{ type: 'session', id: wireJid }]
			if (type === 'pkmsg') {
				records.push({ type: 'identity-key', id: wireJid })
			}

			async function doDecrypt() {
				let result: Buffer
				switch (type) {
					case 'pkmsg':
						result = await session.decryptPreKeyWhisperMessage(ciphertext)
						break
					case 'msg':
						result = await session.decryptWhisperMessage(ciphertext)
						break
				}

				return result
			}

			return parsedKeys.transactWith({ records }, async () => {
				if (type === 'pkmsg') {
					const identityKey = extractIdentityFromPkmsg(ciphertext)
					if (identityKey) {
						const identityChanged = await pinnedStorage.saveIdentity(addrStr, identityKey)
						if (identityChanged) {
							logger.info({ jid, addr: addrStr }, 'identity key changed or new contact, session will be re-established')
						}
					}
				}

				return await doDecrypt()
			})
		},

		async encryptMessage({ jid, data }) {
			const addr = jidToSignalProtocolAddress(jid)
			const addrStr = addr.toString()
			// Pre-resolve + pin so libsignal's internal storage calls use the
			// same wire id we lock on (see decryptMessage for rationale).
			const wireJid = await resolveLIDSignalAddress(addrStr)
			const pinnedStorage = pinResolutionForStorage(addrStr, wireJid)
			const cipher = new libsignal.SessionCipher(pinnedStorage, addr)

			return parsedKeys.transactWith({ records: [{ type: 'session', id: wireJid }] }, async () => {
				const { type: sigType, body } = await cipher.encrypt(data)
				const type = sigType === 3 ? 'pkmsg' : 'msg'
				return { type, ciphertext: Buffer.from(body, 'binary') }
			})
		},

		async encryptGroupMessage({ group, meId, data }) {
			const senderName = jidToSignalSenderKeyName(group, meId)
			return parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderName.toString() }] }, async () => {
				const { skdm } = await ensureSenderKeyAndCreateSkdm(group, meId)
				const ciphertext = await new GroupCipher(storage, senderName).encrypt(data)
				return { ciphertext, senderKeyDistributionMessage: skdm.serialize() }
			})
		},

		async getSenderKeyDistributionMessage({ group, meId }) {
			const senderName = jidToSignalSenderKeyName(group, meId)
			return parsedKeys.transactWith({ records: [{ type: 'sender-key', id: senderName.toString() }] }, async () => {
				const { skdm } = await ensureSenderKeyAndCreateSkdm(group, meId)
				return skdm.serialize()
			})
		},

		async hasSenderKey({ group, meId }) {
			const senderName = jidToSignalSenderKeyName(group, meId).toString()
			const { [senderName]: key } = await auth.keys.get('sender-key', [senderName])
			return !!key
		},

		async getSessionInfo(jid) {
			const addr = jidToSignalProtocolAddress(jid).toString()
			const session = (await storage.loadSession(addr)) as {
				getOpenSession?: () => { indexInfo?: { baseKey?: Buffer }; registrationId?: number } | undefined
			} | null
			if (!session) {
				return null
			}

			const open = session.getOpenSession?.()
			const baseKey = open?.indexInfo?.baseKey
			const registrationId = open?.registrationId
			if (!baseKey || typeof registrationId !== 'number') {
				return null
			}

			return { baseKey: new Uint8Array(baseKey), registrationId }
		},

		async injectE2ESession({ jid, session }) {
			logger.trace({ jid }, 'injecting E2EE session')
			const addr = jidToSignalProtocolAddress(jid)
			const addrStr = addr.toString()
			// Pre-resolve + pin so libsignal's internal storage calls use the
			// same wire id we lock on (see decryptMessage for rationale).
			const wireJid = await resolveLIDSignalAddress(addrStr)
			const pinnedStorage = pinResolutionForStorage(addrStr, wireJid)
			const cipher = new libsignal.SessionBuilder(pinnedStorage, addr)
			return parsedKeys.transactWith({ records: [{ type: 'session', id: wireJid }] }, async () => {
				// libsignal runtime accepts an absent prekey (initOutgoing checks `device.preKey && ...`)
				// but the bundled .d.ts marks it required.
				await cipher.initOutgoing(session as unknown as Parameters<typeof cipher.initOutgoing>[0])
			})
		},
		jidToSignalProtocolAddress(jid) {
			return jidToSignalProtocolAddress(jid).toString()
		},

		// Optimized direct access to LID mapping store
		lidMapping,

		async validateSession(jid: string) {
			try {
				const addr = jidToSignalProtocolAddress(jid)
				const session = await storage.loadSession(addr.toString())

				if (!session) {
					return { exists: false, reason: 'no session' }
				}

				if (!session.haveOpenSession()) {
					return { exists: false, reason: 'no open session' }
				}

				return { exists: true }
			} catch (error) {
				return { exists: false, reason: 'validation error' }
			}
		},

		async deleteSession(jids: string[]) {
			if (!jids.length) return

			// Convert JIDs to signal addresses, pre-resolve each to its wire id
			// so the lock and the actual session-row deletion target the SAME
			// storage record (PN → LID mapping is transparent inside
			// `signalStorage`, so without pre-resolution the lock could be on
			// the PN form while the delete lands on the LID form).
			const sessionUpdates: { [key: string]: null } = {}
			const sessionAddrs: string[] = []
			for (const jid of jids) {
				const addr = jidToSignalProtocolAddress(jid).toString()
				const wireJid = await resolveLIDSignalAddress(addr)
				sessionUpdates[wireJid] = null
				sessionAddrs.push(wireJid)
			}

			// Lock by the actual session record ids instead of a synthetic
			// `delete-N-sessions` key. Now serializes against concurrent
			// encrypt/decrypt transactions for any of these jids.
			return parsedKeys.transactWith({ records: sessionAddrs.map(id => ({ type: 'session', id })) }, async () => {
				await auth.keys.set({ session: sessionUpdates })
			})
		},

		close() {
			migratedSessionCache.clear()
			lidMapping.close()
		},

		async migrateSession(
			fromJid: string,
			toJid: string
		): Promise<{ migrated: number; skipped: number; total: number }> {
			// TODO: use usync to handle this entire mess
			if (!fromJid || (!isLidUser(toJid) && !isHostedLidUser(toJid))) return { migrated: 0, skipped: 0, total: 0 }

			// Only support PN to LID migration
			if (!isPnUser(fromJid) && !isHostedPnUser(fromJid)) {
				return { migrated: 0, skipped: 0, total: 1 }
			}

			const { user } = jidDecode(fromJid)!

			logger.debug({ fromJid }, 'bulk device migration - loading all user devices')

			// Get user's device list from storage
			const { [user]: userDevices } = await parsedKeys.get('device-list', [user])
			if (!userDevices) {
				return { migrated: 0, skipped: 0, total: 0 }
			}

			const { device: fromDevice } = jidDecode(fromJid)!
			const fromDeviceStr = fromDevice?.toString() || '0'
			if (!userDevices.includes(fromDeviceStr)) {
				userDevices.push(fromDeviceStr)
			}

			// Filter out cached devices before database fetch
			const uncachedDevices = userDevices.filter(device => {
				const deviceKey = `${user}.${device}`
				return !migratedSessionCache.has(deviceKey)
			})

			// Bulk check session existence only for uncached devices. Device 99 is
			// always hosted, so its row may sit under either the plain or the
			// hosted address depending on whether the mapping was known when the
			// session was created. Probe both, or a live session is left stranded
			// once lookups move to the LID side.
			const deviceSessionKeys: string[] = []
			for (const device of uncachedDevices) {
				deviceSessionKeys.push(`${user}.${device}`)
				if (device === '99') {
					deviceSessionKeys.push(`${user}_${WAJIDDomains.HOSTED}.${device}`)
				}
			}

			const existingSessions = await parsedKeys.get('session', deviceSessionKeys)

			// Step 3: Convert existing sessions to JIDs (only migrate sessions that exist).
			// The address the row was FOUND under is carried forward: re-deriving it
			// from the jid would address `user_128.99` for a row stored at `user.99`.
			const found: { jid: string; addrStr: string; deviceNum: number; hosted: boolean }[] = []
			for (const [sessionKey, sessionData] of Object.entries(existingSessions)) {
				if (sessionData) {
					// Session exists in storage
					const deviceStr = sessionKey.split('.')[1]
					if (!deviceStr) continue
					const deviceNum = parseInt(deviceStr)
					let jid = deviceNum === 0 ? `${user}@s.whatsapp.net` : `${user}:${deviceNum}@s.whatsapp.net`
					if (deviceNum === 99) {
						jid = `${user}:99@hosted`
					}

					found.push({ jid, addrStr: sessionKey, deviceNum, hosted: sessionKey.includes('_') })
				}
			}

			// A device-99 row can exist under both addresses; process the hosted
			// one last so its session wins the shared destination below.
			found.sort((a, b) => a.deviceNum - b.deviceNum || Number(a.hosted) - Number(b.hosted))
			const deviceJids = found.map(entry => entry.jid)

			logger.debug(
				{
					fromJid,
					totalDevices: userDevices.length,
					devicesWithSessions: deviceJids.length,
					devices: deviceJids
				},
				'bulk device migration complete - all user devices processed'
			)

			// Prepare migration operations with addressing metadata up-front so
			// we can build a precise lock scope before entering the critical
			// section (lock the actual session record ids + the
			// device-list record, instead of a synthetic `migrate-N-...` key).
			type MigrationOp = {
				fromJid: string
				toJid: string
				pnUser: string
				lidUser: string
				deviceId: number
				fromAddrStr: string
				toAddr: libsignal.ProtocolAddress
			}

			const migrationOps: MigrationOp[] = found.map(({ jid, addrStr }) => {
				// transferDevice carries the destination's server, which for a LID
				// target is `lid`. Device 99 only exists on the hosted side, and
				// addressing it as plain LID is rejected outright.
				const lidWithDevice =
					jidDecode(jid)!.device === 99
						? transferDevice(jid, jidEncode(jidDecode(toJid)!.user, 'hosted.lid'))
						: transferDevice(jid, toJid)
				const fromDecoded = jidDecode(jid)!
				const toDecoded = jidDecode(lidWithDevice)!

				return {
					fromJid: jid,
					toJid: lidWithDevice,
					pnUser: fromDecoded.user,
					lidUser: toDecoded.user,
					deviceId: fromDecoded.device || 0,
					fromAddrStr: addrStr,
					toAddr: jidToSignalProtocolAddress(lidWithDevice)
				}
			})

			const sessionRecords: RecordRef[] = []
			for (const op of migrationOps) {
				sessionRecords.push({ type: 'session', id: op.fromAddrStr })
				sessionRecords.push({ type: 'session', id: op.toAddr.toString() })
			}

			return parsedKeys.transactWith(
				{
					records: [{ type: 'device-list', id: user }, ...sessionRecords]
				},
				async (): Promise<{ migrated: number; skipped: number; total: number }> => {
					const totalOps = migrationOps.length
					let migratedCount = 0

					// Bulk fetch PN sessions - already exist (verified during device discovery)
					const pnAddrStrings = Array.from(new Set(migrationOps.map(op => op.fromAddrStr)))
					const pnSessions = await parsedKeys.get('session', pnAddrStrings)

					// Bulk fetch whatever already lives on the LID destinations: a
					// live LID session takes precedence over the PN copy and must
					// never be overwritten by it.
					const lidAddrStrings = Array.from(new Set(migrationOps.map(op => op.toAddr.toString())))
					const lidSessions = await parsedKeys.get('session', lidAddrStrings)

					// Prepare bulk session updates (PN → LID migration + deletion)
					const sessionUpdates: { [key: string]: Uint8Array | null } = {}
					const claimedDestinations = new Set<string>()

					for (const op of migrationOps) {
						const pnAddrStr = op.fromAddrStr
						const lidAddrStr = op.toAddr.toString()

						const existingLid = lidSessions[lidAddrStr]
						if (existingLid && libsignal.SessionRecord.deserialize(existingLid).haveOpenSession()) {
							continue
						}

						const pnSession = pnSessions[pnAddrStr]
						if (pnSession) {
							// Session exists (guaranteed from device discovery)
							const fromSession = libsignal.SessionRecord.deserialize(pnSession)
							if (fromSession.haveOpenSession()) {
								// Queue for bulk update: copy to LID, delete from PN.
								// A device-99 device can contribute two source rows
								// (plain + hosted alias) for one destination; the
								// hosted op runs last and wins, counted once.
								sessionUpdates[lidAddrStr] = fromSession.serialize()
								sessionUpdates[pnAddrStr] = null

								if (!claimedDestinations.has(lidAddrStr)) {
									claimedDestinations.add(lidAddrStr)
									migratedCount++
								}
							}
						}
					}

					// Single bulk session update for all migrations
					if (Object.keys(sessionUpdates).length > 0) {
						await parsedKeys.set({ session: sessionUpdates })
						logger.debug({ migratedSessions: migratedCount }, 'bulk session migration complete')

						// Cache device-level migrations
						for (const op of migrationOps) {
							if (sessionUpdates[op.toAddr.toString()]) {
								const deviceKey = `${op.pnUser}.${op.deviceId}`
								migratedSessionCache.set(deviceKey, true)
							}
						}
					}

					const skippedCount = totalOps - migratedCount
					return { migrated: migratedCount, skipped: skippedCount, total: totalOps }
				}
			)
		}
	}

	// ---------------------------------------------------------------------
	// Hybrid signal core.
	//
	// The fallback decision is made HERE, once, at repository creation
	// (which happens at socket init): with BAILEYS_HYBRID_SIGNAL=1 and
	// the native addon available, the session/sender-key operations
	// below delegate to a per-repository Rust core; otherwise the
	// repository above is used untouched. The decision never changes
	// mid-conversation.
	//
	// State discipline (B3 + §12): the TS store stays the source of
	// truth. Every hybrid operation runs inside the same store
	// transaction the TS operation uses, re-imports the address's (or
	// sender key's) current store state into the core, runs, and
	// commits the core's mutation batch through the store BEFORE the
	// operation resolves (persist-before-resolve). Because every op
	// starts from the store and commits before resolving, the core
	// never holds state the store lacks at an operation boundary.
	//
	// Deliberately NOT wired (store-read or store-owned paths whose
	// semantics live in TS): validateSession, getSessionInfo and
	// hasSenderKey (read-only store checks — the store is current by
	// the commit discipline), lidMapping (the TS LIDMappingStore owns
	// 'lid-mapping' persistence and the USync fallback contract),
	// deleteSession and migrateSession (bulk store surgery in TS; the
	// hybrid core is reset after either changes the store so no stale
	// in-core copy can resurrect moved/deleted state).
	// ---------------------------------------------------------------------
	const hybridCoreAtCreation = isHybridEnabled('signal') ? createSignalHybridCore() : null
	if (hybridCoreAtCreation) {
		let hybridCore: HybridSignalCore | null = hybridCoreAtCreation
		let hybridBootstrapped = false

		// Re-import gating (a load-test finding): wacore's chains
		// carry a 64-key counter lease, and the legacy projection
		// exports the chain key at the lease boundary. A record that is
		// exported and re-imported with no message in between therefore
		// still advances the peer-visible counter by the remaining
		// lease on the next message, piling up skipped keys on the
		// receiving side until the record passes the 2,000 skipped-key
		// cap and the legacy importer rejects it (~33 in-order
		// messages). So the store is still READ before every op, but a
		// record is only re-imported when its fingerprint changed
		// since the last import/commit — i.e. exactly when a writer
		// outside this core (the TS path, another repository instance)
		// touched it. Unchanged means the core's live state, lease
		// included, already equals the store content.
		const hybridSessionFingerprints = new Map<string, string>()
		const hybridSenderKeyFingerprints = new Map<string, string>()
		const fingerprintOf = (value: unknown) => JSON.stringify(value, BufferJSON.replacer) as string

		const resetHybridCore = () => {
			hybridCore?.destroy()
			hybridCore = null
			hybridBootstrapped = false
			hybridSessionFingerprints.clear()
			hybridSenderKeyFingerprints.clear()
		}

		const ensureHybridCore = (): HybridSignalCore => {
			if (!hybridCore) {
				// only reachable after a deleteSession/migrateSession reset
				hybridCore = createSignalHybridCore()
				if (!hybridCore) {
					throw new Error(
						'hybrid signal core unavailable although BAILEYS_HYBRID_SIGNAL=1 was set at repository creation'
					)
				}
			}

			if (!hybridBootstrapped) {
				const { signedIdentityKey, signedPreKey, registrationId } = auth.creds
				hybridCore.bootstrap({
					identityKeyPair: {
						publicKey: Buffer.from(generateSignalPubKey(signedIdentityKey.public)),
						privateKey: Buffer.from(signedIdentityKey.private)
					},
					registrationId,
					signedPreKey: {
						keyId: signedPreKey.keyId,
						keyPair: {
							publicKey: Buffer.from(generateSignalPubKey(signedPreKey.keyPair.public)),
							privateKey: Buffer.from(signedPreKey.keyPair.private)
						},
						signature: Buffer.from(signedPreKey.signature)
					},
					// One-time pre-keys are NOT enumerated here: the set
					// of live ids is not bounded by nextPreKeyId in a way
					// a bulk read can cheaply walk on a long-lived
					// account. Instead, a pkmsg imports the exact
					// pre-key it references, on demand (see
					// importReferencedPreKey) — including pre-keys
					// replenished after this bootstrap.
					preKeys: []
				})
				hybridBootstrapped = true
			}

			return hybridCore
		}

		const parseAddr = (addrStr: string): SignalAddressInput => {
			const idx = addrStr.lastIndexOf('.')
			return { name: addrStr.slice(0, idx), device: Number(addrStr.slice(idx + 1)) }
		}

		const importAddressState = async (core: HybridSignalCore, resolvedAddr: string) => {
			const { [resolvedAddr]: session } = await auth.keys.get('session', [resolvedAddr])
			const { [resolvedAddr]: identity } = await auth.keys.get('identity-key', [resolvedAddr])
			const sessionFingerprint = session ? fingerprintOf(session) : undefined
			const sessionChanged = sessionFingerprint !== hybridSessionFingerprints.get(resolvedAddr)
			if ((session && sessionChanged) || identity) {
				core.importState({
					...(session && sessionChanged ? { sessions: { [resolvedAddr]: session } } : {}),
					...(identity ? { identities: { [resolvedAddr]: Buffer.from(identity) } } : {})
				})
				if (session && sessionChanged) {
					hybridSessionFingerprints.set(resolvedAddr, sessionFingerprint!)
				}
			}

			return { hadIdentity: !!identity }
		}

		const importSenderKeyState = async (core: HybridSignalCore, senderNameStr: string) => {
			const { [senderNameStr]: stored } = await auth.keys.get('sender-key', [senderNameStr])
			if (stored) {
				const structures = JSON.parse(Buffer.from(stored).toString('utf-8'), BufferJSON.reviver)
				const structuresFingerprint = fingerprintOf(structures)
				if (structuresFingerprint !== hybridSenderKeyFingerprints.get(senderNameStr)) {
					core.importState({ senderKeys: { [senderNameStr]: structures } })
					hybridSenderKeyFingerprints.set(senderNameStr, structuresFingerprint)
				}
			}
		}

		const importReferencedPreKey = async (core: HybridSignalCore, ciphertext: Uint8Array) => {
			let preKeyId: number | undefined
			try {
				if (ciphertext.length >= 2 && (ciphertext[0]! & 0xf) === 3) {
					preKeyId = PreKeyWhisperMessage.decode(ciphertext.slice(1)).preKeyId
				}
			} catch {
				// unparsable — the core decrypt surfaces the failure
			}

			if (preKeyId === undefined || preKeyId === null) {
				return
			}

			const { [preKeyId]: key } = await auth.keys.get('pre-key', [preKeyId.toString()])
			if (key) {
				core.importState({
					preKeys: [
						{
							keyId: preKeyId,
							keyPair: { publicKey: Buffer.from(key.public), privateKey: Buffer.from(key.private) }
						}
					]
				})
			}
		}

		const commitHybridMutations = async (core: HybridSignalCore) => {
			const mutations = core.exportMutations()
			const update: {
				session?: { [key: string]: unknown }
				'sender-key'?: { [key: string]: Buffer | null }
				'identity-key'?: { [key: string]: Buffer | null }
				'pre-key'?: { [key: string]: null }
			} = {}
			if (Object.keys(mutations.sessions).length > 0) {
				update.session = mutations.sessions
			}

			if (Object.keys(mutations.senderKeys).length > 0) {
				update['sender-key'] = Object.fromEntries(
					Object.entries(mutations.senderKeys).map(([name, structures]) => [
						name,
						structures === null ? null : Buffer.from(JSON.stringify(structures), 'utf-8')
					])
				)
			}

			if (Object.keys(mutations.identities).length > 0) {
				update['identity-key'] = mutations.identities
			}

			if (Object.keys(mutations.preKeys).length > 0) {
				update['pre-key'] = mutations.preKeys
			}

			if (Object.keys(update).length > 0) {
				await auth.keys.set(update as Parameters<SignalKeyStoreWithTransaction['set']>[0])
			}

			// The committed records are now the store content for this
			// core: fingerprint them so the next op skips the
			// (lease-destructive) re-import unless an outside writer
			// changes them first.
			for (const [name, record] of Object.entries(mutations.sessions)) {
				if (record === null || record === undefined) {
					hybridSessionFingerprints.delete(name)
				} else {
					hybridSessionFingerprints.set(name, fingerprintOf(record))
				}
			}

			for (const [name, structures] of Object.entries(mutations.senderKeys)) {
				if (structures === null || structures === undefined) {
					hybridSenderKeyFingerprints.delete(name)
				} else {
					hybridSenderKeyFingerprints.set(name, fingerprintOf(structures))
				}
			}

			core.ackMutations()
		}

		repository.decryptMessage = async ({ jid, type, ciphertext }) => {
			const addr = jidToSignalProtocolAddress(jid)
			return parsedKeys.transaction(async () => {
				const core = ensureHybridCore()
				const resolved = await resolveLIDSignalAddress(addr.toString())
				const { hadIdentity } = await importAddressState(core, resolved)
				if (type === 'pkmsg') {
					await importReferencedPreKey(core, ciphertext)
				}

				// Identity handling lives in the core on this path (the
				// Signal contract): a changed identity wipes the in-core
				// session before decryption and the new identity leaves
				// in the committed mutation batch. The TS path's
				// pre-save is not duplicated — the one divergence is a
				// pkmsg whose decrypt FAILS after an identity change:
				// TS has already saved the identity and cleared the
				// session in the store, the hybrid path commits
				// nothing (the next op re-imports from the store, so
				// the core self-heals).
				const result = core.decrypt(parseAddr(resolved), type, Buffer.from(ciphertext))
				await commitHybridMutations(core)
				if (type === 'pkmsg' && (result.identityChanged || !hadIdentity)) {
					logger.info({ jid, addr: resolved }, 'identity key changed or new contact, session will be re-established')
				}

				return result.plaintext
			}, jid)
		}

		repository.encryptMessage = async ({ jid, data }) => {
			const addr = jidToSignalProtocolAddress(jid)
			return parsedKeys.transaction(async () => {
				const core = ensureHybridCore()
				const resolved = await resolveLIDSignalAddress(addr.toString())
				await importAddressState(core, resolved)
				const result = core.encrypt(parseAddr(resolved), Buffer.from(data))
				await commitHybridMutations(core)
				return result
			}, jid)
		}

		repository.injectE2ESession = async ({ jid, session }) => {
			logger.trace({ jid }, 'injecting E2EE session')
			const addr = jidToSignalProtocolAddress(jid)
			return parsedKeys.transaction(async () => {
				const core = ensureHybridCore()
				const resolved = await resolveLIDSignalAddress(addr.toString())
				await importAddressState(core, resolved)
				core.processBundle(parseAddr(resolved), {
					registrationId: session.registrationId,
					identityKey: Buffer.from(generateSignalPubKey(session.identityKey)),
					signedPreKey: {
						keyId: session.signedPreKey.keyId,
						publicKey: Buffer.from(generateSignalPubKey(session.signedPreKey.publicKey)),
						signature: Buffer.from(session.signedPreKey.signature)
					},
					...(session.preKey
						? {
								preKey: {
									keyId: session.preKey.keyId,
									publicKey: Buffer.from(session.preKey.publicKey)
								}
							}
						: {})
				})
				await commitHybridMutations(core)
			}, jid)
		}

		repository.decryptGroupMessage = async ({ group, authorJid, msg }) => {
			const senderNameStr = jidToSignalSenderKeyName(group, authorJid).toString()
			const author = parseAddr(jidToSignalProtocolAddress(authorJid).toString())
			return parsedKeys.transaction(async () => {
				const core = ensureHybridCore()
				await importSenderKeyState(core, senderNameStr)
				const plaintext = core.decryptGroup(group, author, Buffer.from(msg))
				await commitHybridMutations(core)
				return plaintext
			}, group)
		}

		repository.processSenderKeyDistributionMessage = async ({ item, authorJid }) => {
			if (!item.groupId) {
				throw new Error('Group ID is required for sender key distribution message')
			}

			if (!SENDER_KEY_GROUP_ID.test(item.groupId)) {
				throw new Error('Invalid group ID in sender key distribution message')
			}

			const groupId = item.groupId
			const senderName = jidToSignalSenderKeyName(groupId, authorJid)
			const senderNameStr = senderName.toString()
			const author = parseAddr(jidToSignalProtocolAddress(authorJid).toString())
			const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr])
			if (!senderKey) {
				await storage.storeSenderKey(senderName, new SenderKeyRecord())
			}

			return parsedKeys.transaction(async () => {
				const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr])
				if (!senderKey) {
					await storage.storeSenderKey(senderName, new SenderKeyRecord())
				}

				const core = ensureHybridCore()
				await importSenderKeyState(core, senderNameStr)
				core.processSkdm(groupId, author, Buffer.from(item.axolotlSenderKeyDistributionMessage ?? new Uint8Array()))
				await commitHybridMutations(core)
			}, item.groupId)
		}

		repository.encryptGroupMessage = async ({ group, meId, data }) => {
			const senderNameStr = jidToSignalSenderKeyName(group, meId).toString()
			const author = parseAddr(jidToSignalProtocolAddress(meId).toString())
			return parsedKeys.transaction(async () => {
				const core = ensureHybridCore()
				await importSenderKeyState(core, senderNameStr)
				const senderKeyDistributionMessage = core.createSkdm(group, author)
				const ciphertext = core.encryptGroup(group, author, Buffer.from(data))
				await commitHybridMutations(core)
				return { ciphertext, senderKeyDistributionMessage }
			}, group)
		}

		repository.getSenderKeyDistributionMessage = async ({ group, meId }) => {
			const senderNameStr = jidToSignalSenderKeyName(group, meId).toString()
			const author = parseAddr(jidToSignalProtocolAddress(meId).toString())
			return parsedKeys.transaction(async () => {
				const core = ensureHybridCore()
				await importSenderKeyState(core, senderNameStr)
				const skdm = core.createSkdm(group, author)
				await commitHybridMutations(core)
				return skdm
			}, group)
		}

		const tsDeleteSession = repository.deleteSession
		repository.deleteSession = async jids => {
			await tsDeleteSession(jids)
			if (jids.length > 0) {
				resetHybridCore()
			}
		}

		const tsMigrateSession = repository.migrateSession
		repository.migrateSession = async (fromJid, toJid) => {
			const result = await tsMigrateSession(fromJid, toJid)
			if (result.migrated > 0) {
				resetHybridCore()
			}

			return result
		}

		const tsClose = repository.close
		repository.close = () => {
			resetHybridCore()
			tsClose?.()
		}
	}

	return repository
}

const jidToSignalProtocolAddress = (jid: string): libsignal.ProtocolAddress => {
	const decoded = jidDecode(jid)!
	const { user, device, server, domainType } = decoded

	if (!user) {
		throw new Error(
			`JID decoded but user is empty: "${jid}" -> user: "${user}", server: "${server}", device: ${device}`
		)
	}

	const signalUser = domainType !== WAJIDDomains.WHATSAPP ? `${user}_${domainType}` : user
	const finalDevice = device || 0

	if (device === 99 && decoded.server !== 'hosted' && decoded.server !== 'hosted.lid') {
		throw new Error('Unexpected non-hosted device JID with device 99. This ID seems invalid. ID:' + jid)
	}

	return new libsignal.ProtocolAddress(signalUser, finalDevice)
}

const jidToSignalSenderKeyName = (group: string, user: string): SenderKeyName => {
	return new SenderKeyName(group, jidToSignalProtocolAddress(user))
}

function signalStorage(
	{ creds, keys }: SignalAuthState,
	resolveLIDSignalAddress: (id: string) => Promise<string>
): SenderKeyStore &
	libsignal.SignalStorage & {
		loadIdentityKey(id: string): Promise<Uint8Array | undefined>
		saveIdentity(id: string, identityKey: Uint8Array): Promise<boolean>
	} {
	return {
		loadSession: async (id: string) => {
			try {
				const wireJid = await resolveLIDSignalAddress(id)
				const { [wireJid]: sess } = await keys.get('session', [wireJid])

				if (sess) {
					return libsignal.SessionRecord.deserialize(sess)
				}
			} catch (e) {
				return null
			}

			return null
		},
		storeSession: async (id: string, session: libsignal.SessionRecord) => {
			const wireJid = await resolveLIDSignalAddress(id)
			await keys.set({ session: { [wireJid]: session.serialize() } })
		},
		isTrustedIdentity: () => {
			return true // TOFU - Trust on First Use (same as WhatsApp Web)
		},
		loadIdentityKey: async (id: string) => {
			const wireJid = await resolveLIDSignalAddress(id)
			const { [wireJid]: key } = await keys.get('identity-key', [wireJid])
			return key || undefined
		},
		saveIdentity: async (id: string, identityKey: Uint8Array): Promise<boolean> => {
			const wireJid = await resolveLIDSignalAddress(id)

			// The read-then-write sequence and the cross-type
			// session+identity-key write run inside a single transactWith. The
			// commit lands as ONE state.set covering both types — readers can
			// no longer observe `session=null` paired with the OLD identity-key.
			const txKeys = keys as SignalKeyStoreWithRecordTransaction
			return txKeys.transactWith(
				{
					records: [
						{ type: 'identity-key', id: wireJid },
						{ type: 'session', id: wireJid }
					]
				},
				async () => {
					const { [wireJid]: existingKey } = await txKeys.get('identity-key', [wireJid])

					const keysMatch =
						existingKey?.length === identityKey.length && existingKey.every((byte, i) => byte === identityKey[i])

					if (existingKey && !keysMatch) {
						// Identity changed — clear session and update key atomically.
						await txKeys.set({
							session: { [wireJid]: null },
							'identity-key': { [wireJid]: identityKey }
						})
						return true
					}

					if (!existingKey) {
						// New contact - Trust on First Use (TOFU)
						await txKeys.set({ 'identity-key': { [wireJid]: identityKey } })
						return true
					}

					return false
				}
			)
		},
		loadPreKey: async (id: number | string) => {
			const keyId = id.toString()
			const { [keyId]: key } = await keys.get('pre-key', [keyId])
			if (key) {
				return {
					privKey: Buffer.from(key.private),
					pubKey: Buffer.from(key.public)
				}
			}
		},
		removePreKey: (id: number) => keys.set({ 'pre-key': { [id]: null } }),
		loadSignedPreKey: () => {
			const key = creds.signedPreKey
			return {
				privKey: Buffer.from(key.keyPair.private),
				pubKey: Buffer.from(key.keyPair.public)
			}
		},
		loadSenderKey: async (senderKeyName: SenderKeyName) => {
			const keyId = senderKeyName.toString()
			const { [keyId]: key } = await keys.get('sender-key', [keyId])
			if (key) {
				return SenderKeyRecord.deserialize(key)
			}

			return new SenderKeyRecord()
		},
		storeSenderKey: async (senderKeyName: SenderKeyName, key: SenderKeyRecord) => {
			const keyId = senderKeyName.toString()
			const serialized = JSON.stringify(key.serialize())
			await keys.set({ 'sender-key': { [keyId]: Buffer.from(serialized, 'utf-8') } })
		},
		getOurRegistrationId: () => creds.registrationId,
		getOurIdentity: () => {
			const { signedIdentityKey } = creds
			return {
				privKey: Buffer.from(signedIdentityKey.private),
				pubKey: Buffer.from(generateSignalPubKey(signedIdentityKey.public))
			}
		}
	}
}
