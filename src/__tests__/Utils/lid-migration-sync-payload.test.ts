/**
 * The LID migration sync payload is decoded from a local protobuf
 * definition (see `src/Utils/lid-migration-payload.ts`), because WhatsApp
 * removed the generated `LIDMigrationMappingSyncPayload` message from the
 * WA schema. The wire bytes below are hand-built with an independent varint
 * encoder and cross-checked against protobufjs' own encoder.
 */
import { decodeLIDMigrationMappingSyncPayload } from '../../Utils/lid-migration-payload'

const payloadBytes = Buffer.from(
	'0a1808d2a585b6e7b60110f9beb7b088891c18b4f6fcf3b9ba160a0d0894aa9de62c10f6c0d6c493101080f09dc706',
	'hex'
)

describe('decodeLIDMigrationMappingSyncPayload', () => {
	it('decodes mappings and the migration timestamp', () => {
		expect(decodeLIDMigrationMappingSyncPayload(payloadBytes)).toEqual({
			pnToLidMappings: [
				{ pn: 6281234567890, assignedLid: 123456789012345, latestLid: 98765432109876 },
				{ pn: 12025550100, assignedLid: 555000111222, latestLid: 0 }
			],
			chatDbMigrationTimestamp: 1760000000
		})
	})

	it('returns null for malformed bytes and missing input', () => {
		expect(decodeLIDMigrationMappingSyncPayload(Uint8Array.from([0x0a, 0x03, 0x08, 0x80]))).toBeNull()
		expect(decodeLIDMigrationMappingSyncPayload(Uint8Array.from([0x0f]))).toBeNull()
		expect(decodeLIDMigrationMappingSyncPayload(null)).toBeNull()
		expect(decodeLIDMigrationMappingSyncPayload(undefined)).toBeNull()
	})

	it('returns null when an entry carries no usable identity', () => {
		// One mapping with pn 0 and assignedLid 5: no usable phone number.
		expect(decodeLIDMigrationMappingSyncPayload(Buffer.from('0a0408001005', 'hex'))).toBeNull()
	})

	it('returns an empty result for empty bytes', () => {
		expect(decodeLIDMigrationMappingSyncPayload(new Uint8Array(0))).toEqual({
			pnToLidMappings: [],
			chatDbMigrationTimestamp: 0
		})
	})
})
