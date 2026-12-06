import { Boom } from '@hapi/boom'
import { expandAppStateKeys } from 'whatsapp-rust-bridge'
import { proto } from '../../WAProto/index.js'
import {
	applyAppStatePatchHybrid,
	applyAppStateSnapshotHybrid,
	type AppStateKeyInput,
	encodeAppStatePatchHybrid,
	isHybridEnabled
} from '../Hybrid/bridge'

/**
 * Thrown by `decodePatches` when the LTHash MAC computed locally does not
 * match the server-supplied MAC for a patch.
 *
 * The previous implementation logged a `warn` and silently `break`-ed the
 * patch loop, leaving `state` partially advanced. Subsequent server
 * patches at higher versions then failed verification permanently because
 * the stored hash had diverged. Throwing here surfaces the divergence to
 * the caller (in practice, the app-state sync orchestrator) so it can
 * choose to resync from a snapshot rather than silently degrading.
 */
export class LTHashMismatchError extends Error {
	readonly patchName: string
	readonly version: number
	constructor(patchName: string, version: number) {
		super(`LTHash verification failed for patch "${patchName}" at version ${version}`)
		this.name = 'LTHashMismatchError'
		this.patchName = patchName
		this.version = version
	}
}
import type {
	BaileysEventEmitter,
	Chat,
	ChatModification,
	ChatMutation,
	ChatUpdate,
	Contact,
	InitialAppStateSyncOptions,
	LastMessageList,
	LTHashState,
	WAPatchCreate,
	WAPatchName
} from '../Types'
import {
	type ChatLabelAssociation,
	LabelAssociationType,
	type MessageLabelAssociation
} from '../Types/LabelAssociation'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildren, isJidGroup, jidNormalizedUser } from '../WABinary'
import { aesDecrypt, aesEncrypt, hmacSign } from './crypto'
import { toNumber } from './generics'
import type { ILogger } from './logger'
import { LT_HASH_ANTI_TAMPERING } from './lt-hash'
import { downloadContentFromMessage } from './messages-media'
import { emitSyncActionResults, processContactAction } from './sync-action-utils'

type FetchAppStateSyncKey = (keyId: string) => Promise<proto.Message.IAppStateSyncKeyData | null | undefined>

export type ChatMutationMap = { [index: string]: ChatMutation }

const mutationKeys = (keydata: Uint8Array) => {
	const keys = expandAppStateKeys(keydata)
	return {
		indexKey: keys.indexKey,
		valueEncryptionKey: keys.valueEncryptionKey,
		valueMacKey: keys.valueMacKey,
		snapshotMacKey: keys.snapshotMacKey,
		patchMacKey: keys.patchMacKey
	}
}

const generateMac = (
	operation: proto.SyncdMutation.SyncdOperation,
	data: Uint8Array,
	keyId: Uint8Array | string,
	key: Uint8Array
) => {
	const opByte = operation === proto.SyncdMutation.SyncdOperation.SET ? 0x01 : 0x02
	const keyIdBuffer = typeof keyId === 'string' ? Buffer.from(keyId, 'base64') : keyId
	const keyData = new Uint8Array(1 + keyIdBuffer.length)
	keyData[0] = opByte
	keyData.set(keyIdBuffer, 1)

	const last = new Uint8Array(8)
	last[7] = keyData.length

	const total = new Uint8Array(keyData.length + data.length + last.length)
	total.set(keyData, 0)
	total.set(data, keyData.length)
	total.set(last, keyData.length + data.length)

	const hmac = hmacSign(total, key, 'sha512')
	return hmac.subarray(0, 32)
}

const to64BitNetworkOrder = (e: number) => {
	const buff = Buffer.alloc(8)
	buff.writeUint32BE(e, 4)
	return buff
}

type Mac = { indexMac: Uint8Array; valueMac: Uint8Array; operation: proto.SyncdMutation.SyncdOperation }

export const makeLtHashGenerator = ({ indexValueMap, hash }: Pick<LTHashState, 'hash' | 'indexValueMap'>) => {
	indexValueMap = { ...indexValueMap }
	const addBuffs: Uint8Array[] = []
	const subBuffs: Uint8Array[] = []

	return {
		mix: ({ indexMac, valueMac, operation }: Mac) => {
			const indexMacBase64 = Buffer.from(indexMac).toString('base64')
			const prevOp = indexValueMap[indexMacBase64]
			if (operation === proto.SyncdMutation.SyncdOperation.REMOVE) {
				if (!prevOp) {
					// WA Web does not throw here — it logs a warning and skips the subtract.
					// The missing REMOVE will cause an LTHash mismatch, which is handled
					// by the MAC validation layer (snapshot recovery or retry).
					return
				}

				// remove from index value mac, since this mutation is erased
				delete indexValueMap[indexMacBase64]
			} else {
				addBuffs.push(valueMac)
				// add this index into the history map
				indexValueMap[indexMacBase64] = { valueMac }
			}

			if (prevOp) {
				subBuffs.push(prevOp.valueMac as Uint8Array)
			}
		},
		finish: () => {
			const result = LT_HASH_ANTI_TAMPERING.subtractThenAdd(hash, subBuffs, addBuffs)

			return {
				hash: Buffer.from(result),
				indexValueMap
			}
		}
	}
}

const generateSnapshotMac = (lthash: Uint8Array, version: number, name: WAPatchName, key: Uint8Array) => {
	const total = Buffer.concat([lthash, to64BitNetworkOrder(version), Buffer.from(name, 'utf-8')])
	return hmacSign(total, key, 'sha256')
}

const generatePatchMac = (
	snapshotMac: Uint8Array,
	valueMacs: Uint8Array[],
	version: number,
	type: WAPatchName,
	key: Uint8Array
) => {
	const total = Buffer.concat([snapshotMac, ...valueMacs, to64BitNetworkOrder(version), Buffer.from(type, 'utf-8')])
	return hmacSign(total, key)
}

export const newLTHashState = (): LTHashState => ({ version: 0, hash: Buffer.alloc(128), indexValueMap: {} })

export const ensureLTHashStateVersion = (state: LTHashState): LTHashState => {
	if (typeof state.version !== 'number' || isNaN(state.version)) {
		state.version = 0
	}

	return state
}

export const MAX_SYNC_ATTEMPTS = 2

/**
 * Check if an error is a missing app state sync key.
 * WA Web treats these as "Blocked" (waits for key arrival), not fatal.
 * In Baileys we retry with a snapshot which may use a different key.
 */
export const isMissingKeyError = (error: any): boolean => {
	return error?.data?.isMissingKey === true
}

/**
 * Determines if an app state sync error is unrecoverable.
 * TypeError indicates a WASM crash; otherwise we give up after MAX_SYNC_ATTEMPTS.
 * Missing keys are NOT checked here — they are handled separately as "Blocked".
 */
export const isAppStateSyncIrrecoverable = (error: any, attempts: number): boolean => {
	return attempts >= MAX_SYNC_ATTEMPTS || error?.name === 'TypeError'
}

/**
 * Key collection for the hybrid app-state path: fetch every key a patch or
 * snapshot references, in caller-specified order, for one bridge call.
 * A key the fetcher cannot find is reported in `missingIds` (the
 * engine decides which missing key matters first, mirroring the TS
 * check order). Two cases the engine cannot reproduce are reported
 * as `unwireable` so the caller keeps the TS path for that unit: a
 * fetch that fails with a non-missing-key error (TS skips just the
 * affected record) and a key record present without keyData (TS
 * raises a TypeError from key expansion). A missing-key error thrown
 * by the fetcher itself propagates, exactly as it does in TS.
 */
const collectAppStateKeys = async (
	keyIds: (Uint8Array | null | undefined)[],
	getAppStateSyncKey: FetchAppStateSyncKey
): Promise<{ keys: AppStateKeyInput[]; missingIds: Set<string>; unwireable: boolean }> => {
	const keys: AppStateKeyInput[] = []
	const missingIds = new Set<string>()
	const seen = new Set<string>()
	let unwireable = false
	for (const keyId of keyIds) {
		if (!keyId) {
			continue
		}

		const base64Key = Buffer.from(keyId).toString('base64')
		if (seen.has(base64Key)) {
			continue
		}

		seen.add(base64Key)

		let keyObj: proto.Message.IAppStateSyncKeyData | null | undefined
		try {
			keyObj = await getAppStateSyncKey(base64Key)
		} catch (err) {
			if (isMissingKeyError(err)) {
				throw err
			}

			unwireable = true
			continue
		}

		if (keyObj?.keyData) {
			keys.push({ keyId: Buffer.from(keyId), keyData: keyObj.keyData })
		} else if (keyObj) {
			unwireable = true
		} else {
			missingIds.add(base64Key)
		}
	}

	return { keys, missingIds, unwireable }
}

const foldHybridMutations = (mutations: ChatMutation[], mutationMap: ChatMutationMap) => {
	for (const mutation of mutations) {
		const index = mutation.syncAction.index?.toString()
		mutationMap[index!] = mutation
	}
}

const firstMissingKey = (keyIds: (Uint8Array | null | undefined)[], missingIds: Set<string>) =>
	keyIds
		.map(keyId => (keyId ? Buffer.from(keyId).toString('base64') : undefined))
		.find(base64Key => base64Key && missingIds.has(base64Key))

/**
 * The hybrid snapshot decode for decodeSyncdSnapshot: returns the
 * result to hand back, or null when this snapshot must stay on the TS
 * path (bridge unavailable or an unwireable key case). Status mapping
 * mirrors decodeSyncdSnapshot's own control flow.
 */
const decodeSyncdSnapshotHybrid = async (
	name: WAPatchName,
	snapshot: proto.ISyncdSnapshot,
	getAppStateSyncKey: FetchAppStateSyncKey,
	areMutationsRequired: boolean,
	validateMacs: boolean,
	logger?: ILogger
): Promise<{ state: LTHashState; mutationMap: ChatMutationMap } | null> => {
	const recordKeyIds = (snapshot.records ?? []).map(record => record.keyId?.id)
	const collected = await collectAppStateKeys([snapshot.keyId?.id, ...recordKeyIds], getAppStateSyncKey)
	if (collected.unwireable) {
		return null
	}

	const hybrid = applyAppStateSnapshotHybrid(
		name,
		Buffer.from(proto.SyncdSnapshot.encode(snapshot as proto.SyncdSnapshot).finish()),
		collected.keys,
		{ validateMacs, collectMutations: areMutationsRequired }
	)
	if (!hybrid) {
		return null
	}

	const mutationMap: ChatMutationMap = {}
	switch (hybrid.status) {
		case 'applied':
			foldHybridMutations(hybrid.mutations, mutationMap)
			return { state: hybrid.state!, mutationMap }
		case 'snapshot-mac-invalid':
			foldHybridMutations(hybrid.mutations, mutationMap)
			logger?.warn(
				{ name, version: hybrid.state!.version },
				'LTHash verification failed on snapshot, continuing with partial state'
			)
			return { state: hybrid.state!, mutationMap }
		case 'index-mac-invalid':
			throw new Boom('HMAC index verification failed')
		case 'missing-key': {
			const missingRecord = firstMissingKey(recordKeyIds, collected.missingIds)
			if (missingRecord) {
				throw new Boom(`failed to find key "${missingRecord}" to decode mutation`, {
					data: { isMissingKey: true, msgMutations: snapshot.records }
				})
			}

			const base64Key = Buffer.from(snapshot.keyId!.id!).toString('base64')
			throw new Boom(`failed to find key "${base64Key}" to decode mutation`, { data: { isMissingKey: true } })
		}

		case 'malformed':
			// TS reaches this via a TypeError out of the record decode;
			// the chats layer branches on the TypeError name for
			// irrecoverability, so keep it.
			throw new TypeError('malformed app-state snapshot')
		default:
			return null
	}
}

/**
 * The hybrid patch decode for one iteration of decodePatches' loop:
 * folds mutations into `mutationMap`, adopts state into `newState`,
 * and reports how the loop should proceed — 'fallback' keeps this
 * patch on the TS path. Status mapping mirrors the loop's own
 * control flow.
 */
const applySyncdPatchHybrid = async (
	name: WAPatchName,
	syncd: proto.ISyncdPatch,
	newState: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey,
	shouldMutate: boolean,
	validateMacs: boolean,
	logger: ILogger | undefined,
	mutationMap: ChatMutationMap
): Promise<'done' | 'continue' | 'break' | 'fallback'> => {
	const patchVersion = toNumber(syncd.version!.version)
	const recordKeyIds = (syncd.mutations ?? []).map(mutation => mutation.record?.keyId?.id)
	const collected = await collectAppStateKeys([syncd.keyId?.id, ...recordKeyIds], getAppStateSyncKey)
	if (collected.unwireable) {
		return 'fallback'
	}

	const hybrid = applyAppStatePatchHybrid(
		name,
		newState,
		Buffer.from(proto.SyncdPatch.encode(syncd as proto.SyncdPatch).finish()),
		collected.keys,
		{ validateMacs, collectMutations: shouldMutate }
	)
	if (!hybrid) {
		return 'fallback'
	}

	const adoptState = () => {
		newState.hash = hybrid.state!.hash
		newState.indexValueMap = hybrid.state!.indexValueMap
	}

	const warnSkip = (message: string) => {
		logger?.warn({ name, version: patchVersion, error: message }, 'failed to decode patch, skipping')
	}

	switch (hybrid.status) {
		case 'applied':
			foldHybridMutations(hybrid.mutations, mutationMap)
			adoptState()
			return 'done'
		case 'applied-snapshot-mac-mismatch':
			foldHybridMutations(hybrid.mutations, mutationMap)
			adoptState()
			// The TS loop now throws LTHashMismatchError on this
			// exact check instead of warn+break — mirror it so the hybrid path
			// stays behavior-identical to the TS path.
			logger?.warn(
				{ name, version: newState.version },
				'LTHash verification failed — throwing LTHashMismatchError so caller can resync from snapshot'
			)
			throw new LTHashMismatchError(name, newState.version)
		case 'patch-mac-invalid':
			adoptState()
			warnSkip('Invalid patch mac')
			return 'continue'
		case 'index-mac-invalid':
			foldHybridMutations(hybrid.mutations, mutationMap)
			adoptState()
			warnSkip('HMAC index verification failed')
			return 'continue'
		case 'malformed':
			foldHybridMutations(hybrid.mutations, mutationMap)
			if (hybrid.state) {
				adoptState()
			}

			warnSkip('malformed app-state patch')
			return 'continue'
		case 'missing-key': {
			const mainBase64 = syncd.keyId?.id ? Buffer.from(syncd.keyId.id).toString('base64') : undefined
			if (validateMacs && mainBase64 && collected.missingIds.has(mainBase64)) {
				throw new Boom(`failed to find key "${mainBase64}" to decode patch`, {
					data: { isMissingKey: true, msg: syncd }
				})
			}

			const missingRecord = firstMissingKey(recordKeyIds, collected.missingIds)
			throw new Boom(`failed to find key "${missingRecord}" to decode mutation`, {
				data: { isMissingKey: true, msgMutations: syncd.mutations }
			})
		}

		default:
			return 'fallback'
	}
}

export const encodeSyncdPatch = async (
	{ type, index, syncAction, apiVersion, operation }: WAPatchCreate,
	myAppStateKeyId: string,
	state: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey
) => {
	const key = !!myAppStateKeyId ? await getAppStateSyncKey(myAppStateKeyId) : undefined
	if (!key) {
		throw new Boom(`myAppStateKey ("${myAppStateKeyId}") not present`, { data: { isMissingKey: true } })
	}

	// With BAILEYS_HYBRID_APPSTATE=1 the encode
	// runs in Rust. The key fetch above already reproduced the TS
	// missing-key contract; a key record without keyData stays on TS
	// (its expansion raises there, as in stock).
	if (isHybridEnabled('appstate') && key.keyData) {
		const hybrid = encodeAppStatePatchHybrid({
			patch: { type, index, syncAction, apiVersion, operation },
			keyId: Buffer.from(myAppStateKeyId, 'base64'),
			keyData: key.keyData,
			state
		})
		if (hybrid) {
			if (hybrid.status === 'missing-key' || !hybrid.patch || !hybrid.state) {
				throw new Boom(`myAppStateKey ("${myAppStateKeyId}") not present`, { data: { isMissingKey: true } })
			}

			return { patch: hybrid.patch, state: hybrid.state }
		}
	}

	const encKeyId = Buffer.from(myAppStateKeyId, 'base64')

	state = { ...state, indexValueMap: { ...state.indexValueMap } }

	const indexBuffer = Buffer.from(JSON.stringify(index))
	const dataProto = proto.SyncActionData.fromObject({
		index: indexBuffer,
		value: syncAction,
		padding: new Uint8Array(0),
		version: apiVersion
	})
	const encoded = proto.SyncActionData.encode(dataProto).finish()

	const keyValue = mutationKeys(key.keyData!)

	const encValue = aesEncrypt(encoded, keyValue.valueEncryptionKey)
	const valueMac = generateMac(operation, encValue, encKeyId, keyValue.valueMacKey)
	const indexMac = hmacSign(indexBuffer, keyValue.indexKey)

	// update LT hash
	const generator = makeLtHashGenerator(state)
	generator.mix({ indexMac, valueMac, operation })
	Object.assign(state, generator.finish())

	state.version += 1

	const snapshotMac = generateSnapshotMac(state.hash, state.version, type, keyValue.snapshotMacKey)

	const patch: proto.ISyncdPatch = {
		patchMac: generatePatchMac(snapshotMac, [valueMac], state.version, type, keyValue.patchMacKey),
		snapshotMac: snapshotMac,
		keyId: { id: encKeyId },
		mutations: [
			{
				operation: operation,
				record: {
					index: {
						blob: indexMac
					},
					value: {
						blob: Buffer.concat([encValue, valueMac])
					},
					keyId: { id: encKeyId }
				}
			}
		]
	}

	const base64Index = indexMac.toString('base64')
	state.indexValueMap[base64Index] = { valueMac }

	return { patch, state }
}

export const decodeSyncdMutations = async (
	msgMutations: (proto.ISyncdMutation | proto.ISyncdRecord)[],
	initialState: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey,
	onMutation: (mutation: ChatMutation) => void,
	validateMacs: boolean
) => {
	const ltGenerator = makeLtHashGenerator(initialState)
	const derivedKeyCache = new Map<string, ReturnType<typeof mutationKeys>>()

	// indexKey used to HMAC sign record.index.blob
	// valueEncryptionKey used to AES-256-CBC encrypt record.value.blob[0:-32]
	// the remaining record.value.blob[0:-32] is the mac, it the HMAC sign of key.keyId + decoded proto data + length of bytes in keyId
	for (const msgMutation of msgMutations) {
		// if it's a syncdmutation, get the operation property
		// otherwise, if it's only a record -- it'll be a SET mutation
		const operation = 'operation' in msgMutation ? msgMutation.operation : proto.SyncdMutation.SyncdOperation.SET
		const record =
			'record' in msgMutation && !!msgMutation.record ? msgMutation.record : (msgMutation as proto.ISyncdRecord)

		let key: ReturnType<typeof mutationKeys>
		try {
			key = await getKey(record.keyId!.id!)
		} catch (err) {
			// Missing-key errors must propagate so the orchestrator can park the
			// collection (Blocked) and retry when APP_STATE_SYNC_KEY_SHARE arrives.
			// Other errors → individual record corruption, skip and keep going.
			if (isMissingKeyError(err)) throw err
			continue
		}

		const content = record.value!.blob!
		const encContent = content.subarray(0, -32)
		const ogValueMac = content.subarray(-32)
		if (validateMacs) {
			const contentHmac = generateMac(operation!, encContent, record.keyId!.id!, key.valueMacKey)
			if (Buffer.compare(contentHmac, ogValueMac) !== 0) {
				// HMAC verification failed — skip this record
				continue
			}
		}

		let result: Uint8Array
		try {
			result = aesDecrypt(encContent, key.valueEncryptionKey)
		} catch {
			// decrypt failed — skip this record instead of aborting
			continue
		}

		const syncAction = proto.SyncActionData.decode(result)

		if (validateMacs) {
			const hmac = hmacSign(syncAction.index!, key.indexKey)
			if (Buffer.compare(hmac, record.index!.blob!) !== 0) {
				throw new Boom('HMAC index verification failed')
			}
		}

		const indexStr = Buffer.from(syncAction.index!).toString()
		onMutation({ syncAction, index: JSON.parse(indexStr) })

		ltGenerator.mix({
			indexMac: record.index!.blob!,
			valueMac: ogValueMac,
			operation: operation!
		})
	}

	return ltGenerator.finish()

	async function getKey(keyId: Uint8Array) {
		const base64Key = Buffer.from(keyId).toString('base64')

		const cached = derivedKeyCache.get(base64Key)
		if (cached) {
			return cached
		}

		const keyEnc = await getAppStateSyncKey(base64Key)
		if (!keyEnc) {
			throw new Boom(`failed to find key "${base64Key}" to decode mutation`, {
				data: { isMissingKey: true, msgMutations }
			})
		}

		const keys = mutationKeys(keyEnc.keyData!)
		derivedKeyCache.set(base64Key, keys)
		return keys
	}
}

export const decodeSyncdPatch = async (
	msg: proto.ISyncdPatch,
	name: WAPatchName,
	initialState: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey,
	onMutation: (mutation: ChatMutation) => void,
	validateMacs: boolean
) => {
	if (validateMacs) {
		const base64Key = Buffer.from(msg.keyId!.id!).toString('base64')
		const mainKeyObj = await getAppStateSyncKey(base64Key)
		if (!mainKeyObj) {
			throw new Boom(`failed to find key "${base64Key}" to decode patch`, { data: { isMissingKey: true, msg } })
		}

		const mainKey = mutationKeys(mainKeyObj.keyData!)
		const mutationmacs = msg.mutations!.map(mutation => mutation.record!.value!.blob!.slice(-32))

		const patchMac = generatePatchMac(
			msg.snapshotMac!,
			mutationmacs,
			toNumber(msg.version!.version),
			name,
			mainKey.patchMacKey
		)
		if (Buffer.compare(patchMac, msg.patchMac!) !== 0) {
			throw new Boom('Invalid patch mac')
		}
	}

	const result = await decodeSyncdMutations(msg.mutations!, initialState, getAppStateSyncKey, onMutation, validateMacs)
	return result
}

/**
 * Decode the `<sync>` IQ result returned by the app-state-sync endpoint.
 * When a collection's mutations are too large to fit inline, they're
 * carried as an `ExternalBlobReference`; we fetch the blob via
 * `downloadExternalBlob` — which in turn calls
 * `downloadContentFromMessage` to hit the WhatsApp media CDN.
 *
 * `host` is the optional per-socket media-CDN hostname (from
 * `suki.getMediaHost()`). Passing it threads through to the download so
 * we hit the correct shard for this socket's region; omit it and the
 * download falls back to `DEF_MEDIA_HOST` (`mmg.whatsapp.net`) which
 * may 400 on regions WhatsApp routed to a different host.
 */
export const extractSyncdPatches = async (result: BinaryNode, options: RequestInit, host?: string) => {
	const syncNode = getBinaryNodeChild(result, 'sync')
	const collectionNodes = getBinaryNodeChildren(syncNode, 'collection')

	const final = {} as {
		[T in WAPatchName]: { patches: proto.ISyncdPatch[]; hasMorePatches: boolean; snapshot?: proto.ISyncdSnapshot }
	}
	await Promise.all(
		collectionNodes.map(async collectionNode => {
			const patchesNode = getBinaryNodeChild(collectionNode, 'patches')

			const patches = getBinaryNodeChildren(patchesNode || collectionNode, 'patch')
			const snapshotNode = getBinaryNodeChild(collectionNode, 'snapshot')

			const syncds: proto.ISyncdPatch[] = []
			const name = collectionNode.attrs.name as WAPatchName

			const hasMorePatches = collectionNode.attrs.has_more_patches === 'true'

			let snapshot: proto.ISyncdSnapshot | undefined = undefined
			if (snapshotNode && !!snapshotNode.content) {
				if (!Buffer.isBuffer(snapshotNode)) {
					snapshotNode.content = Buffer.from(Object.values(snapshotNode.content))
				}

				const blobRef = proto.ExternalBlobReference.decode(snapshotNode.content as Buffer)
				const data = await downloadExternalBlob(blobRef, options, host)
				snapshot = proto.SyncdSnapshot.decode(data)
			}

			for (let { content } of patches) {
				if (content) {
					if (!Buffer.isBuffer(content)) {
						content = Buffer.from(Object.values(content))
					}

					const syncd = proto.SyncdPatch.decode(content)
					if (!syncd.version) {
						syncd.version = { version: +collectionNode.attrs.version! + 1 }
					}

					syncds.push(syncd)
				}
			}

			final[name] = { patches: syncds, hasMorePatches, snapshot }
		})
	)

	return final
}

export const downloadExternalBlob = async (blob: proto.IExternalBlobReference, options: RequestInit, host?: string) => {
	const stream = await downloadContentFromMessage(blob, 'md-app-state', { options, host })
	const bufferArray: Buffer[] = []
	for await (const chunk of stream) {
		bufferArray.push(chunk)
	}

	return Buffer.concat(bufferArray)
}

export const downloadExternalPatch = async (
	blob: proto.IExternalBlobReference,
	options: RequestInit,
	host?: string
) => {
	const buffer = await downloadExternalBlob(blob, options, host)
	const syncData = proto.SyncdMutations.decode(buffer)
	return syncData
}

export const decodeSyncdSnapshot = async (
	name: WAPatchName,
	snapshot: proto.ISyncdSnapshot,
	getAppStateSyncKey: FetchAppStateSyncKey,
	minimumVersionNumber: number | undefined,
	validateMacs = true,
	logger?: ILogger
) => {
	const newState = newLTHashState()
	newState.version = toNumber(snapshot.version!.version)

	const mutationMap: ChatMutationMap = {}
	const areMutationsRequired = typeof minimumVersionNumber === 'undefined' || newState.version > minimumVersionNumber

	// With BAILEYS_HYBRID_APPSTATE=1 the snapshot
	// decode runs in Rust and its structured statuses map onto this
	// function's TS control flow exactly (see decodeSyncdSnapshotHybrid).
	if (isHybridEnabled('appstate')) {
		const hybridResult = await decodeSyncdSnapshotHybrid(
			name,
			snapshot,
			getAppStateSyncKey,
			areMutationsRequired,
			validateMacs,
			logger
		)
		if (hybridResult) {
			return hybridResult
		}
	}

	const { hash, indexValueMap } = await decodeSyncdMutations(
		snapshot.records!,
		newState,
		getAppStateSyncKey,
		areMutationsRequired
			? mutation => {
					const index = mutation.syncAction.index?.toString()
					mutationMap[index!] = mutation
				}
			: () => {},
		validateMacs
	)
	newState.hash = hash
	newState.indexValueMap = indexValueMap

	if (validateMacs) {
		const base64Key = Buffer.from(snapshot.keyId!.id!).toString('base64')
		const keyEnc = await getAppStateSyncKey(base64Key)
		if (!keyEnc) {
			throw new Boom(`failed to find key "${base64Key}" to decode mutation`, { data: { isMissingKey: true } })
		}

		const result = mutationKeys(keyEnc.keyData!)
		const computedSnapshotMac = generateSnapshotMac(newState.hash, newState.version, name, result.snapshotMacKey)
		if (Buffer.compare(snapshot.mac!, computedSnapshotMac) !== 0) {
			// LTHash verification may fail when decodeSyncdMutations skipped undecryptable
			// records (poisoned server-side snapshot); the aggregate client hash diverges
			// from the server-computed mac. Fall through with a warning so the session stays
			// alive with partial state, symmetric to how decodePatches handles its own
			// LTHash mismatch a few lines below.
			logger?.warn(
				{ name, version: newState.version },
				'LTHash verification failed on snapshot, continuing with partial state'
			)
		}
	}

	return {
		state: newState,
		mutationMap
	}
}

export const decodePatches = async (
	name: WAPatchName,
	syncds: proto.ISyncdPatch[],
	initial: LTHashState,
	getAppStateSyncKey: FetchAppStateSyncKey,
	options: RequestInit,
	minimumVersionNumber?: number,
	logger?: ILogger,
	validateMacs = true,
	host?: string
) => {
	const newState: LTHashState = {
		...initial,
		indexValueMap: { ...initial.indexValueMap }
	}

	const mutationMap: ChatMutationMap = {}

	for (const syncd of syncds) {
		const { version, keyId, snapshotMac } = syncd
		if (syncd.externalMutations) {
			logger?.trace({ name, version }, 'downloading external patch')
			const ref = await downloadExternalPatch(syncd.externalMutations, options, host)
			logger?.debug({ name, version, mutations: ref.mutations.length }, 'downloaded external patch')
			syncd.mutations?.push(...ref.mutations)
		}

		const patchVersion = toNumber(version!.version)

		newState.version = patchVersion
		const shouldMutate = typeof minimumVersionNumber === 'undefined' || patchVersion > minimumVersionNumber

		// With BAILEYS_HYBRID_APPSTATE=1 the patch
		// decode runs in Rust and its structured statuses map onto this
		// loop's TS control flow exactly — same state adoption, same
		// warnings, same mutation clearing, same missing-key Booms
		// (see applySyncdPatchHybrid).
		let hybridSettled: 'none' | 'done' | 'continue' | 'break' = 'none'
		if (isHybridEnabled('appstate')) {
			const outcome = await applySyncdPatchHybrid(
				name,
				syncd,
				newState,
				getAppStateSyncKey,
				shouldMutate,
				validateMacs,
				logger,
				mutationMap
			)
			if (outcome !== 'fallback') {
				hybridSettled = outcome
			}
		}

		if (hybridSettled === 'done') {
			// clear memory used up by the mutations
			syncd.mutations = []
			continue
		}

		if (hybridSettled === 'continue') {
			continue
		}

		if (hybridSettled === 'break') {
			break
		}

		let decodeResult: { hash: Buffer; indexValueMap: LTHashState['indexValueMap'] }
		try {
			decodeResult = await decodeSyncdPatch(
				syncd,
				name,
				newState,
				getAppStateSyncKey,
				shouldMutate
					? mutation => {
							const index = mutation.syncAction.index?.toString()
							mutationMap[index!] = mutation
						}
					: () => {},
				validateMacs
			)
		} catch (err) {
			if (isMissingKeyError(err)) throw err
			logger?.warn({ name, version: patchVersion, error: (err as Error).message }, 'failed to decode patch, skipping')
			continue
		}

		newState.hash = decodeResult.hash
		newState.indexValueMap = decodeResult.indexValueMap

		if (validateMacs) {
			const base64Key = Buffer.from(keyId!.id!).toString('base64')
			const keyEnc = await getAppStateSyncKey(base64Key)
			if (!keyEnc) {
				throw new Boom(`failed to find key "${base64Key}" to decode mutation`, { data: { isMissingKey: true } })
			}

			const result = mutationKeys(keyEnc.keyData!)
			const computedSnapshotMac = generateSnapshotMac(newState.hash, newState.version, name, result.snapshotMacKey)
			if (Buffer.compare(snapshotMac!, computedSnapshotMac) !== 0) {
				logger?.warn(
					{ name, version: newState.version },
					'LTHash verification failed — throwing LTHashMismatchError so caller can resync from snapshot'
				)
				throw new LTHashMismatchError(name, newState.version)
			}
		}

		// clear memory used up by the mutations
		syncd.mutations = []
	}

	return { state: newState, mutationMap }
}

export const chatModificationToAppPatch = (mod: ChatModification, jid: string) => {
	const OP = proto.SyncdMutation.SyncdOperation
	const getMessageRange = (lastMessages: LastMessageList) => {
		let messageRange: proto.SyncActionValue.ISyncActionMessageRange
		if (Array.isArray(lastMessages)) {
			const lastMsg = lastMessages[lastMessages.length - 1]
			messageRange = {
				lastMessageTimestamp: lastMsg?.messageTimestamp,
				messages: lastMessages?.length
					? lastMessages.map(m => {
							if (!m.key?.id || !m.key?.remoteJid) {
								throw new Boom('Incomplete key', { statusCode: 400, data: m })
							}

							if (isJidGroup(m.key.remoteJid) && !m.key.fromMe && !m.key.participant) {
								throw new Boom('Expected not from me message to have participant', { statusCode: 400, data: m })
							}

							if (!m.messageTimestamp || !toNumber(m.messageTimestamp)) {
								throw new Boom('Missing timestamp in last message list', { statusCode: 400, data: m })
							}

							if (m.key.participant) {
								m.key.participant = jidNormalizedUser(m.key.participant)
							}

							return m
						})
					: undefined
			}
		} else {
			messageRange = lastMessages
		}

		return messageRange
	}

	let patch: WAPatchCreate
	if ('mute' in mod) {
		patch = {
			syncAction: {
				muteAction: {
					muted: !!mod.mute,
					muteEndTimestamp: mod.mute || undefined
				}
			},
			index: ['mute', jid],
			type: 'regular_high',
			apiVersion: 2,
			operation: OP.SET
		}
	} else if ('archive' in mod) {
		patch = {
			syncAction: {
				archiveChatAction: {
					archived: !!mod.archive,
					messageRange: getMessageRange(mod.lastMessages)
				}
			},
			index: ['archive', jid],
			type: 'regular_low',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('markRead' in mod) {
		patch = {
			syncAction: {
				markChatAsReadAction: {
					read: mod.markRead,
					messageRange: getMessageRange(mod.lastMessages)
				}
			},
			index: ['markChatAsRead', jid],
			type: 'regular_low',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('deleteForMe' in mod) {
		const { timestamp, key, deleteMedia } = mod.deleteForMe
		patch = {
			syncAction: {
				deleteMessageForMeAction: {
					deleteMedia,
					messageTimestamp: timestamp
				}
			},
			index: ['deleteMessageForMe', jid, key.id!, key.fromMe ? '1' : '0', '0'],
			type: 'regular_high',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('clear' in mod) {
		patch = {
			syncAction: {
				clearChatAction: {
					messageRange: getMessageRange(mod.lastMessages)
				}
			},
			index: ['clearChat', jid, '1' /*the option here is 0 when keep starred messages is enabled*/, '0'],
			type: 'regular_high',
			apiVersion: 6,
			operation: OP.SET
		}
	} else if ('pin' in mod) {
		patch = {
			syncAction: {
				pinAction: {
					pinned: !!mod.pin
				}
			},
			index: ['pin_v1', jid],
			type: 'regular_low',
			apiVersion: 5,
			operation: OP.SET
		}
	} else if ('contact' in mod) {
		patch = {
			syncAction: {
				contactAction: mod.contact || {}
			},
			index: ['contact', jid],
			type: 'critical_unblock_low',
			apiVersion: 2,
			operation: mod.contact ? OP.SET : OP.REMOVE
		}
	} else if ('disableLinkPreviews' in mod) {
		patch = {
			syncAction: {
				privacySettingDisableLinkPreviewsAction: mod.disableLinkPreviews || {}
			},
			index: ['setting_disableLinkPreviews'],
			type: 'regular',
			apiVersion: 8,
			operation: OP.SET
		}
	} else if ('star' in mod) {
		const key = mod.star.messages[0]!
		patch = {
			syncAction: {
				starAction: {
					starred: !!mod.star.star
				}
			},
			index: ['star', jid, key.id, key.fromMe ? '1' : '0', '0'],
			type: 'regular_low',
			apiVersion: 2,
			operation: OP.SET
		}
	} else if ('delete' in mod) {
		patch = {
			syncAction: {
				deleteChatAction: {
					messageRange: getMessageRange(mod.lastMessages)
				}
			},
			index: ['deleteChat', jid, '1'],
			type: 'regular_high',
			apiVersion: 6,
			operation: OP.SET
		}
	} else if ('pushNameSetting' in mod) {
		patch = {
			syncAction: {
				pushNameSetting: {
					name: mod.pushNameSetting
				}
			},
			index: ['setting_pushName'],
			type: 'critical_block',
			apiVersion: 1,
			operation: OP.SET
		}
	} else if ('quickReply' in mod) {
		patch = {
			syncAction: {
				quickReplyAction: {
					count: 0,
					deleted: mod.quickReply.deleted || false,
					keywords: [],
					message: mod.quickReply.message || '',
					shortcut: mod.quickReply.shortcut || ''
				}
			},
			index: ['quick_reply', mod.quickReply.timestamp || String(Math.floor(Date.now() / 1000))],
			type: 'regular',
			apiVersion: 2,
			operation: OP.SET
		}
	} else if ('addLabel' in mod) {
		patch = {
			syncAction: {
				labelEditAction: {
					name: mod.addLabel.name,
					color: mod.addLabel.color,
					predefinedId: mod.addLabel.predefinedId,
					deleted: mod.addLabel.deleted
				}
			},
			index: ['label_edit', mod.addLabel.id],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('addChatLabel' in mod) {
		patch = {
			syncAction: {
				labelAssociationAction: {
					labeled: true
				}
			},
			index: [LabelAssociationType.Chat, mod.addChatLabel.labelId, jid],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('removeChatLabel' in mod) {
		patch = {
			syncAction: {
				labelAssociationAction: {
					labeled: false
				}
			},
			index: [LabelAssociationType.Chat, mod.removeChatLabel.labelId, jid],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('addMessageLabel' in mod) {
		patch = {
			syncAction: {
				labelAssociationAction: {
					labeled: true
				}
			},
			index: [LabelAssociationType.Message, mod.addMessageLabel.labelId, jid, mod.addMessageLabel.messageId, '0', '0'],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else if ('removeMessageLabel' in mod) {
		patch = {
			syncAction: {
				labelAssociationAction: {
					labeled: false
				}
			},
			index: [
				LabelAssociationType.Message,
				mod.removeMessageLabel.labelId,
				jid,
				mod.removeMessageLabel.messageId,
				'0',
				'0'
			],
			type: 'regular',
			apiVersion: 3,
			operation: OP.SET
		}
	} else {
		throw new Boom('not supported')
	}

	patch.syncAction.timestamp = Date.now()

	return patch
}

export const processSyncAction = (
	syncAction: ChatMutation,
	ev: BaileysEventEmitter,
	me: Contact,
	initialSyncOpts?: InitialAppStateSyncOptions,
	logger?: ILogger
) => {
	const isInitialSync = !!initialSyncOpts
	const accountSettings = initialSyncOpts?.accountSettings

	logger?.trace({ syncAction, initialSync: !!initialSyncOpts }, 'processing sync action')

	const {
		syncAction: { value: action },
		index: [type, id, msgId, fromMe]
	} = syncAction

	if (action?.muteAction) {
		ev.emit('chats.update', [
			{
				id,
				muteEndTime: action.muteAction?.muted ? toNumber(action.muteAction.muteEndTimestamp) : null,
				conditional: getChatUpdateConditional(id!, undefined)
			}
		])
	} else if (action?.archiveChatAction || type === 'archive' || type === 'unarchive') {
		// okay so we've to do some annoying computation here
		// when we're initially syncing the app state
		// there are a few cases we need to handle
		// 1. if the account unarchiveChats setting is true
		//   a. if the chat is archived, and no further messages have been received -- simple, keep archived
		//   b. if the chat was archived, and the user received messages from the other person afterwards
		//		then the chat should be marked unarchved --
		//		we compare the timestamp of latest message from the other person to determine this
		// 2. if the account unarchiveChats setting is false -- then it doesn't matter,
		//	it'll always take an app state action to mark in unarchived -- which we'll get anyway
		const archiveAction = action?.archiveChatAction
		const isArchived = archiveAction ? archiveAction.archived : type === 'archive'
		// // basically we don't need to fire an "archive" update if the chat is being marked unarchvied
		// // this only applies for the initial sync
		// if(isInitialSync && !isArchived) {
		// 	isArchived = false
		// }

		const msgRange = !accountSettings?.unarchiveChats ? undefined : archiveAction?.messageRange
		// logger?.debug({ chat: id, syncAction }, 'message range archive')

		ev.emit('chats.update', [
			{
				id,
				archived: isArchived,
				conditional: getChatUpdateConditional(id!, msgRange)
			}
		])
	} else if (action?.markChatAsReadAction) {
		const markReadAction = action.markChatAsReadAction
		// basically we don't need to fire an "read" update if the chat is being marked as read
		// because the chat is read by default
		// this only applies for the initial sync
		const isNullUpdate = isInitialSync && markReadAction.read

		ev.emit('chats.update', [
			{
				id,
				unreadCount: isNullUpdate ? null : !!markReadAction?.read ? 0 : -1,
				conditional: getChatUpdateConditional(id!, markReadAction?.messageRange)
			}
		])
	} else if (action?.deleteMessageForMeAction || type === 'deleteMessageForMe') {
		ev.emit('messages.delete', {
			keys: [
				{
					remoteJid: id,
					id: msgId,
					fromMe: fromMe === '1'
				}
			]
		})
	} else if (action?.contactAction) {
		const results = processContactAction(action.contactAction, id, logger)
		emitSyncActionResults(ev, results)
	} else if (action?.pushNameSetting) {
		const name = action?.pushNameSetting?.name
		if (name && me?.name !== name) {
			ev.emit('creds.update', { me: { ...me, name } })
		}
	} else if (action?.pinAction) {
		ev.emit('chats.update', [
			{
				id,
				pinned: action.pinAction?.pinned ? toNumber(action.timestamp) : null,
				conditional: getChatUpdateConditional(id!, undefined)
			}
		])
	} else if (action?.unarchiveChatsSetting) {
		const unarchiveChats = !!action.unarchiveChatsSetting.unarchiveChats
		ev.emit('creds.update', { accountSettings: { unarchiveChats } })

		logger?.info(`archive setting updated => '${action.unarchiveChatsSetting.unarchiveChats}'`)
		if (accountSettings) {
			accountSettings.unarchiveChats = unarchiveChats
		}
	} else if (action?.starAction || type === 'star') {
		let starred = action?.starAction?.starred
		if (typeof starred !== 'boolean') {
			starred = syncAction.index[syncAction.index.length - 1] === '1'
		}

		ev.emit('messages.update', [
			{
				key: { remoteJid: id, id: msgId, fromMe: fromMe === '1' },
				update: { starred }
			}
		])
	} else if (action?.deleteChatAction || type === 'deleteChat') {
		if (!isInitialSync) {
			ev.emit('chats.delete', [id!])
		}
	} else if (action?.labelEditAction) {
		const { name, color, deleted, predefinedId } = action.labelEditAction

		ev.emit('labels.edit', {
			id: id!,
			name: name!,
			color: color!,
			deleted: deleted!,
			predefinedId: predefinedId ? String(predefinedId) : undefined
		})
	} else if (action?.labelAssociationAction) {
		ev.emit('labels.association', {
			type: action.labelAssociationAction.labeled ? 'add' : 'remove',
			association:
				type === LabelAssociationType.Chat
					? ({
							type: LabelAssociationType.Chat,
							chatId: syncAction.index[2],
							labelId: syncAction.index[1]
						} as ChatLabelAssociation)
					: ({
							type: LabelAssociationType.Message,
							chatId: syncAction.index[2],
							messageId: syncAction.index[3],
							labelId: syncAction.index[1]
						} as MessageLabelAssociation)
		})
	} else if (action?.localeSetting?.locale) {
		ev.emit('settings.update', { setting: 'locale', value: action.localeSetting.locale })
	} else if (action?.timeFormatAction) {
		ev.emit('settings.update', { setting: 'timeFormat', value: action.timeFormatAction })
	} else if (action?.pnForLidChatAction) {
		if (action.pnForLidChatAction.pnJid) {
			ev.emit('lid-mapping.update', { lid: id!, pn: action.pnForLidChatAction.pnJid })
		}
	} else if (action?.privacySettingRelayAllCalls) {
		ev.emit('settings.update', {
			setting: 'privacySettingRelayAllCalls',
			value: action.privacySettingRelayAllCalls
		})
	} else if (action?.statusPrivacy) {
		ev.emit('settings.update', { setting: 'statusPrivacy', value: action.statusPrivacy })
	} else if (action?.lockChatAction) {
		ev.emit('chats.lock', { id: id!, locked: !!action.lockChatAction.locked })
	} else if (action?.privacySettingDisableLinkPreviewsAction) {
		ev.emit('settings.update', {
			setting: 'disableLinkPreviews',
			value: action.privacySettingDisableLinkPreviewsAction
		})
	} else if (action?.notificationActivitySettingAction?.notificationActivitySetting) {
		ev.emit('settings.update', {
			setting: 'notificationActivitySetting',
			value: action.notificationActivitySettingAction.notificationActivitySetting
		})
	} else if (action?.lidContactAction) {
		ev.emit('contacts.upsert', [
			{
				id: id!,
				name:
					action.lidContactAction.fullName ||
					action.lidContactAction.firstName ||
					action.lidContactAction.username ||
					undefined,
				username: action.lidContactAction.username || undefined,
				lid: id!,
				phoneNumber: undefined
			}
		])
	} else if (action?.privacySettingChannelsPersonalisedRecommendationAction) {
		ev.emit('settings.update', {
			setting: 'channelsPersonalisedRecommendation',
			value: action.privacySettingChannelsPersonalisedRecommendationAction
		})
	} else {
		logger?.debug({ syncAction, id }, 'unprocessable update')
	}

	function getChatUpdateConditional(
		id: string,
		msgRange: proto.SyncActionValue.ISyncActionMessageRange | null | undefined
	): ChatUpdate['conditional'] {
		return isInitialSync
			? data => {
					const chat = data.historySets.chats[id] || data.chatUpserts[id]
					if (chat) {
						return msgRange ? isValidPatchBasedOnMessageRange(chat, msgRange) : true
					}
				}
			: undefined
	}

	function isValidPatchBasedOnMessageRange(
		chat: Chat,
		msgRange: proto.SyncActionValue.ISyncActionMessageRange | null | undefined
	) {
		const lastMsgTimestamp = Number(msgRange?.lastMessageTimestamp || msgRange?.lastSystemMessageTimestamp || 0)
		const chatLastMsgTimestamp = Number(chat?.lastMessageRecvTimestamp || 0)
		return lastMsgTimestamp >= chatLastMsgTimestamp
	}
}
