/**
 * Decodes the inner payload of a LID migration mapping sync protocol message.
 *
 * WhatsApp removed the `LIDMigrationMappingSyncPayload` and
 * `LIDMigrationMapping` messages from the WA schema, so the generated WAProto
 * code no longer contains them. The server still sends the wrapping
 * `LIDMigrationMappingSyncMessage`, whose `encodedMappingPayload` bytes keep
 * the old wire layout, so this module decodes those bytes with a local
 * protobuf definition mirroring that layout exactly:
 *
 *   message LIDMigrationMapping {
 *     uint64 pn = 1;
 *     uint64 assignedLid = 2;
 *     optional uint64 latestLid = 3;
 *   }
 *   message LIDMigrationMappingSyncPayload {
 *     repeated LIDMigrationMapping pnToLidMappings = 1;
 *     optional uint64 chatDbMigrationTimestamp = 2;
 *   }
 *
 * Decoded uint64 values are normalized to plain numbers with `toNumber`.
 * The raw decode yields Long objects when protobufjs' global Long is
 * configured, and a Long zero is truthy — passing raw values through would
 * break the caller's `latestLid || assignedLid` fallback, because an absent
 * `latestLid` must stay falsy (as the old generated code's `null` prototype
 * default did). Normalization also makes the result independent of the
 * global Long configuration. Identifiers here are E.164/LID values of at
 * most 15 digits, below 2^53, so `toNumber` is exact for every value this
 * payload can carry in practice.
 */
import protobuf from 'protobufjs'
import type Long from 'long'
import { toNumber } from './generics'

export type LIDMigrationMapping = {
	pn: number
	assignedLid: number
	latestLid: number
}

export type LIDMigrationMappingSyncPayload = {
	pnToLidMappings: LIDMigrationMapping[]
	chatDbMigrationTimestamp: number
}

const syncPayloadType = protobuf.Root.fromJSON({
	nested: {
		proto: {
			nested: {
				LIDMigrationMapping: {
					fields: {
						pn: { type: 'uint64', id: 1 },
						assignedLid: { type: 'uint64', id: 2 },
						latestLid: { type: 'uint64', id: 3 }
					}
				},
				LIDMigrationMappingSyncPayload: {
					fields: {
						pnToLidMappings: { rule: 'repeated', type: 'LIDMigrationMapping', id: 1 },
						chatDbMigrationTimestamp: { type: 'uint64', id: 2 }
					}
				}
			}
		}
	}
}).lookupType('proto.LIDMigrationMappingSyncPayload')

/** Converts a decoded uint64 (Long or number) to a finite non-negative number, or null. */
const toValidNumber = (value: unknown): number | null => {
	if (typeof value === 'number') {
		return Number.isFinite(value) && value >= 0 ? value : null
	}

	if (typeof value === 'object' && value !== null && 'toNumber' in value && typeof value.toNumber === 'function') {
		const num = toNumber(value as Long)
		return Number.isFinite(num) && num >= 0 ? num : null
	}

	return null
}

/** Returns `value` as a number, defaulting an absent value to 0, or null when unusable. */
const toNumberOrZero = (value: unknown): number | null => {
	if (value === undefined || value === null) {
		return 0
	}

	return toValidNumber(value)
}

/**
 * Decodes `encodedMappingPayload` bytes into normalized mappings. Never
 * throws: malformed bytes, a non-array mapping list, or any unusable entry
 * yields null so the caller can skip the sync message.
 */
export const decodeLIDMigrationMappingSyncPayload = (
	bytes: Uint8Array | null | undefined
): LIDMigrationMappingSyncPayload | null => {
	try {
		if (!bytes || !(bytes instanceof Uint8Array)) {
			return null
		}

		const message = syncPayloadType.decode(bytes) as unknown as {
			pnToLidMappings?: unknown
			chatDbMigrationTimestamp?: unknown
		}

		if (typeof message !== 'object' || message === null) {
			return null
		}

		const rawMappings = message.pnToLidMappings ?? []
		if (!Array.isArray(rawMappings)) {
			return null
		}

		const pnToLidMappings: LIDMigrationMapping[] = []
		for (const entry of rawMappings) {
			if (typeof entry !== 'object' || entry === null) {
				return null
			}

			const mapping = entry as { pn?: unknown; assignedLid?: unknown; latestLid?: unknown }
			const pn = toValidNumber(mapping.pn)
			const assignedLid = toNumberOrZero(mapping.assignedLid)
			const latestLid = toNumberOrZero(mapping.latestLid)
			// A mapping is usable only with a real phone number and a
			// resolvable LID; proto3 scalars default to 0 when absent, so a
			// zero here means the entry carries no usable identity.
			if (pn === null || pn <= 0 || assignedLid === null || latestLid === null) {
				return null
			}

			if (assignedLid <= 0 && latestLid <= 0) {
				return null
			}

			pnToLidMappings.push({ pn, assignedLid, latestLid })
		}

		const chatDbMigrationTimestamp = toNumberOrZero(message.chatDbMigrationTimestamp)
		if (chatDbMigrationTimestamp === null) {
			return null
		}

		return { pnToLidMappings, chatDbMigrationTimestamp }
	} catch {
		return null
	}
}
