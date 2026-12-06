/**
 * Regression tests for the device-99 / live-LID defects in `migrateSession`
 * (adapted to this tree's TS implementation):
 *
 *  - discovery probed only the plain `user.<device>` address, so a device-99
 *    session stored under the hosted address was never found;
 *  - the source address was re-derived from the constructed JID instead of
 *    carried from the row that was actually found, so a device-99 row stored
 *    under the plain address was fetched under the hosted address and missed;
 *  - the destination was built with `transferDevice` onto the plain LID JID,
 *    which the device-99 hosted-domain rule rejects outright (throw);
 *  - an existing live session on the LID destination was overwritten by the
 *    PN copy instead of taking precedence.
 */
// @ts-ignore
import * as libsignal from 'libsignal'
import P from 'pino'
import { makeLibSignalRepository } from '../../Signal/libsignal'
import type { SignalDataSet, SignalKeyStore } from '../../Types'
import { addTransactionCapability, initAuthCreds } from '../../Utils/auth-utils'
import { generateSignalPubKey } from '../../Utils/crypto'
import { WAJIDDomains } from '../../WABinary'

/** Stored session values are record structures; normalize through deserialize/serialize to compare content. */
const asCanonical = (v: unknown): string => JSON.stringify(libsignal.SessionRecord.deserialize(v as any).serialize())

const logger = P({ level: 'silent' })

const PN_USER = '5511900000001'
const PN_JID = `${PN_USER}@s.whatsapp.net`

type StoreData = { [type: string]: { [id: string]: unknown } | undefined }

const makeRepository = (seed: StoreData = {}) => {
	const data: StoreData = JSON.parse(JSON.stringify(seed))
	const store: SignalKeyStore = {
		get: async (type, ids) => {
			const bucket = data[type] ?? {}
			const out: Record<string, unknown> = {}
			for (const id of ids) {
				if (id in bucket) out[id] = bucket[id]
			}

			return out as never
		},

		set: async (update: SignalDataSet) => {
			for (const type in update) {
				data[type] = data[type] ?? {}
				const incoming = (update as Record<string, Record<string, unknown>>)[type]!
				for (const id in incoming) {
					const v = incoming[id]
					if (v === null) delete data[type]![id]
					else data[type]![id] = v
				}
			}
		}
	}
	const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
	const creds = initAuthCreds()
	const repository = makeLibSignalRepository({ creds, keys }, logger)
	return { repository, data }
}

/** Bytes of a real session record with an open session, via injectE2ESession. */
const sessionBytes = async (jid: string, preKeyId: number): Promise<Uint8Array> => {
	const peerCreds = initAuthCreds()
	const { repository, data } = makeRepository()
	await repository.injectE2ESession({
		jid,
		session: {
			registrationId: peerCreds.registrationId,
			identityKey: generateSignalPubKey(peerCreds.signedIdentityKey.public),
			preKey: {
				keyId: preKeyId,
				publicKey: generateSignalPubKey(peerCreds.signedPreKey.keyPair.public)
			},
			signedPreKey: {
				keyId: peerCreds.signedPreKey.keyId,
				publicKey: generateSignalPubKey(peerCreds.signedPreKey.keyPair.public),
				signature: peerCreds.signedPreKey.signature
			}
		}
	})
	const stored = Object.values(data.session!)[0]
	return stored as Uint8Array
}

describe('migrateSession — device 99 and live-LID guard', () => {
	it('migrates a device-99 session stored under the hosted address', async () => {
		const lidJid = '18000000000003@lid'
		const hostedAddr = `${PN_USER}_${WAJIDDomains.HOSTED}.99`
		const targetAddr = `18000000000003_${WAJIDDomains.HOSTED_LID}.99`
		const bytes = await sessionBytes(`${PN_USER}:99@hosted`, 4)

		const { repository, data } = makeRepository({ 'device-list': { [PN_USER]: ['99'] } })
		data.session = { [hostedAddr]: bytes }

		const result = await repository.migrateSession(PN_JID, lidJid)

		expect(result.migrated).toBe(1)
		expect(data.session![targetAddr]).toBeDefined()
		expect(data.session![hostedAddr]).toBeUndefined()
	})

	it('migrates a device-99 session stored under the plain address without throwing', async () => {
		const lidJid = '18000000000004@lid'
		const plainAddr = `${PN_USER}.99`
		const targetAddr = `18000000000004_${WAJIDDomains.HOSTED_LID}.99`
		const bytes = await sessionBytes(`${PN_USER}:99@hosted`, 5)

		const { repository, data } = makeRepository({ 'device-list': { [PN_USER]: ['99'] } })
		data.session = { [plainAddr]: bytes }

		const result = await repository.migrateSession(PN_JID, lidJid)

		expect(result.migrated).toBe(1)
		expect(data.session![targetAddr]).toBeDefined()
		expect(data.session![plainAddr]).toBeUndefined()
	})

	it('keeps a live LID session instead of overwriting it with the PN one', async () => {
		const lidJid = '18000000000001@lid'
		const lidAddr = '18000000000001_1.0'
		const older = await sessionBytes(PN_JID, 1)
		const newer = await sessionBytes(lidJid, 2)

		const { repository, data } = makeRepository({ 'device-list': { [PN_USER]: ['0'] } })
		data.session = { [`${PN_USER}.0`]: older, [lidAddr]: newer }

		const result = await repository.migrateSession(PN_JID, lidJid)

		expect(result.migrated).toBe(0)
		expect(asCanonical(data.session![lidAddr])).toBe(asCanonical(newer))
		expect(data.session![`${PN_USER}.0`]).toBeDefined()
	})
})
