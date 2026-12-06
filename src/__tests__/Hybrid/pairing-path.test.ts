/**
 * Pairing-path regression pins (401-at-pairing investigation).
 *
 * A live test reported DisconnectReason.loggedOut (401) around QR
 * pairing on the hybrid build. The systematic audit compared every
 * hybrid wiring change that executes in the pairing window against
 * stock 7.0.2. These tests pin the two encoding facts the audit
 * established, so a future change cannot silently invalidate them:
 *
 * 1. The pair-success reply stanza (the one stanza the client MUST
 *    send correctly for the server to complete registration) encodes
 *    byte-identically on the stock path, on the wired path at the
 *    default codec threshold, and with the Rust codec forced.
 * 2. That reply is far below the codec size threshold, so at default
 *    configuration it never leaves the TS encoder in the first place.
 */
import { proto } from '../../../WAProto'
import { WA_ADV_ACCOUNT_SIG_PREFIX } from '../../Defaults'
import { Curve, hmacSign, initAuthCreds } from '../../Utils'
import { configureSuccessfulPairing } from '../../Utils/validate-connection'
import { encodeBinaryNode, type BinaryNode } from '../../WABinary'

const buildPairSuccessReply = (): BinaryNode => {
	const creds = initAuthCreds()
	const accountSignatureKeyPair = Curve.generateKeyPair()
	const deviceDetails = proto.ADVDeviceIdentity.encode({
		rawId: 1,
		timestamp: 1765000000,
		keyIndex: 1,
		accountType: 0,
		deviceType: 0
	}).finish()
	const accountSignature = Curve.sign(
		accountSignatureKeyPair.private,
		Buffer.concat([WA_ADV_ACCOUNT_SIG_PREFIX, deviceDetails, creds.signedIdentityKey.public])
	)
	const account = proto.ADVSignedDeviceIdentity.encode({
		details: deviceDetails,
		accountSignatureKey: accountSignatureKeyPair.public,
		accountSignature
	}).finish()
	const hmacNode = proto.ADVSignedDeviceIdentityHMAC.encode({
		details: account,
		hmac: hmacSign(account, Buffer.from(creds.advSecretKey, 'base64'))
	}).finish()
	const stanza: BinaryNode = {
		tag: 'iq',
		attrs: { id: 'probe.1', from: 's.whatsapp.net', type: 'result' },
		content: [
			{
				tag: 'pair-success',
				attrs: {},
				content: [
					{ tag: 'device-identity', attrs: {}, content: hmacNode },
					{ tag: 'platform', attrs: { name: 'android' } },
					{
						tag: 'device',
						attrs: { jid: '6281200000000:42@s.whatsapp.net', lid: '100000000000042@lid' }
					}
				]
			}
		]
	}
	const { reply } = configureSuccessfulPairing(stanza, creds)
	return reply
}

describe('pairing path: pair-success reply encoding', () => {
	const ENV_KEYS = ['BAILEYS_HYBRID_CODEC', 'BAILEYS_HYBRID_CODEC_MIN_BYTES'] as const
	let saved: Record<string, string | undefined>

	beforeEach(() => {
		saved = {}
		for (const k of ENV_KEYS) {
			saved[k] = process.env[k]
			delete process.env[k]
		}
	})

	afterEach(() => {
		for (const k of ENV_KEYS) {
			if (saved[k] === undefined) {
				delete process.env[k]
			} else {
				process.env[k] = saved[k]
			}
		}
	})

	it('encodes byte-identically on stock, wired-default and forced-Rust paths', () => {
		const reply = buildPairSuccessReply()
		const stock = encodeBinaryNode(reply)

		process.env.BAILEYS_HYBRID_CODEC = '1'
		const wiredDefault = encodeBinaryNode(reply)

		process.env.BAILEYS_HYBRID_CODEC_MIN_BYTES = '0'
		const forcedRust = encodeBinaryNode(reply)

		expect(wiredDefault.equals(stock)).toBe(true)
		expect(forcedRust.equals(stock)).toBe(true)
	})

	it('stays below the default codec threshold (TS encoder at default config)', () => {
		const reply = buildPairSuccessReply()
		const stock = encodeBinaryNode(reply)
		// the bridge threshold compares the estimated flat size; the
		// encoded stanza length is its upper bound, far under the
		// 512 default for any realistic pair-success reply
		expect(stock.length).toBeLessThan(512)
	})
})
