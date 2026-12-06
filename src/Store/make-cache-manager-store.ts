import type { Store } from 'cache-manager'
import { caching } from 'cache-manager'
import { proto } from '../../WAProto/index.js'
import type { AuthenticationCreds, AuthenticationState, SignalDataTypeMap } from '../Types'
import { BufferJSON, initAuthCreds } from '../Utils'
import logger from '../Utils/logger'

export const makeCacheManagerAuthState = async (
	store: Store,
	sessionKey: string
): Promise<{ clearState: () => Promise<void>; saveCreds: () => Promise<void>; state: AuthenticationState }> => {
	const defaultKey = (file: string) => `${sessionKey}:${file}`
	const databaseConn = await caching(store)

	const writeData = async (file: string, data: unknown) => {
		let ttl: number | undefined
		if (file === 'creds') {
			ttl = 63115200 // 2 years
		}

		await databaseConn.set(defaultKey(file), JSON.stringify(data, BufferJSON.replacer), ttl)
	}

	const readData = async (file: string): Promise<unknown> => {
		try {
			const data = await databaseConn.get<string>(defaultKey(file))
			if (data) {
				return JSON.parse(data, BufferJSON.reviver)
			}

			return null
		} catch (error) {
			logger.error({ err: error }, 'failed to read auth state from cache')
			return null
		}
	}

	const removeData = async (file: string) => {
		try {
			await databaseConn.del(defaultKey(file))
		} catch {
			logger.error({ file, sessionKey }, 'failed to remove auth state from cache')
		}
	}

	const clearState = async () => {
		try {
			const keys = await databaseConn.store.keys(`${sessionKey}*`)
			await Promise.all(keys.map(async key => databaseConn.del(key)))
		} catch {}
	}

	// Stored credentials arrive as decoded JSON, so their shape is asserted here.
	const creds = ((await readData('creds')) as AuthenticationCreds | null) || initAuthCreds()

	return {
		clearState,
		saveCreds: () => writeData('creds', creds),
		state: {
			creds,
			keys: {
				get: async (type, ids) => {
					const data: { [id: string]: SignalDataTypeMap[typeof type] } = {}
					await Promise.all(
						ids.map(async id => {
							const value = await readData(`${type}-${id}`)
							// Absent keys are kept as null, matching the file-based
							// auth state, where a missing entry also decodes to null.
							data[id] = (
								type === 'app-state-sync-key' && value
									? proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>)
									: value
							) as SignalDataTypeMap[typeof type]
						})
					)
					return data
				},
				set: async data => {
					const tasks: Promise<void>[] = []
					for (const category in data) {
						for (const id in data[category as keyof SignalDataTypeMap]) {
							const value = data[category as keyof SignalDataTypeMap]![id]
							const key = `${category}-${id}`
							tasks.push(value ? writeData(key, value) : removeData(key))
						}
					}

					await Promise.all(tasks)
				}
			}
		}
	}
}
