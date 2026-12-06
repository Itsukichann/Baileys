import { DEFAULT_CONNECTION_CONFIG } from '../Defaults'
import type { UserFacingSocketConfig } from '../Types'
import { makeCommunitiesSocket } from './communities'

// export the last socket layer
const makeWASocket = (config: UserFacingSocketConfig) => {
	const newConfig = {
		...DEFAULT_CONNECTION_CONFIG,
		...config
	}

	const suki = makeCommunitiesSocket(newConfig)
	// the socket layers copy each other with `...suki`, which turns getters into the
	// value they had when the socket was created; define the live ones on the final object
	// (only `user`; the `status` getter belongs to the deferred opt-in lifecycle
	// and is intentionally not ported)
	const { creds } = suki.authState
	return Object.defineProperties(suki, {
		user: {
			get: () => creds.me,
			enumerable: true,
			configurable: true
		}
	}) as typeof suki
}

export default makeWASocket
