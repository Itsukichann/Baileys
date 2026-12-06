import Long from 'long'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { proto } from '../../WAProto/index.js'
import { MEDIA_HKDF_KEY_MAPPING, type MediaType } from '../Defaults/index.js'
import type {
	Chat,
	ChatMutation,
	Contact,
	KeyPair,
	LIDMapping,
	LTHashState,
	NoiseCertificateRoot,
	WAMessage,
	WAPatchCreate,
	WAPatchName
} from '../Types/index.js'
import type { ILogger } from '../Utils/logger.js'
import { makeNoiseHandler, verifyNoiseCertificateChain } from '../Utils/noise-handler.js'
import { type BinaryNode, decodeBinaryNode, encodeBinaryNode } from '../WABinary/index.js'
import { PROTO_ENUMS, PROTO_SCHEMA, type ProtoFieldTuple } from './proto-schema.js'

/**
 * Task 1 bridge skeleton between TypeScript and the Rust `ConnectionCore`.
 *
 * Design rules honoured here:
 * - B4/B6: TS holds only an opaque numeric core id, never Rust internals.
 * - Per-module feature flags: a hybrid module is active only when the
 *   native addon is present AND `BAILEYS_HYBRID_<MODULE>=1` is set.
 * - Pure-TS fallback: when either condition fails, callers keep the
 *   existing TypeScript path — `createHybridCore` returns `null`.
 */

type NativeCoreBindings = {
	createCore: () => bigint
	destroyCore: (id: bigint) => boolean
	coreCount: () => number
	ping: (id: bigint, data: Buffer) => Buffer
	testPanic: (id: bigint) => void
	encodeNodeStanzaInto?: (flat: Buffer, out: Buffer) => number
	encodeNodeStanzaSize?: (flat: Buffer) => number
	decodeNodeStanzaInto?: (stanza: Buffer, out: Buffer) => number
	decodeNodeStanzaSize?: (stanza: Buffer) => number
	noiseInit?: (
		id: bigint,
		ephemeralPrivate: Buffer,
		ephemeralPublic: Buffer,
		noiseHeader: Buffer,
		routingInfo: Buffer | undefined,
		certRootPublic: Buffer | undefined,
		certRootSerial: number | undefined
	) => boolean
	noiseAuthenticate?: (id: bigint, data: Buffer) => boolean
	noiseMixIntoKey?: (id: bigint, data: Buffer) => boolean
	noiseProcessHandshakeInto?: (
		id: bigint,
		serverEphemeral: Buffer,
		serverStatic: Buffer,
		serverPayload: Buffer,
		noisePrivate: Buffer,
		noisePublic: Buffer,
		out: Buffer
	) => number
	noiseEncryptInto?: (id: bigint, data: Buffer, out: Buffer) => number
	noiseDecryptInto?: (id: bigint, data: Buffer, out: Buffer) => number
	noiseFinishInit?: (id: bigint) => boolean
	noiseEncodeFrameInto?: (id: bigint, data: Buffer, out: Buffer) => number
	noiseFeedBytesInto?: (id: bigint, chunk: Buffer, out: Buffer) => number
	noisePendingSize?: (id: bigint) => number
	noiseVerifyCertChain?: (
		certChain: Buffer,
		serverStatic: Buffer,
		rootPublic: Buffer | undefined,
		rootSerial: number | undefined
	) => boolean
	protoEncodeInto?: (flat: Buffer, out: Buffer) => number
	protoEncodeSize?: (flat: Buffer) => number
	protoDecodeInto?: (typeName: string, wire: Buffer, out: Buffer) => number
	protoDecodeSize?: (typeName: string, wire: Buffer) => number
	signalCallInto?: (id: bigint, op: string, header: Buffer, data: Buffer, out: Buffer) => number
	mediaKeys?: (mediaKey: Buffer, info: string, out: Buffer) => number
	mediaEncryptFullInto?: (mediaKey: Buffer, info: string, data: Buffer, out: Buffer) => number
	mediaEncryptFullSize?: (mediaKey: Buffer, info: string, data: Buffer) => number
	mediaDecryptInto?: (mediaKey: Buffer, info: string, data: Buffer, out: Buffer) => number
	mediaDecryptSize?: (mediaKey: Buffer, info: string, data: Buffer) => number
	mediaEncryptBegin?: (id: bigint, mediaKey: Buffer, info: string) => bigint
	mediaDecryptBegin?: (id: bigint, mediaKey: Buffer, info: string) => bigint
	mediaEncryptUpdateInto?: (id: bigint, session: bigint, chunk: Buffer, out: Buffer) => number
	mediaDecryptUpdateInto?: (id: bigint, session: bigint, chunk: Buffer, out: Buffer) => number
	mediaEncryptFinishInto?: (id: bigint, session: bigint, out: Buffer) => number
	mediaDecryptFinishInto?: (id: bigint, session: bigint, out: Buffer) => number
	mediaSessionDestroy?: (id: bigint, session: bigint) => boolean
	historyBegin?: (
		id: bigint,
		maxInflatedBytes: number,
		batchMaxRecords: number,
		batchMaxBytes: number,
		queueMaxBytes: number
	) => bigint
	historyFeed?: (id: bigint, session: bigint, chunk: Buffer) => boolean
	historyFinish?: (id: bigint, session: bigint) => boolean
	historyStatus?: (id: bigint, session: bigint) => string
	historyNextBatchInto?: (id: bigint, session: bigint, out: Buffer) => number
	historySessionDestroy?: (id: bigint, session: bigint) => boolean
	appStatePatchInto?: (input: Buffer, out: Buffer) => number
	appStatePatchSize?: (input: Buffer) => number
	appStateSnapshotInto?: (input: Buffer, out: Buffer) => number
	appStateSnapshotSize?: (input: Buffer) => number
	appStateEncodePatchInto?: (input: Buffer, out: Buffer) => number
	appStateEncodePatchSize?: (input: Buffer) => number
	compressionInflateBegin?: (id: bigint, format: string, maxOutputBytes: number) => bigint
	compressionDeflateBegin?: (id: bigint, format: string, level: number) => bigint
	compressionInflateUpdateInto?: (id: bigint, session: bigint, chunk: Buffer, out: Buffer) => number
	compressionDeflateUpdateInto?: (id: bigint, session: bigint, chunk: Buffer, out: Buffer) => number
	compressionInflateFinishInto?: (id: bigint, session: bigint, out: Buffer) => number
	compressionDeflateFinishInto?: (id: bigint, session: bigint, out: Buffer) => number
	compressionSessionDestroy?: (id: bigint, session: bigint) => boolean
}

let cachedNative: NativeCoreBindings | null | undefined

const loadNative = (): NativeCoreBindings | null => {
	if (cachedNative !== undefined) {
		return cachedNative
	}

	const require = createRequire(import.meta.url)
	// lib/Hybrid/bridge.js -> <package root>/native/...
	const nativeDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'native')
	// Resolution order: a locally built addon first (native/index.node,
	// produced by native/build.sh or copied there by the postinstall
	// script), then the bundled prebuild for this platform/arch
	// (native/prebuilds/<platform>-<arch>/index.node). If neither loads,
	// every hybrid path silently stays on the stock TS implementation.
	const candidates = [
		join(nativeDir, 'index.node'),
		join(nativeDir, 'prebuilds', `${process.platform}-${process.arch}`, 'index.node')
	]

	for (const candidate of candidates) {
		try {
			cachedNative = require(candidate) as NativeCoreBindings
			return cachedNative
		} catch {
			// try the next candidate
		}
	}

	cachedNative = null

	return cachedNative
}

/** Whether the native addon is built and loadable at all. */
export const isNativeAvailable = (): boolean => loadNative() !== null

/**
 * Whether one hybrid module (e.g. 'codec', 'noise', 'signal') is enabled:
 * native present and its `BAILEYS_HYBRID_<MODULE>` flag set to '1'.
 * Default for every module is off.
 */
export const isHybridEnabled = (module: string): boolean => {
	if (!isNativeAvailable()) {
		return false
	}

	return process.env[`BAILEYS_HYBRID_${module.toUpperCase()}`] === '1'
}

/** Opaque handle to a Rust ConnectionCore. `null` means: use the TS path. */
export type HybridCoreHandle = {
	readonly coreId: bigint
	ping: (data: Buffer) => Buffer
	destroy: () => boolean
}

/**
 * Create a ConnectionCore for a module, or return `null` when the module's
 * flag is off or native is unavailable (pure-TS fallback, B-adjacent flag
 * rule from Task 1).
 */
export const createHybridCore = (module: string): HybridCoreHandle | null => {
	if (!isHybridEnabled(module)) {
		return null
	}

	const native = loadNative()!
	const coreId = native.createCore()
	return {
		coreId,
		ping: (data: Buffer) => native.ping(coreId, data),
		destroy: () => native.destroyCore(coreId)
	}
}

/** Test-only: lets the smoke test prove a Rust panic cannot kill Node. */
export const __testNativePanic = (coreId: bigint): void => {
	loadNative()!.testPanic(coreId)
}

/**
 * Call a native stateless `*Into` export with a caller-provided output
 * buffer (the R-3 transit ruling: returning a Vec through napi costs
 * ~3 us/KB; writing into our buffer costs ~3 us total at 64 KB). First
 * try uses a size estimate; on a 0 (too small) the exact size is
 * queried via the matching `*Size` export and the call retried once.
 * Shared by the codec (R-1 retrofit) and proto (R-3) paths; the
 * stateful noise ops use `callNoiseInto` in their section instead,
 * because they cannot be re-run for sizing.
 */
const callInto = (
	intoFn: (input: Buffer, out: Buffer) => number,
	sizeFn: (input: Buffer) => number,
	input: Buffer,
	estimate: number
): Buffer => {
	let out = Buffer.allocUnsafe(Math.max(estimate, 64))
	let written = intoFn(input, out)
	if (written === 0) {
		out = Buffer.allocUnsafe(sizeFn(input))
		written = intoFn(input, out)
		if (written === 0) {
			throw new Error('native into-call still reports a too-small buffer after exact sizing')
		}
	}

	return out.subarray(0, written)
}

// ---------------------------------------------------------------------------
// R-1: WABinary codec over the WBF1 flat format.
//
// One crossing per stanza (B1): the whole BinaryNode tree is serialized
// into ONE flat buffer here, and the Rust codec consumes/produces that
// same layout — no per-field marshaling. Layout (all integers big-endian):
//   magic 'WBF1'
//   node := u8 contentKind (0 none, 1 string, 2 bytes, 3 children)
//           str tag, u32 attrCount, (str key, str value)*
//           content := str | (u32 len + raw bytes) | (u32 childCount + node*)
//   str  := u32 byteLen + utf8 bytes
// ---------------------------------------------------------------------------

const FLAT_MAGIC = Buffer.from('WBF1')

const validAttrs = (n: BinaryNode): [string, string][] => {
	// Mirror the TS encoder's attr filter (undefined/null dropped).
	const entries = Object.entries(n.attrs || {}).filter(([, v]) => typeof v !== 'undefined' && v !== null)
	for (const [, v] of entries) {
		if (typeof v !== 'string') {
			throw new TypeError('flattenNode: attr values must be strings (BinaryNode contract)')
		}
	}

	return entries
}

const contentKind = (n: BinaryNode): 0 | 1 | 2 | 3 => {
	const content = n.content
	return typeof content === 'undefined' ? 0 : typeof content === 'string' ? 1 : content instanceof Uint8Array ? 2 : 3
}

/** Serialize a BinaryNode tree into the WBF1 flat format. */
export const flattenNode = (node: BinaryNode): Buffer => {
	// Single pass into a growable buffer (doubling from 16 KB). The first
	// R-1 implementation allocated a Buffer per string (flattening became
	// the bridge bottleneck); the second measured the tree in a separate
	// pass (still ~2 walks). One walk, one allocation for typical stanza
	// sizes, is the fastest of the three.
	let buf = Buffer.allocUnsafe(16 * 1024)
	let pos = 0
	const ensure = (n: number) => {
		if (pos + n > buf.length) {
			const bigger = Buffer.allocUnsafe(Math.max(buf.length * 2, pos + n))
			buf.copy(bigger, 0, 0, pos)
			buf = bigger
		}
	}

	const writeU32 = (v: number) => {
		ensure(4)
		buf.writeUInt32BE(v, pos)
		pos += 4
	}

	const writeStr = (s: string) => {
		const len = Buffer.byteLength(s, 'utf-8')
		writeU32(len)
		ensure(len)
		pos += buf.write(s, pos, 'utf-8')
	}

	ensure(FLAT_MAGIC.length)
	FLAT_MAGIC.copy(buf, pos)
	pos += FLAT_MAGIC.length
	const writeNode = (n: BinaryNode): void => {
		const kind = contentKind(n)
		ensure(1)
		buf[pos++] = kind
		writeStr(n.tag)
		const attrs = validAttrs(n)
		writeU32(attrs.length)
		for (const [k, v] of attrs) {
			writeStr(k)
			writeStr(v)
		}

		if (kind === 1) {
			writeStr(n.content as string)
		} else if (kind === 2) {
			const bytes = n.content as Uint8Array
			writeU32(bytes.length)
			ensure(bytes.length)
			buf.set(bytes, pos)
			pos += bytes.length
		} else if (kind === 3) {
			const children = n.content as BinaryNode[]
			writeU32(children.length)
			for (const child of children) {
				writeNode(child)
			}
		}
	}

	writeNode(node)
	return buf.subarray(0, pos)
}

/** Rebuild a BinaryNode tree from the WBF1 flat format. */
export const unflattenNode = (buf: Buffer): BinaryNode => {
	if (buf.length < 4 || !buf.subarray(0, 4).equals(FLAT_MAGIC)) {
		throw new Error('unflattenNode: missing WBF1 magic')
	}

	let pos = 4
	const readU32 = (): number => {
		// Manual shifts: readUInt32BE per string was a measurable cost in
		// the R-1 unflatten profile.
		const v = ((buf[pos]! << 24) | (buf[pos + 1]! << 16) | (buf[pos + 2]! << 8) | buf[pos + 3]!) >>> 0
		pos += 4
		return v
	}

	const readStr = (): string => {
		const len = readU32()
		// Decode in place: subarray() would allocate a view per string.
		const s = buf.toString('utf-8', pos, pos + len)
		pos += len
		return s
	}

	const readNode = (): BinaryNode => {
		const kind = buf[pos++]!
		const tag = readStr()
		const attrCount = readU32()
		const attrs: BinaryNode['attrs'] = {}
		for (let i = 0; i < attrCount; i++) {
			const k = readStr()
			attrs[k] = readStr()
		}

		let content: BinaryNode['content']
		if (kind === 1) {
			content = readStr()
		} else if (kind === 2) {
			const len = readU32()
			// A view, not a copy — the TS decoder likewise returns slices of
			// its input buffer, so callers must not mutate the result.
			content = buf.subarray(pos, pos + len)
			pos += len
		} else if (kind === 3) {
			const count = readU32()
			content = Array.from({ length: count }, () => readNode())
		}

		return { tag, attrs, content }
	}

	return readNode()
}

/**
 * Encode crossover, measured in the R-1 tidy-up (bench/codec-bench-
 * crossover.mjs, median of 3, same methodology as Task 0): below ~500
 * flattened WBF1 bytes the fixed bridge cost (flatten + napi crossing)
 * outweighs the Rust codec — ack (113 flat B) ran at 0.37x TS, text-1to1
 * (349 flat B) at 0.80x, fanout-1 (434 flat B) at 0.98x. Every measured
 * workload at or above 653 flat bytes won by at least 1.35x. The default
 * threshold sits between those bands, at 512 flat bytes; override with
 * `BAILEYS_HYBRID_CODEC_MIN_BYTES` (compared against the estimated
 * flattened length from `estimatedFlatLength` — the encoded size itself
 * would require running the TS encoder first, defeating the decision).
 */
export const DEFAULT_CODEC_MIN_BYTES = 512

export const getCodecMinBytes = (): number => {
	const raw = process.env.BAILEYS_HYBRID_CODEC_MIN_BYTES
	if (raw === undefined) {
		return DEFAULT_CODEC_MIN_BYTES
	}

	const parsed = Number.parseInt(raw, 10)
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CODEC_MIN_BYTES
}

export type CodecRoutingStats = {
	rustEncode: number
	tsEncode: number
	rustDecode: number
	tsDecode: number
	nativeFallbacks: number
}

const codecStats: CodecRoutingStats = { rustEncode: 0, tsEncode: 0, rustDecode: 0, tsDecode: 0, nativeFallbacks: 0 }

export const getCodecRoutingStats = (): CodecRoutingStats => ({ ...codecStats })

export const resetCodecRoutingStats = (): void => {
	codecStats.rustEncode = 0
	codecStats.tsEncode = 0
	codecStats.rustDecode = 0
	codecStats.tsDecode = 0
	codecStats.nativeFallbacks = 0
}

type EncodeNodeStanzaFn = (flat: Buffer) => Buffer

let encodeOverrideForTesting: EncodeNodeStanzaFn | null = null

/** Test-only: replace the native encode entry point (e.g. with a throwing stub to prove the TS fallback). Pass `null` to restore. */
export const __setEncodeNodeStanzaForTesting = (fn: EncodeNodeStanzaFn | null): void => {
	encodeOverrideForTesting = fn
}

/**
 * Estimated WBF1 flattened length of a node tree, computed by summation
 * only (no buffer writes, no copies, no per-string allocation). The
 * routing decision must not flatten first: the first threshold
 * implementation did, and small stanzas then paid flatten + TS encode
 * (ack dropped to ~101k ops/s vs 181k pure TS). String sizes use the
 * UTF-16 length, which equals the UTF-8 byte length for the ASCII that
 * dominates stanza tags, attr keys and JIDs; for non-ASCII strings it
 * underestimates, which can only route a borderline node to the TS
 * codec — a performance miss, never a correctness issue, since both
 * paths produce identical bytes (parity-proven).
 */
const estimatedFlatLength = (node: BinaryNode): number => {
	const nodeLen = (n: BinaryNode): number => {
		let len = 1 + 4 + n.tag.length + 4
		const attrs = n.attrs || {}
		for (const k in attrs) {
			const v = attrs[k]
			if (typeof v === 'string') {
				len += 8 + k.length + v.length
			}
		}

		const content = n.content
		if (typeof content === 'string') {
			len += 4 + content.length
		} else if (content instanceof Uint8Array) {
			len += 4 + content.length
		} else if (Array.isArray(content)) {
			len += 4
			for (const child of content) {
				len += nodeLen(child)
			}
		}

		return len
	}

	return FLAT_MAGIC.length + nodeLen(node)
}

/**
 * Encode a node through Rust when `BAILEYS_HYBRID_CODEC=1` AND the
 * node's flattened length is at least `getCodecMinBytes()` bytes,
 * falling back to the pure-TS codec when the module is off, the node
 * is below the threshold, the native addon is missing, or the native
 * call fails for any reason.
 */
/** Native stanza encode through the into-pattern (R-3 retrofit ruling). */
const nativeEncodeNodeStanza = (flat: Buffer): Buffer => {
	if (encodeOverrideForTesting) {
		return encodeOverrideForTesting(flat)
	}

	const native = loadNative()
	if (!native?.encodeNodeStanzaInto || !native.encodeNodeStanzaSize) {
		throw new Error('codec: native encodeNodeStanzaInto unavailable')
	}

	return callInto(
		(input, out) => native.encodeNodeStanzaInto!(input, out),
		input => native.encodeNodeStanzaSize!(input),
		flat,
		flat.length + 64
	)
}

/**
 * Rust-attempt-only encode: returns the Rust-encoded stanza, or null
 * when the codec module is off, the native addon is unavailable, the
 * stanza is below the encode threshold, or the native call failed.
 * Never falls back to TS itself — this is the entry point the wired
 * `encodeBinaryNode` in src/WABinary uses, so the TS fallback lives in
 * exactly one place and cannot recurse.
 */
export const tryEncodeBinaryNodeHybrid = (node: BinaryNode): Buffer | null => {
	// Hot path: read the flag directly instead of going through
	// isHybridEnabled('codec'), whose per-call string building
	// (`BAILEYS_HYBRID_${module.toUpperCase()}`) costs measurable time
	// on tiny stanzas. Semantics are identical.
	if (process.env.BAILEYS_HYBRID_CODEC === '1' && isNativeAvailable()) {
		const native = loadNative()
		if (encodeOverrideForTesting || native?.encodeNodeStanzaInto) {
			try {
				if (estimatedFlatLength(node) >= getCodecMinBytes()) {
					const out = nativeEncodeNodeStanza(flattenNode(node))
					codecStats.rustEncode++
					return out
				}
			} catch {
				codecStats.nativeFallbacks++
				// fall through to the TS codec
			}
		}
	}

	return null
}

export const encodeBinaryNodeHybrid = (node: BinaryNode): Buffer => {
	const hybrid = tryEncodeBinaryNodeHybrid(node)
	if (hybrid) {
		return hybrid
	}

	codecStats.tsEncode++
	return encodeBinaryNode(node)
}

/**
 * Decode threshold, compared against the stanza's encoded byte length.
 * The R-1 tidy-up ruling kept decode entirely on TS: native-only decode
 * was on par with TS (8,220 vs 7,929 ops/s on fanout-64), but the WBF1
 * flat transit forced a second tree walk in `unflattenNode`, which made
 * bridge decode slower than TS at every measured size (0.23–0.39x).
 * The into-buffer retrofit re-measured bridge decode with the napi
 * Vec-return tax removed (bench/codec-decode-bench.mjs): the retrofit
 * improved bridge decode everywhere (payload-16384 0.03x → 0.14x,
 * text-1to1 0.24x → 0.60x, fanout-64 0.38x → 0.46x) but it still loses
 * at every size — the unflatten tree walk, not the return path, is the
 * dominant cost. The ruling therefore stands and this default stays
 * `Number.MAX_SAFE_INTEGER` (decode on TS); a finite value would route
 * stanzas at/above it to Rust. Override with
 * `BAILEYS_HYBRID_CODEC_DECODE_MIN_BYTES` (0 forces the Rust path,
 * e.g. for the bench).
 */
export const DEFAULT_CODEC_DECODE_MIN_BYTES = Number.MAX_SAFE_INTEGER

export const getCodecDecodeMinBytes = (): number => {
	const raw = process.env.BAILEYS_HYBRID_CODEC_DECODE_MIN_BYTES
	if (raw === undefined) {
		return DEFAULT_CODEC_DECODE_MIN_BYTES
	}

	const parsed = Number.parseInt(raw, 10)
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CODEC_DECODE_MIN_BYTES
}

/**
 * Decode through Rust when `BAILEYS_HYBRID_CODEC=1` AND the stanza is
 * at least `getCodecDecodeMinBytes()` bytes long, falling back to the
 * pure-TS codec when the module is off, the stanza is below the
 * threshold, the native addon is missing, or the native call fails
 * for any reason (including the `COMPRESSED:` rejection, which the TS
 * decoder handles by inflating).
 */
/**
 * Rust-attempt-only decode: returns the Rust-decoded node, or null
 * when the codec module is off, the stanza is below the decode
 * threshold (unreachable by default — the R-1 ruling keeps decode on
 * TS), the native addon is unavailable, or the native call failed.
 * Never falls back to TS itself; see tryEncodeBinaryNodeHybrid.
 */
export const tryDecodeBinaryNodeHybrid = async (stanza: Buffer): Promise<BinaryNode | null> => {
	if (process.env.BAILEYS_HYBRID_CODEC === '1' && isNativeAvailable()) {
		const native = loadNative()
		if (native?.decodeNodeStanzaInto && native.decodeNodeStanzaSize && stanza.length >= getCodecDecodeMinBytes()) {
			try {
				const flat = callInto(
					(input, out) => native.decodeNodeStanzaInto!(input, out),
					input => native.decodeNodeStanzaSize!(input),
					stanza,
					stanza.length * 2 + 1024
				)
				const node = unflattenNode(flat)
				codecStats.rustDecode++
				return node
			} catch {
				codecStats.nativeFallbacks++
				// fall through to the TS codec
			}
		}
	}

	return null
}

export const decodeBinaryNodeHybrid = async (stanza: Buffer): Promise<BinaryNode> => {
	const hybrid = await tryDecodeBinaryNodeHybrid(stanza)
	if (hybrid) {
		return hybrid
	}

	codecStats.tsDecode++
	return decodeBinaryNode(stanza)
}

// ---------------------------------------------------------------------------
// R-2: Noise handshake + framing.
//
// `makeNoiseHandlerHybrid` mirrors the shape of `makeNoiseHandler` from
// src/Utils/noise-handler.ts (the methods the socket layer uses), with
// two deliberate differences:
// - `finishInit` is synchronous (the Rust state transition is instant;
//   the TS one is async only because it flushes buffered frames, and
//   the bridge surface keeps frames flowing through `feedBytes`).
// - `feedBytes(chunk)` returns the complete frames' payloads (raw
//   before transport, decrypted after) instead of invoking a callback
//   with decoded BinaryNodes: BinaryNode decoding stays with the
//   socket/codec layer in the hybrid design.
// Gated by BAILEYS_HYBRID_NOISE=1 (default off); on any native failure
// at setup time it falls back to the pure-TS handler. Certificate
// verification in Rust reproduces 7.0.2's full-chain semantics and
// error strings, including the `noiseCertificateRoot` mock-server
// option (see native/src/noise.rs). No key material is logged here.
// ---------------------------------------------------------------------------

export type NoiseServerHello = {
	ephemeral: Uint8Array
	static: Uint8Array
	payload: Uint8Array
}

export type HybridNoiseHandler = {
	readonly isNative: boolean
	encrypt: (plaintext: Uint8Array) => Buffer
	decrypt: (ciphertext: Uint8Array) => Buffer
	authenticate: (data: Uint8Array) => void
	mixIntoKey: (data: Uint8Array) => void
	processHandshake: (handshake: { serverHello: NoiseServerHello }, noiseKey: KeyPair) => Buffer
	finishInit: () => void
	encodeFrame: (data: Uint8Array) => Buffer
	feedBytes: (chunk: Uint8Array) => Buffer[]
	destroy: () => void
}

export type HybridNoiseOptions = {
	keyPair: KeyPair
	NOISE_HEADER: Uint8Array
	logger?: ILogger
	routingInfo?: Buffer
	certificateRoot?: NoiseCertificateRoot
}

const silentLogger = (): ILogger => {
	const logger = {
		level: 'silent',
		trace: () => {},
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		fatal: () => {},
		child: () => logger
	}
	return logger
}

const splitFedFrames = (flat: Buffer): Buffer[] => {
	const count = flat.readUInt32BE(0)
	const frames: Buffer[] = []
	let pos = 4
	for (let i = 0; i < count; i++) {
		const len = flat.readUInt32BE(pos)
		pos += 4
		frames.push(flat.subarray(pos, pos + len))
		pos += len
	}

	return frames
}

const tryNativeNoiseHandler = (options: HybridNoiseOptions): HybridNoiseHandler | null => {
	if (process.env.BAILEYS_HYBRID_NOISE !== '1' || !isNativeAvailable()) {
		return null
	}

	const native = loadNative()
	if (
		!native?.noiseInit ||
		!native.noiseProcessHandshakeInto ||
		!native.noiseFeedBytesInto ||
		!native.noisePendingSize
	) {
		return null
	}

	let coreId: bigint | null = null
	try {
		coreId = native.createCore()
		native.noiseInit(
			coreId,
			Buffer.from(options.keyPair.private),
			Buffer.from(options.keyPair.public),
			Buffer.from(options.NOISE_HEADER),
			options.routingInfo,
			options.certificateRoot ? Buffer.from(options.certificateRoot.publicKey) : undefined,
			options.certificateRoot?.serial
		)
	} catch {
		if (coreId !== null) {
			try {
				native.destroyCore(coreId)
			} catch {
				// the core is gone either way; the TS fallback follows
			}
		}

		return null
	}

	const id = coreId
	// Buffer.from(uint8array) always copies; socket-side callers hand
	// us Buffers, so only copy when needed.
	const asBuffer = (data: Uint8Array): Buffer => (Buffer.isBuffer(data) ? data : Buffer.from(data))
	// The into-pattern for stateful noise ops (R-3 retrofit): the op
	// writes into our buffer; on a 0 (too small) the result is already
	// computed and stashed inside the core — noise ops advance counters
	// and cannot be re-run for sizing — so the exact size comes from
	// noisePendingSize and the retry serves the stash verbatim.
	const callNoiseInto = (intoFn: (out: Buffer) => number, estimate: number): Buffer => {
		let out = Buffer.allocUnsafe(Math.max(estimate, 64))
		let written = intoFn(out)
		if (written === 0) {
			const size = native.noisePendingSize!(id)
			if (size === 0) {
				throw new Error('noise: native into-call reported a too-small buffer but no pending output exists')
			}

			out = Buffer.allocUnsafe(size)
			written = intoFn(out)
			if (written === 0) {
				throw new Error('noise: native into-call still reports a too-small buffer after exact sizing')
			}
		}

		return out.subarray(0, written)
	}

	// Upper bound of the one-time intro header prefixed to the first
	// frame (ED variant: 2 + 1 + 1 + 3 + routing + header), used only
	// as the first-try estimate for encodeFrame.
	const introUpperBound = (options.routingInfo ? 7 + options.routingInfo.length : 0) + options.NOISE_HEADER.length
	return {
		isNative: true,
		encrypt: plaintext =>
			callNoiseInto(out => native.noiseEncryptInto!(id, asBuffer(plaintext), out), plaintext.length + 16),
		decrypt: ciphertext =>
			callNoiseInto(out => native.noiseDecryptInto!(id, asBuffer(ciphertext), out), ciphertext.length),
		authenticate: data => {
			native.noiseAuthenticate!(id, asBuffer(data))
		},
		mixIntoKey: data => {
			native.noiseMixIntoKey!(id, asBuffer(data))
		},
		processHandshake: ({ serverHello }, noiseKey) =>
			callNoiseInto(
				out =>
					native.noiseProcessHandshakeInto!(
						id,
						asBuffer(serverHello.ephemeral),
						asBuffer(serverHello.static),
						asBuffer(serverHello.payload),
						asBuffer(noiseKey.private),
						asBuffer(noiseKey.public),
						out
					),
				noiseKey.public.length + 16
			),
		finishInit: () => {
			native.noiseFinishInit!(id)
		},
		encodeFrame: data =>
			callNoiseInto(
				out => native.noiseEncodeFrameInto!(id, asBuffer(data), out),
				introUpperBound + 3 + data.length + 16
			),
		feedBytes: chunk =>
			splitFedFrames(callNoiseInto(out => native.noiseFeedBytesInto!(id, asBuffer(chunk), out), chunk.length + 4096)),
		destroy: () => {
			native.destroyCore(id)
		}
	}
}

export const makeNoiseHandlerHybrid = (options: HybridNoiseOptions): HybridNoiseHandler => {
	const nativeHandler = tryNativeNoiseHandler(options)
	if (nativeHandler) {
		return nativeHandler
	}

	const handler = makeNoiseHandler({
		keyPair: options.keyPair,
		NOISE_HEADER: options.NOISE_HEADER,
		logger: options.logger ?? silentLogger(),
		routingInfo: options.routingInfo,
		certificateRoot: options.certificateRoot
	})
	let buffered = Buffer.alloc(0)
	let transportReady = false
	return {
		isNative: false,
		encrypt: plaintext => Buffer.from(handler.encrypt(plaintext)),
		decrypt: ciphertext => Buffer.from(handler.decrypt(ciphertext)),
		authenticate: data => handler.authenticate(data),
		mixIntoKey: data => handler.mixIntoKey(data),
		processHandshake: (handshake, noiseKey) =>
			Buffer.from(handler.processHandshake(handshake as Parameters<typeof handler.processHandshake>[0], noiseKey)),
		finishInit: () => {
			// The TS finishInit installs the transport state synchronously
			// before its first await (the await only flushes frames that
			// were buffered through decodeFrame, which this wrapper does
			// not use), so not awaiting it is safe here.
			void handler.finishInit()
			transportReady = true
		},
		encodeFrame: data => Buffer.from(handler.encodeFrame(data)),
		feedBytes: chunk => {
			buffered = buffered.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffered, chunk])
			const frames: Buffer[] = []
			while (buffered.length >= 3) {
				const size = (buffered[0]! << 16) | (buffered[1]! << 8) | buffered[2]!
				if (buffered.length < size + 3) {
					break
				}

				const frame = buffered.subarray(3, size + 3)
				buffered = buffered.subarray(size + 3)
				frames.push(transportReady ? Buffer.from(handler.decrypt(frame)) : Buffer.from(frame))
			}

			return frames
		},
		destroy: () => {}
	}
}

/**
 * 7.0.2 certificate-chain verification through Rust when the noise
 * module is enabled, else the TS verifier. Returns `true` on success
 * and throws the verifier's exact error message on failure.
 */
export const verifyNoiseCertificateChainHybrid = (
	certChain: Uint8Array,
	serverStaticKey: Uint8Array,
	root?: NoiseCertificateRoot
): boolean => {
	if (process.env.BAILEYS_HYBRID_NOISE === '1' && isNativeAvailable()) {
		const native = loadNative()
		if (native?.noiseVerifyCertChain) {
			return native.noiseVerifyCertChain(
				Buffer.from(certChain),
				Buffer.from(serverStaticKey),
				root ? Buffer.from(root.publicKey) : undefined,
				root?.serial
			)
		}
	}

	verifyNoiseCertificateChain(certChain, serverStaticKey, root)
	return true
}

export type SocketNoiseHandler = ReturnType<typeof makeNoiseHandler> & {
	readonly isNative: boolean
	destroy: () => void
}

/**
 * Fase 10 wiring adapter: the socket-layer shape of `makeNoiseHandler`
 * (callback-driven `decodeFrame`, promise `finishInit`) backed by the
 * R-2 hybrid handler. Returns null when the noise module is off or the
 * native addon is unavailable, so the socket keeps the stock handler.
 * Certificate verification is the hybrid handler's own — the Rust path
 * reproduces 7.0.2's full-chain semantics and error strings exactly
 * (proven in native/noise-interop.test.mjs); if native setup itself
 * fails, makeNoiseHandlerHybrid falls back to a TS-backed handler and
 * `isNative` reports false. Frame delivery mirrors the TS handler:
 * raw payloads before transport, decoded BinaryNodes after, with the
 * same trace logging.
 */
export const makeNoiseHandlerForSocket = (options: HybridNoiseOptions): SocketNoiseHandler | null => {
	if (!isHybridEnabled('noise')) {
		return null
	}

	const hybrid = makeNoiseHandlerHybrid(options)
	const baseLogger = options.logger ?? silentLogger()
	const logger = baseLogger.child({ class: 'ns' })
	let transportReady = false

	return {
		isNative: hybrid.isNative,
		encrypt: (plaintext: Uint8Array) => hybrid.encrypt(plaintext),
		decrypt: (ciphertext: Uint8Array) => hybrid.decrypt(ciphertext),
		authenticate: (data: Uint8Array) => hybrid.authenticate(data),
		mixIntoKey: (data: Uint8Array) => hybrid.mixIntoKey(data),
		processHandshake: (handshake: proto.IHandshakeMessage, noiseKey: KeyPair) => {
			const serverHello = handshake.serverHello!
			return hybrid.processHandshake(
				{
					serverHello: {
						ephemeral: serverHello.ephemeral!,
						static: serverHello.static!,
						payload: serverHello.payload!
					}
				},
				noiseKey
			)
		},
		finishInit: async () => {
			hybrid.finishInit()
			transportReady = true
			logger.trace('Noise handler transitioned to Transport state')
		},
		encodeFrame: (data: Uint8Array) => hybrid.encodeFrame(data) as Buffer<ArrayBuffer>,
		decodeFrame: async (data: Uint8Array, onFrame: (frame: Uint8Array | BinaryNode) => void) => {
			for (const frame of hybrid.feedBytes(data)) {
				const delivered: Uint8Array | BinaryNode = transportReady ? await decodeBinaryNode(frame) : frame
				if (logger.level === 'trace') {
					logger.trace({ msg: (delivered as BinaryNode)?.attrs?.id }, 'recv frame')
				}

				onFrame(delivered)
			}
		},
		destroy: () => hybrid.destroy()
	}
}

// ---------------------------------------------------------------------------
// R-3: WAProto protobuf through Rust (wire-level codec, native/src/proto.rs).
//
// TS objects cross as WPF1 (documented in native/src/proto.rs and
// native/README.md): one flat buffer per message, entries in protobufjs
// declaration order, scalar values pre-converted to their wire patterns
// (zigzag / sign extension applied here, where the schema knowledge is).
// The Rust side does the framing, validation and — on decode — the full
// wire parse, and it preserves unknown fields losslessly as class-6
// entries (surfaced as `$$unknown` on the unflattened object); the TS
// protobufjs path drops unknowns, so any object carrying them is always
// routed to Rust regardless of the size threshold.
// Gated by BAILEYS_HYBRID_PROTO=1 (default off), pure-TS fallback on any
// native error. No existing call sites are rewired.
// ---------------------------------------------------------------------------

const PROTO_MAGIC = Buffer.from('WPF1')
const MASK64 = (1n << 64n) - 1n
const MAX_I64 = (1n << 63n) - 1n

const VARINT_TYPES = new Set(['int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64', 'bool'])
const FIXED32_TYPES = new Set(['fixed32', 'sfixed32', 'float'])
const FIXED64_TYPES = new Set(['fixed64', 'sfixed64', 'double'])

type ProtoObject = Record<string, unknown> & { $$unknown?: ProtoUnknownField[] }

export type ProtoUnknownField = {
	field: number
	wireType: number
	value: number | Long | Uint8Array
}

type Bits = { pattern: bigint; signed: bigint }

const bitsOf = (value: unknown): Bits => {
	if (typeof value === 'bigint') {
		return { pattern: value & MASK64, signed: value }
	}

	if (typeof value === 'number') {
		const b = BigInt(Math.trunc(value))
		return { pattern: b & MASK64, signed: b }
	}

	if (typeof value === 'string') {
		const b = BigInt(value)
		return { pattern: b & MASK64, signed: b }
	}

	if (value && typeof value === 'object' && 'low' in value && 'high' in value) {
		const v = value as { low: number; high: number }
		const pattern = (BigInt(v.high >>> 0) << 32n) | BigInt(v.low >>> 0)
		return { pattern, signed: pattern > MAX_I64 ? pattern - (1n << 64n) : pattern }
	}

	throw new TypeError('proto: unsupported 64-bit value shape')
}

/** The u64 whose varint encoding protobufjs would emit for this scalar. */
const varintPattern = (type: string, value: unknown): bigint => {
	if (type === 'bool') {
		return value ? 1n : 0n
	}

	const { pattern, signed } = bitsOf(value)
	switch (type) {
		case 'uint32':
			return pattern & 0xffffffffn
		case 'int32':
			// protobufjs writes int32 sign-extended to 64 bits
			return BigInt(Number(BigInt.asIntN(32, pattern))) & MASK64
		case 'uint64':
		case 'int64':
			return pattern
		case 'sint32': {
			const v = BigInt.asIntN(32, pattern)
			return BigInt.asUintN(32, (v << 1n) ^ (v >> 31n))
		}

		case 'sint64':
			return BigInt.asUintN(64, (signed << 1n) ^ (signed >> 63n))
		default:
			throw new TypeError(`proto: ${type} is not a varint type`)
	}
}

const longFromPattern = (pattern: bigint, unsigned: boolean): Long => {
	const low = Number(BigInt.asIntN(32, pattern))
	const high = Number(BigInt.asIntN(32, pattern >> 32n))
	return Long.fromBits(low, high, unsigned)
}

/** The JS value protobufjs decode would produce for a varint pattern. */
const varintValue = (type: string, pattern: bigint): unknown => {
	switch (type) {
		case 'bool':
			return pattern !== 0n
		case 'uint32':
			return Number(pattern & 0xffffffffn)
		case 'int32':
			return Number(BigInt.asIntN(32, pattern))
		case 'uint64':
			return longFromPattern(pattern, true)
		case 'int64':
			return longFromPattern(pattern, false)
		case 'sint32': {
			const u = Number(pattern & 0xffffffffn)
			return (u >>> 1) ^ -(u & 1)
		}

		case 'sint64': {
			const s = BigInt.asIntN(64, (pattern >> 1n) ^ -(pattern & 1n))
			return longFromPattern(s & MASK64, false)
		}

		default:
			throw new TypeError(`proto: ${type} is not a varint type`)
	}
}

const fixed32Bytes = (type: string, value: unknown): Buffer => {
	const buf = Buffer.alloc(4)
	if (type === 'float') {
		buf.writeFloatLE(Number(value))
	} else if (type === 'sfixed32') {
		buf.writeInt32LE(Number(BigInt.asIntN(32, bitsOf(value).pattern)))
	} else {
		buf.writeUInt32LE(Number(bitsOf(value).pattern & 0xffffffffn))
	}

	return buf
}

const fixed64Bytes = (type: string, value: unknown): Buffer => {
	const buf = Buffer.alloc(8)
	if (type === 'double') {
		buf.writeDoubleLE(Number(value))
	} else if (type === 'sfixed64') {
		buf.writeBigInt64LE(bitsOf(value).signed)
	} else {
		buf.writeBigUInt64LE(bitsOf(value).pattern)
	}

	return buf
}

const fixed32Value = (type: string, buf: Buffer, pos: number): unknown => {
	if (type === 'float') {
		return buf.readFloatLE(pos)
	}

	return type === 'sfixed32' ? buf.readInt32LE(pos) : buf.readUInt32LE(pos)
}

const fixed64Value = (type: string, buf: Buffer, pos: number): unknown => {
	if (type === 'double') {
		return buf.readDoubleLE(pos)
	}

	const pattern = buf.readBigUInt64LE(pos)
	return longFromPattern(pattern, type === 'fixed64')
}

const isEnumType = (type: string): boolean => type in PROTO_ENUMS

const enumPattern = (type: string, value: unknown): bigint => {
	if (typeof value === 'string') {
		const id = PROTO_ENUMS[type]![value]
		if (id === undefined) {
			throw new TypeError(`proto: unknown enum value ${type}.${value}`)
		}

		return BigInt(id) & MASK64
	}

	return varintPattern('int32', value)
}

// --- WPF1 writer -------------------------------------------------------------

type FlatWriter = {
	buf: Buffer
	pos: number
	ensure: (n: number) => void
	u8: (v: number) => void
	u32: (v: number) => void
	u64: (v: bigint) => void
	raw: (b: Uint8Array) => void
	str: (s: string) => void
}

const makeFlatWriter = (): FlatWriter => {
	const w: FlatWriter = {
		buf: Buffer.allocUnsafe(16 * 1024),
		pos: 0,
		ensure: n => {
			if (w.pos + n > w.buf.length) {
				const bigger = Buffer.allocUnsafe(Math.max(w.buf.length * 2, w.pos + n))
				w.buf.copy(bigger, 0, 0, w.pos)
				w.buf = bigger
			}
		},
		u8: v => {
			w.ensure(1)
			w.buf[w.pos++] = v
		},
		u32: v => {
			w.ensure(4)
			w.buf.writeUInt32BE(v, w.pos)
			w.pos += 4
		},
		u64: v => {
			w.ensure(8)
			w.buf.writeBigUInt64BE(v, w.pos)
			w.pos += 8
		},
		raw: b => {
			w.ensure(b.length)
			w.buf.set(b, w.pos)
			w.pos += b.length
		},
		str: s => {
			const len = Buffer.byteLength(s, 'utf-8')
			w.u32(len)
			w.ensure(len)
			w.pos += w.buf.write(s, w.pos, 'utf-8')
		}
	}
	return w
}

const writeEntryHeader = (w: FlatWriter, fieldId: number, cls: number) => {
	w.u32(fieldId)
	w.u8(cls)
}

const writeScalarEntry = (w: FlatWriter, fieldId: number, type: string, value: unknown): void => {
	if (VARINT_TYPES.has(type)) {
		writeEntryHeader(w, fieldId, 0)
		w.u64(varintPattern(type, value))
	} else if (isEnumType(type)) {
		writeEntryHeader(w, fieldId, 0)
		w.u64(enumPattern(type, value))
	} else if (FIXED32_TYPES.has(type)) {
		writeEntryHeader(w, fieldId, 3)
		w.raw(fixed32Bytes(type, value))
	} else if (FIXED64_TYPES.has(type)) {
		writeEntryHeader(w, fieldId, 4)
		w.raw(fixed64Bytes(type, value))
	} else if (type === 'string') {
		const bytes = Buffer.from(String(value), 'utf-8')
		writeEntryHeader(w, fieldId, 1)
		w.u32(bytes.length)
		w.raw(bytes)
	} else if (type === 'bytes') {
		const bytes = value as Uint8Array
		writeEntryHeader(w, fieldId, 1)
		w.u32(bytes.length)
		w.raw(bytes)
	} else {
		throw new TypeError(`proto: ${type} is not a scalar type`)
	}
}

const writePackedEntry = (w: FlatWriter, fieldId: number, type: string, values: unknown[]): void => {
	writeEntryHeader(w, fieldId, 5)
	if (VARINT_TYPES.has(type) || isEnumType(type)) {
		w.u8(0)
		w.u32(values.length)
		for (const v of values) {
			w.u64(isEnumType(type) ? enumPattern(type, v) : varintPattern(type, v))
		}
	} else if (FIXED32_TYPES.has(type)) {
		w.u8(3)
		w.u32(values.length)
		for (const v of values) {
			w.raw(fixed32Bytes(type, v))
		}
	} else if (FIXED64_TYPES.has(type)) {
		w.u8(4)
		w.u32(values.length)
		for (const v of values) {
			w.raw(fixed64Bytes(type, v))
		}
	} else {
		throw new TypeError(`proto: ${type} cannot be packed`)
	}
}

const writeMessageEntry = (w: FlatWriter, fieldId: number, type: string, value: unknown): void => {
	const nested = makeFlatWriter()
	writeEntries(nested, type, value as ProtoObject)
	writeEntryHeader(w, fieldId, 2)
	w.u32(nested.pos)
	w.raw(nested.buf.subarray(0, nested.pos))
}

const writeUnknownEntry = (w: FlatWriter, u: ProtoUnknownField): void => {
	writeEntryHeader(w, u.field, 6)
	w.u8(u.wireType)
	if (u.wireType === 0) {
		w.u64(varintPattern('uint64', u.value))
	} else if (u.wireType === 2) {
		const bytes = u.value as Uint8Array
		w.u32(bytes.length)
		w.raw(bytes)
	} else if (u.wireType === 5 || u.wireType === 1) {
		w.raw(u.value as Uint8Array)
	} else {
		throw new TypeError(`proto: unsupported unknown wire type ${u.wireType}`)
	}
}

const writeFieldEntry = (w: FlatWriter, fieldId: number, type: string, value: unknown): void => {
	if (type in PROTO_SCHEMA) {
		writeMessageEntry(w, fieldId, type, value)
	} else {
		writeScalarEntry(w, fieldId, type, value)
	}
}

const writeEntries = (w: FlatWriter, typeName: string, obj: ProtoObject): void => {
	const fields = PROTO_SCHEMA[typeName]
	if (!fields) {
		throw new TypeError(`proto: type ${typeName} is not in the hybrid schema`)
	}

	for (const field of fields) {
		const [name, id, type, rule] = field as [string, number, string, string]
		if (!Object.prototype.hasOwnProperty.call(obj, name)) {
			continue
		}

		const value = obj[name]
		if (value === null || value === undefined) {
			continue
		}

		if (rule === 'map') {
			const keyType = field[4] as string
			const entryType = type
			for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
				const key = keyType === 'string' ? k : keyType === 'bool' ? k === 'true' : Number(k)
				writeMessageEntry(w, id, entryType, { key, value: v })
			}

			continue
		}

		if (rule === 'repeated') {
			if (!Array.isArray(value)) {
				throw new TypeError(`proto: field ${typeName}.${name} must be an array`)
			}

			if (value.length === 0) {
				continue
			}

			const packed = field[4] === 1
			if (packed) {
				writePackedEntry(w, id, type, value)
			} else {
				for (const el of value) {
					writeFieldEntry(w, id, type, el)
				}
			}

			continue
		}

		writeFieldEntry(w, id, type, value)
	}

	if (Array.isArray(obj.$$unknown)) {
		for (const u of obj.$$unknown) {
			writeUnknownEntry(w, u)
		}
	}
}

/** Serialize a protobufjs-shaped object into the WPF1 flat format. */
export const flattenProtoMessage = (typeName: string, obj: object): Buffer => {
	const w = makeFlatWriter()
	w.raw(PROTO_MAGIC)
	w.str(typeName)
	writeEntries(w, typeName, obj as ProtoObject)
	return w.buf.subarray(0, w.pos)
}

// --- WPF1 reader / unflatten ---------------------------------------------------

const fieldByIdCache = new Map<string, Map<number, ProtoFieldTuple>>()

const fieldById = (typeName: string, id: number): ProtoFieldTuple | undefined => {
	let map = fieldByIdCache.get(typeName)
	if (!map) {
		map = new Map((PROTO_SCHEMA[typeName] || []).map(f => [f[1], f]))
		fieldByIdCache.set(typeName, map)
	}

	return map.get(id)
}

type FlatReader = {
	buf: Buffer
	pos: number
	end: number
	u8: () => number
	u32: () => number
	u64: () => bigint
	take: (n: number) => Buffer
}

const makeFlatReader = (buf: Buffer, pos: number, end: number): FlatReader => {
	const r: FlatReader = {
		buf,
		pos,
		end,
		u8: () => {
			if (r.pos + 1 > r.end) throw new Error('proto: truncated flat buffer')
			return r.buf[r.pos++]!
		},
		u32: () => {
			if (r.pos + 4 > r.end) throw new Error('proto: truncated flat buffer')
			const v = ((r.buf[r.pos]! << 24) | (r.buf[r.pos + 1]! << 16) | (r.buf[r.pos + 2]! << 8) | r.buf[r.pos + 3]!) >>> 0
			r.pos += 4
			return v
		},
		u64: () => {
			const hi = r.u32()
			const lo = r.u32()
			return (BigInt(hi) << 32n) | BigInt(lo)
		},
		take: n => {
			if (r.pos + n > r.end) throw new Error('proto: truncated flat buffer')
			const s = r.buf.subarray(r.pos, r.pos + n)
			r.pos += n
			return s
		}
	}
	return r
}

const readScalarValue = (r: FlatReader, cls: number, type: string): unknown => {
	if (cls === 0) {
		const pattern = r.u64()
		return isEnumType(type) ? Number(BigInt.asIntN(32, pattern)) : varintValue(type, pattern)
	}

	if (cls === 1) {
		const len = r.u32()
		const bytes = r.take(len)
		return type === 'string' ? bytes.toString('utf-8') : bytes
	}

	if (cls === 3) {
		const pos = r.pos
		r.take(4)
		return fixed32Value(type, r.buf, pos)
	}

	if (cls === 4) {
		const pos = r.pos
		r.take(8)
		return fixed64Value(type, r.buf, pos)
	}

	throw new Error(`proto: class ${cls} is not a scalar class`)
}

const readEntries = (r: FlatReader, typeName: string): ProtoObject => {
	const obj: ProtoObject = {}
	const assign = (field: ProtoFieldTuple, value: unknown) => {
		const [name, , , rule] = field as [string, number, string, string]
		if (rule === 'repeated') {
			const arr = (obj[name] as unknown[] | undefined) || []
			if (Array.isArray(value) && (value as { __packed?: boolean }).__packed) {
				arr.push(...value)
			} else {
				arr.push(value)
			}

			obj[name] = arr
		} else if (rule === 'map') {
			const map = (obj[name] as Record<string, unknown> | undefined) || {}
			const entry = value as { key: unknown; value: unknown }
			map[String(entry.key && typeof entry.key === 'object' ? (entry.key as Long).toString() : entry.key)] = entry.value
			obj[name] = map
		} else {
			obj[name] = value
		}
	}

	// protobufjs's generated constructors initialize repeated fields to
	// [] and map fields to {} as own properties; mirror that shape so the
	// unflattened object is indistinguishable from a protobufjs decode.
	for (const field of PROTO_SCHEMA[typeName] || []) {
		const [name, , , rule] = field as [string, number, string, string]
		if (!(name in obj)) {
			if (rule === 'repeated') {
				obj[name] = []
			} else if (rule === 'map') {
				obj[name] = {}
			}
		}
	}

	while (r.pos < r.end) {
		const fieldId = r.u32()
		const cls = r.u8()
		if (cls === 6) {
			const wireType = r.u8()
			let value: ProtoUnknownField['value']
			if (wireType === 0) {
				const pattern = r.u64()
				value = pattern <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(pattern) : longFromPattern(pattern, true)
			} else if (wireType === 2) {
				value = r.take(r.u32())
			} else if (wireType === 5) {
				value = r.take(4)
			} else if (wireType === 1) {
				value = r.take(8)
			} else {
				throw new Error(`proto: unsupported unknown wire type ${wireType}`)
			}

			const unknowns = obj.$$unknown || []
			unknowns.push({ field: fieldId, wireType, value })
			obj.$$unknown = unknowns
			continue
		}

		const field = fieldById(typeName, fieldId)
		if (!field) {
			throw new Error(`proto: field ${fieldId} not in schema for ${typeName}`)
		}

		const [, , type, rule] = field as [string, number, string, string]
		if (cls === 5) {
			const elemClass = r.u8()
			const count = r.u32()
			const values: unknown[] = []
			for (let i = 0; i < count; i++) {
				values.push(readScalarValue(r, elemClass, type))
			}

			Object.defineProperty(values, '__packed', { value: true, enumerable: false })
			assign(field, values)
			continue
		}

		if (cls === 2) {
			const len = r.u32()
			const sub = makeFlatReader(r.buf, r.pos, r.pos + len)
			const nested = readEntries(sub, rule === 'map' ? type : type)
			r.pos += len
			assign(field, nested)
			continue
		}

		assign(field, readScalarValue(r, cls, type))
	}

	return obj
}

/** Rebuild a protobufjs-shaped object from a WPF1 flat buffer. */
export const unflattenProtoMessage = (flat: Buffer): { typeName: string; object: ProtoObject } => {
	if (flat.length < 4 || !flat.subarray(0, 4).equals(PROTO_MAGIC)) {
		throw new Error('proto: missing WPF1 magic')
	}

	const r = makeFlatReader(flat, 4, flat.length)
	const nameLen = r.u32()
	const typeName = r.take(nameLen).toString('utf-8')
	return { typeName, object: readEntries(r, typeName) }
}

// --- routing -------------------------------------------------------------------

export type ProtoRoutingStats = {
	rustEncode: number
	tsEncode: number
	rustDecode: number
	tsDecode: number
	nativeFallbacks: number
}

const protoStats: ProtoRoutingStats = { rustEncode: 0, tsEncode: 0, rustDecode: 0, tsDecode: 0, nativeFallbacks: 0 }

export const getProtoRoutingStats = (): ProtoRoutingStats => ({ ...protoStats })

export const resetProtoRoutingStats = (): void => {
	protoStats.rustEncode = 0
	protoStats.tsEncode = 0
	protoStats.rustDecode = 0
	protoStats.tsDecode = 0
	protoStats.nativeFallbacks = 0
}

/**
 * Routing thresholds — Phase 4 measurement ruling (bench/proto-bench.mjs,
 * IMPLEMENTATION_LOG.md): there is NO crossover in the realistic message
 * size range. protobufjs's generated encode/decode is JIT-optimized
 * object-walking code, and the bridge must pay that same object walk in
 * generic schema-driven loops (flatten/unflatten) PLUS the transit, so
 * the Rust path measured 0.04–0.27x of TS on encode and 0.004–0.22x on
 * decode from 13 B to 256 KB, improving with size but never crossing.
 * The defaults therefore route everything to TS (MAX_SAFE_INTEGER);
 * the Rust codec is parity-proven and becomes valuable inside the
 * combined Rust-side ops of later phases (where no TS object walk
 * happens at all), and the thresholds can be lowered via
 * BAILEYS_HYBRID_PROTO_MIN_BYTES / BAILEYS_HYBRID_PROTO_DECODE_MIN_BYTES
 * (0 forces the Rust path) when that changes. Objects carrying unknown
 * fields always route to Rust regardless (TS would drop them).
 */
export const DEFAULT_PROTO_MIN_BYTES = Number.MAX_SAFE_INTEGER
export const DEFAULT_PROTO_DECODE_MIN_BYTES = Number.MAX_SAFE_INTEGER

const protoMinBytes = (envName: string, fallback: number): number => {
	const raw = process.env[envName]
	if (raw === undefined) {
		return fallback
	}

	const parsed = Number.parseInt(raw, 10)
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/** Summation-only WPF1 size estimate (same ruling as the codec threshold: never flatten just to decide). */
const estimatedProtoFlatLength = (typeName: string, obj: ProtoObject, depth = 0): number => {
	if (depth > 16) {
		return 0
	}

	let len = 8 + typeName.length
	const fields = PROTO_SCHEMA[typeName] || []
	for (const field of fields) {
		const [name, , type, rule] = field as [string, number, string, string]
		if (!Object.prototype.hasOwnProperty.call(obj, name)) {
			continue
		}

		const value = obj[name]
		if (value === null || value === undefined) {
			continue
		}

		const one = (v: unknown): number => {
			if (type in PROTO_SCHEMA) {
				return 9 + estimatedProtoFlatLength(type, v as ProtoObject, depth + 1)
			}

			if (type === 'string') {
				return 9 + String(v).length
			}

			if (type === 'bytes') {
				return 9 + (v as Uint8Array).length
			}

			return 13
		}

		if (rule === 'map') {
			for (const v of Object.values(value as Record<string, unknown>)) {
				len += 9 + one(v)
			}
		} else if (rule === 'repeated' && Array.isArray(value)) {
			for (const el of value) {
				len += one(el)
			}
		} else {
			len += one(value)
		}
	}

	return len
}

/** Objects carrying unknown fields must never take the TS path: protobufjs would silently drop them. */
const containsUnknowns = (value: unknown, depth = 0): boolean => {
	if (!value || typeof value !== 'object' || depth > 16) {
		return false
	}

	// Only plain objects and arrays can carry $$unknown. Walking a
	// Uint8Array with Object.values would iterate every byte — the first
	// version did exactly that and cost ~2 ms on a 64 KB thumbnail.
	if (value instanceof Uint8Array || value instanceof Long) {
		return false
	}

	if (Array.isArray((value as ProtoObject).$$unknown) && (value as ProtoObject).$$unknown!.length > 0) {
		return true
	}

	if (Array.isArray(value)) {
		return value.some(el => containsUnknowns(el, depth + 1))
	}

	return Object.values(value).some(el => containsUnknowns(el, depth + 1))
}

type ProtoCtor = {
	encode: (obj: object) => { finish: () => Uint8Array }
	decode: (wire: Uint8Array) => object
}

const protoTypeCtor = (typeName: string): ProtoCtor => {
	const ctor = typeName.split('.').reduce<unknown>((acc, part) => (acc as Record<string, unknown>)?.[part], proto)
	if (!ctor || typeof (ctor as ProtoCtor).encode !== 'function') {
		throw new TypeError(`proto: WAProto has no type ${typeName}`)
	}

	return ctor as ProtoCtor
}

let protoEncodeOverrideForTesting: ((flat: Buffer) => Buffer) | null = null

/** Test-only: replace the native proto encode entry point (e.g. with a throwing stub to prove the TS fallback). */
export const __setProtoEncodeForTesting = (fn: ((flat: Buffer) => Buffer) | null): void => {
	protoEncodeOverrideForTesting = fn
}

/**
 * Encode a WAProto message through Rust when `BAILEYS_HYBRID_PROTO=1`
 * and the message is at/above the measured size threshold (or carries
 * unknown fields), else through protobufjs. Falls back to protobufjs
 * on any native error.
 */
const nativeEncodeProto = (flat: Buffer): Buffer => {
	const native = loadNative()
	if (!native?.protoEncodeInto || !native.protoEncodeSize) {
		throw new Error('proto: native protoEncode unavailable')
	}

	if (protoEncodeOverrideForTesting) {
		return protoEncodeOverrideForTesting(flat)
	}

	return callInto(
		(input, out) => native.protoEncodeInto!(input, out),
		input => native.protoEncodeSize!(input),
		flat,
		flat.length + 8192
	)
}

export const encodeProtoHybrid = (typeName: string, obj: object): Buffer => {
	if (process.env.BAILEYS_HYBRID_PROTO === '1' && isNativeAvailable()) {
		const native = loadNative()
		if (native?.protoEncodeInto) {
			try {
				const typed = obj as ProtoObject
				if (
					containsUnknowns(typed) ||
					estimatedProtoFlatLength(typeName, typed) >=
						protoMinBytes('BAILEYS_HYBRID_PROTO_MIN_BYTES', DEFAULT_PROTO_MIN_BYTES)
				) {
					const out = nativeEncodeProto(flattenProtoMessage(typeName, typed))
					protoStats.rustEncode++
					return out
				}
			} catch {
				protoStats.nativeFallbacks++
			}
		}
	}

	protoStats.tsEncode++
	return Buffer.from(protoTypeCtor(typeName).encode(obj).finish())
}

const nativeDecodeProto = (typeName: string, wire: Buffer): ProtoObject => {
	const native = loadNative()
	if (!native?.protoDecodeInto || !native.protoDecodeSize) {
		throw new Error('proto: native protoDecode unavailable')
	}

	const flat = callInto(
		(input, out) => native.protoDecodeInto!(typeName, input, out),
		input => native.protoDecodeSize!(typeName, input),
		wire,
		wire.length * 6 + 8192
	)
	return unflattenProtoMessage(flat).object
}

/**
 * Decode a WAProto message through Rust when `BAILEYS_HYBRID_PROTO=1`
 * and the wire payload is at/above the measured threshold, else
 * through protobufjs. Falls back to protobufjs on bridge failures
 * (PANIC / unavailable), but NOT on `PROTO_DECODE` verdicts: a
 * malformed-wire ruling from the native parser is a data verdict, and
 * masking it with the lenient TS parse (protobufjs's generated readers
 * silently clamp a truncated final field) would hide corruption the
 * native path correctly rejected. This makes the Rust decode path
 * deliberately stricter than TS for truncated wire input — a
 * documented divergence in native/README.md.
 */
export const decodeProtoHybrid = (typeName: string, wire: Uint8Array): ProtoObject => {
	if (process.env.BAILEYS_HYBRID_PROTO === '1' && isNativeAvailable()) {
		const native = loadNative()
		if (native?.protoDecodeInto) {
			try {
				if (wire.length >= protoMinBytes('BAILEYS_HYBRID_PROTO_DECODE_MIN_BYTES', DEFAULT_PROTO_DECODE_MIN_BYTES)) {
					const obj = nativeDecodeProto(typeName, Buffer.isBuffer(wire) ? wire : Buffer.from(wire))
					protoStats.rustDecode++
					return obj
				}
			} catch (err) {
				if (err instanceof Error && err.message.includes('PROTO_DECODE')) {
					throw err
				}

				protoStats.nativeFallbacks++
			}
		}
	}

	protoStats.tsDecode++
	return protoTypeCtor(typeName).decode(wire) as ProtoObject
}

/** Test-only: force the native decode path regardless of flag/threshold (parity harness). */
export const __protoNativeDecodeForTesting = (typeName: string, wire: Buffer): ProtoObject => {
	const obj = nativeDecodeProto(typeName, wire)
	protoStats.rustDecode++
	return obj
}

// ---------------------------------------------------------------------------
// R-4: Signal protocol (Double Ratchet + Sender Keys) and LID mapping,
// backed by wacore-libsignal inside the Rust core.
//
// Boundary shape (B1/B2/B3): one generic native call per operation —
// an op name, a JSON header buffer (keys, addresses, state batches)
// and one raw data buffer (plaintext/ciphertext). Signal state lives
// in the core; persistence leaves ONLY through exportMutations() as a
// batch in Baileys store formats (session = libsignal v1 record JSON,
// sender-key = SenderKeyStateStructure[], identity-key = raw bytes,
// pre-key deletions = null, lid-mapping = pn -> lid), and is only
// considered persisted after ackMutations() (the TS-5 commit point).
//
// Fallback ruling (mirrors R-2): when the flag is off or the native
// module is missing, createSignalHybridCore returns null and callers
// use the TS repository — the fallback decision is made at core
// creation, never mid-conversation, because switching ratchet
// implementations mid-stream would diverge state. Op failures on a
// live core surface as structured native errors.
// ---------------------------------------------------------------------------

export type SignalAddressInput = {
	name: string
	device: number
}

export type SignalKeyPairInput = {
	publicKey: Buffer
	privateKey: Buffer
}

export type SignalBootstrapInput = {
	identityKeyPair: SignalKeyPairInput
	registrationId: number
	signedPreKey: {
		keyId: number
		keyPair: SignalKeyPairInput
		signature: Buffer
	}
	preKeys: {
		keyId: number
		keyPair: SignalKeyPairInput
	}[]
}

export type SignalBundleInput = {
	registrationId: number
	identityKey: Buffer
	signedPreKey: {
		keyId: number
		publicKey: Buffer
		signature: Buffer
	}
	preKey?: {
		keyId: number
		publicKey: Buffer
	}
}

/** State batch in Baileys store formats (import direction). */
export type SignalStateBatch = {
	sessions?: { [address: string]: unknown }
	senderKeys?: { [name: string]: unknown[] }
	identities?: { [address: string]: Buffer }
	/**
	 * One-time pre-keys to add to the core (Fase 10): bootstrap seeds
	 * the initial set; replenished pre-keys are imported on demand when
	 * a pkmsg references one the core has not seen.
	 */
	preKeys?: { keyId: number; keyPair: SignalKeyPairInput }[]
}

export type SignalRoutingStats = {
	coresCreated: number
	ops: number
	mutationCommits: number
}

const signalStats: SignalRoutingStats = { coresCreated: 0, ops: 0, mutationCommits: 0 }

export const getSignalRoutingStats = (): SignalRoutingStats => ({ ...signalStats })

export const resetSignalRoutingStats = (): void => {
	signalStats.coresCreated = 0
	signalStats.ops = 0
	signalStats.mutationCommits = 0
}

/** Pending mutation batch in Baileys store formats (export direction). */
export type SignalMutations = {
	sessions: { [address: string]: unknown | null }
	senderKeys: { [name: string]: unknown[] | null }
	identities: { [address: string]: Buffer | null }
	preKeys: { [keyId: string]: null }
	lidMappings: { [pnUser: string]: string | null }
}

export type HybridSignalCore = {
	readonly coreId: bigint
	bootstrap: (input: SignalBootstrapInput) => void
	importState: (batch: SignalStateBatch) => void
	processBundle: (address: SignalAddressInput, bundle: SignalBundleInput) => void
	encrypt: (address: SignalAddressInput, data: Buffer) => { type: 'pkmsg' | 'msg'; ciphertext: Buffer }
	decrypt: (
		address: SignalAddressInput,
		type: 'pkmsg' | 'msg',
		ciphertext: Buffer
	) => { plaintext: Buffer; identityChanged: boolean }
	createSkdm: (groupId: string, author: SignalAddressInput) => Buffer
	encryptGroup: (groupId: string, author: SignalAddressInput, data: Buffer) => Buffer
	processSkdm: (groupId: string, author: SignalAddressInput, skdm: Buffer) => void
	decryptGroup: (groupId: string, author: SignalAddressInput, ciphertext: Buffer) => Buffer
	exportMutations: () => SignalMutations
	ackMutations: () => void
	lidLearn: (pairs: { pn: string; lid: string }[]) => void
	lidResolve: (pns: string[]) => { resolved: { pn: string; lid: string }[]; unknown: string[] }
	lidResolveReverse: (lids: string[]) => { resolved: { pn: string; lid: string }[]; unknown: string[] }
	destroy: () => boolean
}

const b64encode = (b: Uint8Array): string => Buffer.from(b).toString('base64')
const b64decode = (s: string): Buffer => Buffer.from(s, 'base64')

const keyPairToJson = (kp: SignalKeyPairInput): { publicKey: string; privateKey: string } => ({
	publicKey: b64encode(kp.publicKey),
	privateKey: b64encode(kp.privateKey)
})

/** SenderKeyStateStructure[] with Uint8Array fields -> base64 JSON shape the Rust side consumes. */
const senderStructuresToJson = (structures: unknown[]): unknown[] =>
	structures.map(s => {
		const st = s as {
			senderKeyId: number
			senderChainKey: { iteration: number; seed: Uint8Array }
			senderSigningKey: { public: Uint8Array; private?: Uint8Array }
			senderMessageKeys: { iteration: number; seed: Uint8Array }[]
		}
		return {
			senderKeyId: st.senderKeyId,
			senderChainKey: { iteration: st.senderChainKey.iteration, seed: b64encode(st.senderChainKey.seed) },
			senderSigningKey: {
				public: b64encode(st.senderSigningKey.public),
				private: st.senderSigningKey.private ? b64encode(st.senderSigningKey.private) : null
			},
			senderMessageKeys: (st.senderMessageKeys || []).map(mk => ({
				iteration: mk.iteration,
				seed: b64encode(mk.seed)
			}))
		}
	})

/** Base64 JSON sender-key structures (Rust export) -> SenderKeyStateStructure[] with Buffer fields. */
const senderStructuresFromJson = (structures: unknown[]): unknown[] =>
	structures.map(s => {
		const st = s as {
			senderKeyId: number
			senderChainKey: { iteration: number; seed: string }
			senderSigningKey: { public: string; private: string | null }
			senderMessageKeys: { iteration: number; seed: string }[]
		}
		return {
			senderKeyId: st.senderKeyId,
			senderChainKey: { iteration: st.senderChainKey.iteration, seed: b64decode(st.senderChainKey.seed) },
			senderSigningKey: {
				public: b64decode(st.senderSigningKey.public),
				...(st.senderSigningKey.private ? { private: b64decode(st.senderSigningKey.private) } : {})
			},
			senderMessageKeys: (st.senderMessageKeys || []).map(mk => ({
				iteration: mk.iteration,
				seed: b64decode(mk.seed)
			}))
		}
	})

/**
 * Create a Signal hybrid core, or `null` when the module is disabled
 * (flag off / native missing) — the caller then uses the TS repository.
 */
export const createSignalHybridCore = (): HybridSignalCore | null => {
	if (process.env.BAILEYS_HYBRID_SIGNAL !== '1' || !isNativeAvailable()) {
		return null
	}

	const native = loadNative()
	if (!native?.signalCallInto || !native.noisePendingSize) {
		return null
	}

	const coreId = native.createCore()
	signalStats.coresCreated++

	const call = (op: string, header: object, data: Buffer): { header: Record<string, unknown>; data: Buffer } => {
		signalStats.ops++
		const headerBuf = Buffer.from(JSON.stringify(header), 'utf8')
		let out = Buffer.allocUnsafe(Math.max(data.length + headerBuf.length + 4096, 8192))
		let written = native.signalCallInto!(coreId, op, headerBuf, data, out)
		if (written === 0) {
			const size = native.noisePendingSize!(coreId)
			if (!size) {
				throw new Error(`signal op ${op}: native reported a too-small buffer but no pending output`)
			}

			out = Buffer.allocUnsafe(size)
			written = native.signalCallInto!(coreId, op, headerBuf, data, out)
			if (written === 0) {
				throw new Error(`signal op ${op}: native retry still reports a too-small buffer`)
			}
		}

		const envelope = out.subarray(0, written)
		const headerLen = envelope.readUInt32BE(0)
		const headerJson = JSON.parse(envelope.subarray(4, 4 + headerLen).toString('utf8')) as Record<string, unknown>
		return { header: headerJson, data: Buffer.from(envelope.subarray(4 + headerLen)) }
	}

	const core: HybridSignalCore = {
		coreId,
		bootstrap: input => {
			call(
				'bootstrap',
				{
					identityKeyPair: keyPairToJson(input.identityKeyPair),
					registrationId: input.registrationId,
					signedPreKey: {
						keyId: input.signedPreKey.keyId,
						keyPair: keyPairToJson(input.signedPreKey.keyPair),
						signature: b64encode(input.signedPreKey.signature)
					},
					preKeys: input.preKeys.map(pk => ({ keyId: pk.keyId, keyPair: keyPairToJson(pk.keyPair) }))
				},
				Buffer.alloc(0)
			)
		},
		importState: batch => {
			const header: Record<string, unknown> = {}
			if (batch.sessions) {
				header.sessions = batch.sessions
			}

			if (batch.identities) {
				header.identities = Object.fromEntries(
					Object.entries(batch.identities).map(([addr, key]) => [addr, b64encode(key)])
				)
			}

			if (batch.senderKeys) {
				header.senderKeys = Object.fromEntries(
					Object.entries(batch.senderKeys).map(([name, structures]) => [name, senderStructuresToJson(structures)])
				)
			}

			if (batch.preKeys) {
				header.preKeys = batch.preKeys.map(pk => ({ keyId: pk.keyId, keyPair: keyPairToJson(pk.keyPair) }))
			}

			call('import', header, Buffer.alloc(0))
		},
		processBundle: (address, bundle) => {
			call(
				'bundle',
				{
					address,
					bundle: {
						registrationId: bundle.registrationId,
						identityKey: b64encode(bundle.identityKey),
						signedPreKey: {
							keyId: bundle.signedPreKey.keyId,
							publicKey: b64encode(bundle.signedPreKey.publicKey),
							signature: b64encode(bundle.signedPreKey.signature)
						},
						...(bundle.preKey
							? { preKey: { keyId: bundle.preKey.keyId, publicKey: b64encode(bundle.preKey.publicKey) } }
							: {})
					}
				},
				Buffer.alloc(0)
			)
		},
		encrypt: (address, data) => {
			const { header, data: ciphertext } = call('encrypt', { address }, data)
			return { type: header.type as 'pkmsg' | 'msg', ciphertext }
		},
		decrypt: (address, type, ciphertext) => {
			const { header, data: plaintext } = call('decrypt', { address, type }, ciphertext)
			return { plaintext, identityChanged: header.identityChanged === true }
		},
		createSkdm: (groupId, author) => call('skdm_create', { groupId, author }, Buffer.alloc(0)).data,
		encryptGroup: (groupId, author, data) => call('group_encrypt', { groupId, author }, data).data,
		processSkdm: (groupId, author, skdm) => {
			call('skdm_process', { groupId, author }, skdm)
		},
		decryptGroup: (groupId, author, ciphertext) => call('group_decrypt', { groupId, author }, ciphertext).data,
		exportMutations: () => {
			const { header } = call('export', {}, Buffer.alloc(0))
			const sessions = (header.sessions || {}) as { [address: string]: unknown | null }
			const senderKeysRaw = (header.senderKeys || {}) as { [name: string]: unknown[] | null }
			const senderKeys: { [name: string]: unknown[] | null } = {}
			for (const [name, structures] of Object.entries(senderKeysRaw)) {
				senderKeys[name] = structures === null ? null : senderStructuresFromJson(structures)
			}

			const identitiesRaw = (header.identities || {}) as { [address: string]: string | null }
			const identities: { [address: string]: Buffer | null } = {}
			for (const [addr, key] of Object.entries(identitiesRaw)) {
				identities[addr] = key === null ? null : b64decode(key)
			}

			return {
				sessions,
				senderKeys,
				identities,
				preKeys: (header.preKeys || {}) as { [keyId: string]: null },
				lidMappings: (header.lidMappings || {}) as { [pnUser: string]: string | null }
			}
		},
		ackMutations: () => {
			call('ack', {}, Buffer.alloc(0))
			signalStats.mutationCommits++
		},
		lidLearn: pairs => {
			call('lid_learn', { pairs }, Buffer.alloc(0))
		},
		lidResolve: pns => {
			const { header } = call('lid_resolve', { pns }, Buffer.alloc(0))
			return header as unknown as { resolved: { pn: string; lid: string }[]; unknown: string[] }
		},
		lidResolveReverse: lids => {
			const { header } = call('lid_resolve_rev', { lids }, Buffer.alloc(0))
			return header as unknown as { resolved: { pn: string; lid: string }[]; unknown: string[] }
		},
		destroy: () => native.destroyCore(coreId)
	}

	return core
}

// ---------------------------------------------------------------------------
// R-5: media crypto — the byte work of src/Utils/messages-media.ts
// (HKDF key expansion, AES-256-CBC, HMAC-SHA256 + the 10-byte MAC),
// behind BAILEYS_HYBRID_MEDIA=1 (default off). Scheduling and HTTP I/O
// stay in TS (TS-6); only the crypto moves. No existing call sites are
// rewired: the entries below return null when the module is disabled
// and callers keep the TS path.
//
// Semantics (parity-proven against the TS implementation):
// - Keys: HKDF-SHA256(mediaKey, 112, info = `WhatsApp <X> Keys`);
//   iv/cipherKey/macKey are the [0,16)/[16,48)/[48,80) slices.
// - Encrypt is deterministic (the IV derives from the media key), so
//   Rust and TS ciphertexts are byte-identical. The file layout is
//   ciphertext || mac, mac = HMAC-SHA256(macKey, iv || ct)[0..10].
// - §11 (GHSA-j837-5w38-8ccf): MAC verification on decrypt is a
//   distinct, non-skippable step inside the Rust decrypt path — there
//   is no flag to turn it off. One-shot decrypt verifies before any
//   plaintext is returned. Chunked decrypt, like the TS transform,
//   emits plaintext before the verdict: that data is UNTRUSTED until
//   finish() returns without error (finish is where the MAC check
//   happens, in the TS order: truncated -> mismatch -> empty ->
//   padding). Verdicts are thrown as structured MEDIA_* errors and
//   are NOT masked by a TS fallback (mirrors the R-3 PROTO_DECODE
//   ruling); the fallback decision is made before an operation or
//   session starts, never mid-stream (mirrors the R-4 ruling).
// - No media key material appears in any error string.
// ---------------------------------------------------------------------------

export type MediaKeysHybrid = {
	iv: Buffer
	cipherKey: Buffer
	macKey: Buffer
}

export type MediaEncryptResult = {
	/** ciphertext || mac, ready to upload */
	encFile: Buffer
	mac: Buffer
	fileSha256: Buffer
	fileEncSha256: Buffer
	fileLength: number
}

export type HybridMediaEncryptor = {
	update: (chunk: Uint8Array) => Buffer
	finish: () => {
		finalChunk: Buffer
		mac: Buffer
		fileSha256: Buffer
		fileEncSha256: Buffer
		fileLength: number
	}
	destroy: () => boolean
}

export type HybridMediaDecryptor = {
	/** Plaintext chunk — UNTRUSTED until finish() succeeds (see above). */
	update: (chunk: Uint8Array) => Buffer
	/** Final plaintext tail; throws the MEDIA_* verdict on failure. */
	finish: () => Buffer
	destroy: () => boolean
}

export type MediaRoutingStats = {
	rustKeys: number
	rustEncrypts: number
	rustDecrypts: number
	nullReturns: number
}

const mediaStats: MediaRoutingStats = { rustKeys: 0, rustEncrypts: 0, rustDecrypts: 0, nullReturns: 0 }

export const getMediaRoutingStats = (): MediaRoutingStats => ({ ...mediaStats })

export const resetMediaRoutingStats = (): void => {
	mediaStats.rustKeys = 0
	mediaStats.rustEncrypts = 0
	mediaStats.rustDecrypts = 0
	mediaStats.nullReturns = 0
}

/** Same info string as messages-media's hkdfInfoKey, from the same map. */
const mediaInfoKey = (type: MediaType): string => `WhatsApp ${MEDIA_HKDF_KEY_MAPPING[type]} Keys`

const mediaNative = (): NativeCoreBindings | null => {
	if (process.env.BAILEYS_HYBRID_MEDIA !== '1' || !isNativeAvailable()) {
		return null
	}

	return loadNative()
}

const asMediaBuffer = (data: Uint8Array): Buffer => (Buffer.isBuffer(data) ? data : Buffer.from(data))

/**
 * Derive the media keys through Rust, or return null when the module
 * is disabled (flag off / native missing / exports missing) — the
 * caller then uses TS getMediaKeys. Native failures (e.g. an empty
 * media key) are thrown, not fallen back from.
 */
export const getMediaKeysHybrid = (mediaKey: Uint8Array, mediaType: MediaType): MediaKeysHybrid | null => {
	const native = mediaNative()
	if (!native?.mediaKeys) {
		mediaStats.nullReturns++
		return null
	}

	const out = Buffer.alloc(112)
	const written = native.mediaKeys(asMediaBuffer(mediaKey), mediaInfoKey(mediaType), out)
	if (written !== 112) {
		throw new Error(`mediaKeys: native wrote ${written}, expected the 112-byte expansion`)
	}

	mediaStats.rustKeys++
	return {
		iv: Buffer.from(out.subarray(0, 16)),
		cipherKey: Buffer.from(out.subarray(16, 48)),
		macKey: Buffer.from(out.subarray(48, 80))
	}
}

/** One-shot media encryption through Rust (see the section header). */
export const encryptMediaHybrid = (
	mediaKey: Uint8Array,
	mediaType: MediaType,
	plaintext: Uint8Array
): MediaEncryptResult | null => {
	const native = mediaNative()
	if (!native?.mediaEncryptFullInto || !native.mediaEncryptFullSize) {
		mediaStats.nullReturns++
		return null
	}

	const key = asMediaBuffer(mediaKey)
	const info = mediaInfoKey(mediaType)
	const data = asMediaBuffer(plaintext)
	const envelope = callInto(
		(input, out) => native.mediaEncryptFullInto!(key, info, input, out),
		input => native.mediaEncryptFullSize!(key, info, input),
		data,
		data.length + 128
	)
	const encLen = envelope.readUInt32BE(0)
	const encFile = Buffer.from(envelope.subarray(4, 4 + encLen))
	mediaStats.rustEncrypts++
	return {
		encFile,
		mac: Buffer.from(encFile.subarray(encFile.length - 10)),
		fileSha256: Buffer.from(envelope.subarray(4 + encLen, 4 + encLen + 32)),
		fileEncSha256: Buffer.from(envelope.subarray(4 + encLen + 32, 4 + encLen + 64)),
		fileLength: data.length
	}
}

/**
 * One-shot media decryption of a full file (ciphertext || mac)
 * through Rust. The MAC is verified inside Rust before any plaintext
 * leaves; verdict failures throw structured MEDIA_* errors.
 */
export const decryptMediaHybrid = (mediaKey: Uint8Array, mediaType: MediaType, encFile: Uint8Array): Buffer | null => {
	const native = mediaNative()
	if (!native?.mediaDecryptInto || !native.mediaDecryptSize) {
		mediaStats.nullReturns++
		return null
	}

	const key = asMediaBuffer(mediaKey)
	const info = mediaInfoKey(mediaType)
	const data = asMediaBuffer(encFile)
	// Plaintext never exceeds the input length, so a data-sized buffer
	// always fits; a 0 return therefore means a genuinely empty
	// plaintext (the into-pattern's too-small signal collides with it).
	// The size query — a pure re-run — disambiguates.
	const out = Buffer.allocUnsafe(Math.max(data.length, 16))
	const written = native.mediaDecryptInto(key, info, data, out)
	if (written === 0 && native.mediaDecryptSize(key, info, data) > 0) {
		throw new Error('mediaDecrypt: native reported a too-small buffer for a data-sized output')
	}

	mediaStats.rustDecrypts++
	return Buffer.from(out.subarray(0, written))
}

type MediaSessionHandle = {
	coreId: bigint
	sessionId: bigint
	native: NativeCoreBindings
	callIntoSession: (fn: (out: Buffer) => number, estimate: number) => Buffer
	destroy: () => boolean
}

const createMediaSession = (
	mediaKey: Uint8Array,
	mediaType: MediaType,
	decrypt: boolean
): MediaSessionHandle | null => {
	const native = mediaNative()
	if (
		!native?.mediaEncryptBegin ||
		!native?.mediaDecryptBegin ||
		!native?.mediaSessionDestroy ||
		!native?.noisePendingSize
	) {
		mediaStats.nullReturns++
		return null
	}

	const coreId = native.createCore()
	try {
		const begin = decrypt ? native.mediaDecryptBegin : native.mediaEncryptBegin
		const sessionId = begin(coreId, asMediaBuffer(mediaKey), mediaInfoKey(mediaType))
		// Stateful ops cannot be re-run for sizing: a too-small buffer
		// stashes the result in the core and the retry of the same call
		// serves it verbatim (the R-2/R-4 pending discipline, reported
		// by the shared noisePendingSize export).
		const callIntoSession = (fn: (out: Buffer) => number, estimate: number): Buffer => {
			let out = Buffer.allocUnsafe(Math.max(estimate, 64))
			let written = fn(out)
			if (written === 0) {
				const size = native.noisePendingSize!(coreId)
				if (size) {
					out = Buffer.allocUnsafe(size)
					written = fn(out)
					if (written === 0) {
						throw new Error('media session op retry still reports a too-small buffer')
					}
				}
				// No stash: a streaming update legitimately produced no
				// output yet (a partial block is being held in Rust).
			}

			return Buffer.from(out.subarray(0, written))
		}

		let destroyed = false
		return {
			coreId,
			sessionId,
			native,
			callIntoSession,
			destroy: () => {
				if (destroyed) {
					return false
				}

				destroyed = true
				try {
					native.mediaSessionDestroy!(coreId, sessionId)
				} catch {
					// the session may already be consumed by finish()
				}

				return native.destroyCore(coreId)
			}
		}
	} catch (e) {
		native.destroyCore(coreId)
		throw e
	}
}

/** Create a chunked media encryptor, or null when the module is off. */
export const createMediaEncryptorHybrid = (mediaKey: Uint8Array, mediaType: MediaType): HybridMediaEncryptor | null => {
	const handle = createMediaSession(mediaKey, mediaType, false)
	if (!handle) {
		return null
	}

	const { native, coreId, sessionId } = handle
	let finished = false
	return {
		update: chunk => {
			if (finished) {
				throw new Error('media encryptor already finished')
			}

			const data = asMediaBuffer(chunk)
			mediaStats.rustEncrypts++
			return handle.callIntoSession(
				out => native.mediaEncryptUpdateInto!(coreId, sessionId, data, out),
				data.length + 32
			)
		},
		finish: () => {
			if (finished) {
				throw new Error('media encryptor already finished')
			}

			finished = true
			try {
				const layout = handle.callIntoSession(out => native.mediaEncryptFinishInto!(coreId, sessionId, out), 256)
				const finalLen = layout.readUInt32BE(0)
				const macOff = 4 + finalLen
				const shaOff = macOff + 10
				const encShaOff = shaOff + 32
				return {
					finalChunk: Buffer.from(layout.subarray(4, macOff)),
					mac: Buffer.from(layout.subarray(macOff, shaOff)),
					fileSha256: Buffer.from(layout.subarray(shaOff, encShaOff)),
					fileEncSha256: Buffer.from(layout.subarray(encShaOff, encShaOff + 32)),
					fileLength: Number(layout.readBigUInt64BE(encShaOff + 32))
				}
			} finally {
				handle.destroy()
			}
		},
		destroy: () => handle.destroy()
	}
}

/** Create a chunked media decryptor, or null when the module is off. */
export const createMediaDecryptorHybrid = (mediaKey: Uint8Array, mediaType: MediaType): HybridMediaDecryptor | null => {
	const handle = createMediaSession(mediaKey, mediaType, true)
	if (!handle) {
		return null
	}

	const { native, coreId, sessionId } = handle
	let finished = false
	return {
		update: chunk => {
			if (finished) {
				throw new Error('media decryptor already finished')
			}

			const data = asMediaBuffer(chunk)
			mediaStats.rustDecrypts++
			return handle.callIntoSession(
				out => native.mediaDecryptUpdateInto!(coreId, sessionId, data, out),
				data.length + 32
			)
		},
		finish: () => {
			if (finished) {
				throw new Error('media decryptor already finished')
			}

			finished = true
			try {
				const layout = handle.callIntoSession(out => native.mediaDecryptFinishInto!(coreId, sessionId, out), 64)
				const tailLen = layout.readUInt8(0)
				return Buffer.from(layout.subarray(1, 1 + tailLen))
			} finally {
				handle.destroy()
			}
		},
		destroy: () => handle.destroy()
	}
}

// ---------------------------------------------------------------------------
// R-6: history-sync processor.
//
// - The whole burst path runs in Rust (native/src/history.rs):
//   streaming zlib inflate (total inflated bytes capped — the
//   zip-bomb guard), a streaming HistorySync wire parse, and the
//   extraction processHistoryMessage performs. Neither the inflated
//   blob nor the decoded HistorySync tree is ever materialised here.
// - TS receives BOUNDED batches: each batch frame carries at most
//   `batchMaxRecords` records and `batchMaxBytes` bytes (defaults
//   500 / 1 MiB, enforced in Rust), and the record queue behind them
//   is capped too (B7 backpressure — feed throws HISTORY_BACKPRESSURE
//   if the caller feeds without draining; this bridge drains after
//   every feed slice, so a well-behaved caller never sees it).
// - Record payloads are the original wire bytes of each submessage,
//   decoded here with the same protobufjs decoders the TS pipeline
//   uses; derived data (LID mappings, lastMessageRecvTimestamp,
//   stub contacts) travels as JSON meta in the batch header. The
//   reassembled result is shape-identical to processHistoryMessage's
//   return value.
// - The function is async and yields to the event loop between feed
//   slices and batch drains, so no single native call or decode
//   burst can pin the loop the way inflateSync + a full-tree decode
//   does on the TS path (the design's event-loop-lag gate).
// - Gated by BAILEYS_HYBRID_HISTORY=1, default off: returns null
//   when disabled, and the caller then runs the TS pipeline.
//   Native HISTORY_* verdicts (corrupt blob, oversize, backpressure)
//   are thrown, never masked by a fallback — the decision is made
//   before processing starts, never mid-stream (R-3/R-4 precedent).
// ---------------------------------------------------------------------------

export type ProcessedHistoryHybrid = {
	chats: Chat[]
	contacts: Contact[]
	messages: WAMessage[]
	lidPnMappings: LIDMapping[]
	pastParticipants: proto.PastParticipants[]
	syncType: number
	/** protobufjs decodes an absent optional uint32 as null; TS passes it through verbatim. */
	progress: number | null
}

export type HistoryProcessOptions = {
	/** Cap on total inflated bytes (zip-bomb guard). 0/omitted = the Rust default (256 MiB). */
	maxInflatedBytes?: number
	/** Max records per batch. 0/omitted = 500. */
	batchMaxRecords?: number
	/** Max bytes per batch frame. 0/omitted = 1 MiB. */
	batchMaxBytes?: number
	/** Max queued record bytes inside Rust before HISTORY_BACKPRESSURE. 0/omitted = 16 MiB. */
	queueMaxBytes?: number
	/**
	 * Compressed bytes per historyFeed call. Default 16 KiB: measured
	 * on the bench fixture, a 256 KiB slice inflates to ~3.4 MB and
	 * parses in one ~95 ms native segment, while 16 KiB slices keep
	 * the longest segment in the ~20-30 ms class at equal or better
	 * wall time (4 KiB slices lose to per-call overhead).
	 */
	feedSliceBytes?: number
}

export type HistoryRoutingStats = {
	rustRuns: number
	nullReturns: number
	batches: number
	records: number
	maxBatchRecords: number
	maxBatchBytes: number
	maxRecordBytes: number
}

const historyStats: HistoryRoutingStats = {
	rustRuns: 0,
	nullReturns: 0,
	batches: 0,
	records: 0,
	maxBatchRecords: 0,
	maxBatchBytes: 0,
	maxRecordBytes: 0
}

export const getHistoryRoutingStats = (): HistoryRoutingStats => ({ ...historyStats })

export const resetHistoryRoutingStats = (): void => {
	historyStats.rustRuns = 0
	historyStats.nullReturns = 0
	historyStats.batches = 0
	historyStats.records = 0
	historyStats.maxBatchRecords = 0
	historyStats.maxBatchBytes = 0
	historyStats.maxRecordBytes = 0
}

const historyNative = (): NativeCoreBindings | null => {
	if (process.env.BAILEYS_HYBRID_HISTORY !== '1' || !isNativeAvailable()) {
		return null
	}

	return loadNative()
}

type HistoryBatchRecord = {
	k: number
	len: number
	meta?: {
		lidMapping?: LIDMapping | null
		lastRecv?: number | null
		stubs?: { id: string | null; verifiedName: string }[]
		msgs?: number
		lid?: string
		pn?: string
		id?: string
		pushname?: string
	}
}

type HistoryBatchHeader = {
	v: number
	final: boolean
	syncType?: number | null
	progress?: number | null
	records: HistoryBatchRecord[]
}

const yieldTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

/**
 * Process a (decrypted) history-sync blob through Rust: streaming
 * inflate + parse + extraction, bounded batches out. Returns the
 * processHistoryMessage-shaped result, or null when the module is
 * disabled (flag off / native missing) — the caller then runs the
 * TS pipeline (inflate + HistorySync.decode + processHistoryMessage).
 */
export const processHistorySyncHybrid = async (
	compressed: Uint8Array,
	options: HistoryProcessOptions = {}
): Promise<ProcessedHistoryHybrid | null> => {
	const native = historyNative()
	if (
		!native?.historyBegin ||
		!native?.historyFeed ||
		!native?.historyFinish ||
		!native?.historyStatus ||
		!native?.historyNextBatchInto ||
		!native?.historySessionDestroy ||
		!native?.noisePendingSize
	) {
		historyStats.nullReturns++
		return null
	}

	historyStats.rustRuns++
	const data = asMediaBuffer(compressed)
	const coreId = native.createCore()
	try {
		const session = native.historyBegin(
			coreId,
			options.maxInflatedBytes ?? 0,
			options.batchMaxRecords ?? 0,
			options.batchMaxBytes ?? 0,
			options.queueMaxBytes ?? 0
		)

		const chats: Chat[] = []
		const contacts: Contact[] = []
		const messages: WAMessage[] = []
		const directMappings: LIDMapping[] = []
		const chatMappings: LIDMapping[] = []
		const pastParticipants: proto.PastParticipants[] = []
		let currentChat: Chat | null = null
		let currentChatMessages = 0
		let finalHeader: HistoryBatchHeader | null = null

		const processFrame = (frame: Buffer): void => {
			const headerLen = frame.readUInt32BE(0)
			const header = JSON.parse(frame.subarray(4, 4 + headerLen).toString('utf8')) as HistoryBatchHeader
			historyStats.batches++
			historyStats.maxBatchBytes = Math.max(historyStats.maxBatchBytes, frame.length)
			historyStats.maxBatchRecords = Math.max(historyStats.maxBatchRecords, header.records.length)
			if (header.final) {
				finalHeader = header
				return
			}

			let off = 4 + headerLen
			for (const rec of header.records) {
				const payload = frame.subarray(off, off + rec.len)
				off += rec.len
				historyStats.records++
				historyStats.maxRecordBytes = Math.max(historyStats.maxRecordBytes, rec.len)
				switch (rec.k) {
					case 0: {
						// Conversation (wire bytes with `messages` stripped in Rust)
						const chat = proto.Conversation.decode(payload) as unknown as Chat
						// Mirror processHistoryMessage: drop the decoded
						// messages array, then re-add [{first message}] when
						// the first message record for this chat arrives.
						delete (chat as { messages?: unknown }).messages
						if (rec.meta?.lastRecv !== null && rec.meta?.lastRecv !== undefined) {
							chat.lastMessageRecvTimestamp = rec.meta.lastRecv
						}

						chats.push(chat)
						contacts.push({
							id: chat.id!,
							name: chat.displayName || chat.name || chat.username || undefined,
							username: chat.username || undefined,
							lid: chat.lidJid || chat.accountLid || undefined,
							phoneNumber: chat.pnJid || undefined
						})
						if (rec.meta?.lidMapping) {
							chatMappings.push(rec.meta.lidMapping)
						}

						for (const stub of rec.meta?.stubs || []) {
							contacts.push({ id: stub.id ?? undefined, verifiedName: stub.verifiedName } as Contact)
						}

						currentChat = chat
						currentChatMessages = 0
						break
					}

					case 1: {
						const message = proto.WebMessageInfo.decode(payload) as unknown as WAMessage
						messages.push(message)
						if (currentChat && currentChatMessages === 0) {
							currentChat.messages = [{ message }]
						}

						currentChatMessages++
						break
					}

					case 2:
						pastParticipants.push(proto.PastParticipants.decode(payload))
						break
					case 3:
						directMappings.push({ lid: rec.meta!.lid!, pn: rec.meta!.pn! })
						break
					case 4:
						contacts.push({ id: rec.meta!.id!, notify: rec.meta!.pushname! })
						break
					default:
						throw new Error(`history batch: unknown record kind ${rec.k}`)
				}
			}
		}

		const pullBatch = (): boolean => {
			let out = Buffer.allocUnsafe(64 * 1024)
			let written = native.historyNextBatchInto!(coreId, session, out)
			if (written === 0) {
				const size = native.noisePendingSize!(coreId)
				if (!size) {
					return false
				}

				out = Buffer.allocUnsafe(size)
				written = native.historyNextBatchInto!(coreId, session, out)
				if (written === 0) {
					throw new Error('history batch retry still reports a too-small buffer')
				}
			}

			processFrame(out.subarray(0, written))
			return true
		}

		// Yield between batch pulls as well as between feeds: a single
		// feed can make many batches ready, and decoding them in one
		// tight loop would re-create the event-loop block this module
		// exists to remove (measured: a 229 ms segment before this).
		const drain = async (): Promise<void> => {
			while (pullBatch()) {
				await yieldTurn()
			}
		}

		try {
			const slice = Math.max(options.feedSliceBytes ?? 16 * 1024, 1)
			for (let off = 0; off < data.length; off += slice) {
				native.historyFeed(coreId, session, data.subarray(off, Math.min(off + slice, data.length)))
				await drain()
			}

			native.historyFinish(coreId, session)
			// Pull until the final frame (syncType/progress) arrives.
			for (let guard = 0; !finalHeader; guard++) {
				if (guard > 100000) {
					throw new Error('history drain: final frame never arrived')
				}

				if (!pullBatch()) {
					const status = JSON.parse(native.historyStatus(coreId, session)) as { drained: boolean }
					if (status.drained) {
						throw new Error('history drain: processor drained without a final frame')
					}

					await yieldTurn()
				}
			}
		} finally {
			try {
				native.historySessionDestroy(coreId, session)
			} catch {
				// session may already be gone if the core is being torn down
			}
		}

		const fin = finalHeader as HistoryBatchHeader | null
		return {
			chats,
			contacts,
			messages,
			lidPnMappings: [...directMappings, ...chatMappings],
			pastParticipants,
			syncType: fin?.syncType ?? 0,
			progress: fin?.progress ?? null
		}
	} finally {
		native.destroyCore(coreId)
	}
}

// ---------------------------------------------------------------------------
// R-7: app-state sync engine (LTHash + patch/snapshot MAC verification
// + Syncd patch/snapshot application) in Rust.
//
// Gated by BAILEYS_HYBRID_APPSTATE=1 (default off); returns null when
// the module is disabled so the caller keeps the TS pipeline
// (decodePatches / decodeSyncdSnapshot in Utils/chat-utils). One ASF1
// frame crosses per patch/snapshot (B1): collection name, validate /
// collect options, the caller's LTHashState, every app-state key the
// patch may reference (keyId -> keyData; keys are supplied per
// operation, the store stays in TS per §12), and the Syncd wire bytes.
//
// Verification outcomes are DATA, not exceptions: the result carries
// a status and an explicit resyncRequired signal, so a MAC or LTHash
// failure can never be silently accepted. The status vocabulary
// mirrors the TS failure semantics exactly (see native/src/appstate.rs
// for the line-by-line mapping):
//   applied                        patch/snapshot verified and applied
//   applied-snapshot-mac-mismatch  applied, but the resulting LTHash
//                                  does not match the patch's
//                                  snapshotMac (TS: warn + stop the
//                                  collection) — resyncRequired
//   patch-mac-invalid              nothing applied; version advanced,
//                                  hash/map untouched — resyncRequired
//   index-mac-invalid              aborted mid-patch; mutations before
//                                  the bad record are returned, state
//                                  hash/map untouched — resyncRequired
//   snapshot-mac-invalid           snapshot state computed but its MAC
//                                  does not verify (TS keeps the
//                                  partial state with a warning) —
//                                  resyncRequired, state returned
//   missing-key                    an app-state key was not supplied;
//                                  TS throws isMissingKey and the
//                                  chats layer parks the collection —
//                                  NOT a resync, state is null
//   malformed                      structurally broken patch/snapshot
//                                  — resyncRequired
// State write-back follows the R-4 discipline: the returned state is
// the caller's to persist (TS store is the source of truth, §12);
// nothing is retained in Rust between calls.
// ---------------------------------------------------------------------------

export type AppStateStatus =
	| 'applied'
	| 'applied-snapshot-mac-mismatch'
	| 'patch-mac-invalid'
	| 'index-mac-invalid'
	| 'snapshot-mac-invalid'
	| 'missing-key'
	| 'malformed'

export type AppStateKeyInput = {
	keyId: Uint8Array
	keyData: Uint8Array
}

export type AppStateOptions = {
	/** Mirror of decodePatches/decodeSyncdSnapshot's validateMacs. Default true. */
	validateMacs?: boolean
	/** When false, mutations are processed but not returned (TS's no-op onMutation). Default true. */
	collectMutations?: boolean
}

export type AppStateResultHybrid = {
	status: AppStateStatus
	resyncRequired: boolean
	/** null when MAC validation was disabled. */
	snapshotMacValid: boolean | null
	/** null on missing-key and on wire-level malformed input. */
	state: LTHashState | null
	mutations: ChatMutation[]
}

export type AppStateRoutingStats = {
	rustPatches: number
	rustSnapshots: number
	rustEncodes: number
	nullReturns: number
	resyncs: number
}

const appStateStats: AppStateRoutingStats = {
	rustPatches: 0,
	rustSnapshots: 0,
	rustEncodes: 0,
	nullReturns: 0,
	resyncs: 0
}

export const getAppStateRoutingStats = (): AppStateRoutingStats => ({ ...appStateStats })

export const resetAppStateRoutingStats = (): void => {
	appStateStats.rustPatches = 0
	appStateStats.rustSnapshots = 0
	appStateStats.rustEncodes = 0
	appStateStats.nullReturns = 0
	appStateStats.resyncs = 0
}

const appStateNative = (): NativeCoreBindings | null => {
	if (process.env.BAILEYS_HYBRID_APPSTATE !== '1' || !isNativeAvailable()) {
		return null
	}

	return loadNative()
}

const ASF1_MAGIC = Buffer.from('ASF1')

type AppStateHeaderOut = {
	status: AppStateStatus
	resyncRequired: boolean
	snapshotMacValid: boolean | null
	state: { version: number; hash: string; indexValueMap: [string, string][] } | null
	mutations: { indexJson: string; syncAction: string }[]
}

const runAppStateOp = (
	intoFn: (input: Buffer, out: Buffer) => number,
	sizeFn: (input: Buffer) => number,
	header: object,
	wire: Uint8Array
): AppStateResultHybrid => {
	const headerBytes = Buffer.from(JSON.stringify(header))
	const input = Buffer.concat([
		ASF1_MAGIC,
		(() => {
			const b = Buffer.alloc(4)
			b.writeUInt32BE(headerBytes.length)
			return b
		})(),
		headerBytes,
		Buffer.from(wire)
	])
	const out = callInto(intoFn, sizeFn, input, input.length + 1024)
	const headerLen = out.readUInt32BE(0)
	const parsed = JSON.parse(out.subarray(4, 4 + headerLen).toString()) as AppStateHeaderOut

	const state: LTHashState | null = parsed.state
		? {
				version: parsed.state.version,
				hash: Buffer.from(parsed.state.hash, 'base64'),
				indexValueMap: Object.fromEntries(
					parsed.state.indexValueMap.map(([k, v]) => [k, { valueMac: Buffer.from(v, 'base64') }])
				)
			}
		: null

	const mutations: ChatMutation[] = parsed.mutations.map(m => ({
		syncAction: proto.SyncActionData.decode(Buffer.from(m.syncAction, 'base64')),
		index: JSON.parse(m.indexJson)
	}))

	if (parsed.resyncRequired) {
		appStateStats.resyncs++
	}

	return {
		status: parsed.status,
		resyncRequired: parsed.resyncRequired,
		snapshotMacValid: parsed.snapshotMacValid,
		state,
		mutations
	}
}

const appStateKeysHeader = (keys: AppStateKeyInput[]): [string, string][] =>
	keys.map(k => [Buffer.from(k.keyId).toString('base64'), Buffer.from(k.keyData).toString('base64')])

/**
 * Apply one SyncdPatch through Rust: MAC verification, record
 * decryption, LTHash update — the decodeSyncdPatch + decodePatches
 * single-patch semantics. Returns null when the module is disabled.
 * `patchWire` is the SyncdPatch protobuf encoding; externalMutations
 * must already be merged by the caller, exactly as decodePatches
 * expects after its download step.
 */
export const applyAppStatePatchHybrid = (
	name: WAPatchName,
	state: LTHashState,
	patchWire: Uint8Array,
	keys: AppStateKeyInput[],
	options: AppStateOptions = {}
): AppStateResultHybrid | null => {
	const native = appStateNative()
	if (!native?.appStatePatchInto || !native?.appStatePatchSize) {
		appStateStats.nullReturns++
		return null
	}

	const header = {
		name,
		validateMacs: options.validateMacs ?? true,
		collectMutations: options.collectMutations ?? true,
		state: {
			version: state.version,
			hash: Buffer.from(state.hash).toString('base64'),
			indexValueMap: Object.entries(state.indexValueMap).map(
				([k, v]) => [k, Buffer.from(v.valueMac as Uint8Array).toString('base64')] as [string, string]
			)
		},
		keys: appStateKeysHeader(keys)
	}
	const result = runAppStateOp(native.appStatePatchInto, native.appStatePatchSize, header, patchWire)
	appStateStats.rustPatches++
	return result
}

/**
 * Apply one SyncdSnapshot through Rust: the decodeSyncdSnapshot
 * semantics (fresh state from the snapshot's records, then snapshot
 * MAC verification). Returns null when the module is disabled.
 */
export const applyAppStateSnapshotHybrid = (
	name: WAPatchName,
	snapshotWire: Uint8Array,
	keys: AppStateKeyInput[],
	options: AppStateOptions = {}
): AppStateResultHybrid | null => {
	const native = appStateNative()
	if (!native?.appStateSnapshotInto || !native?.appStateSnapshotSize) {
		appStateStats.nullReturns++
		return null
	}

	const header = {
		name,
		validateMacs: options.validateMacs ?? true,
		collectMutations: options.collectMutations ?? true,
		keys: appStateKeysHeader(keys)
	}
	const result = runAppStateOp(native.appStateSnapshotInto, native.appStateSnapshotSize, header, snapshotWire)
	appStateStats.rustSnapshots++
	return result
}

export type AppStateEncodeInput = {
	/** The mutation to encode, in encodeSyncdPatch's own input shape. */
	patch: WAPatchCreate
	/** Raw app-state key id bytes (the base64-decoded myAppStateKeyId). */
	keyId: Uint8Array
	/**
	 * The app-state key's keyData, or null when the key is absent —
	 * encodeSyncdPatch throws a Boom flagged isMissingKey in that
	 * case; the bridge reports it as status 'missing-key' instead,
	 * the decode ops' treatment.
	 */
	keyData: Uint8Array | null
	/** The encoder's base LTHashState; not mutated. */
	state: LTHashState
	/**
	 * AES-CBC IV for the record encryption. encodeSyncdPatch draws a
	 * fresh random IV per call (aesEncrypt in Utils/crypto) — that
	 * draw is its only nondeterminism, and the bridge draws it here
	 * when no IV is supplied. Supplying one makes the output a pure
	 * function of the inputs (the parity harness does exactly that).
	 */
	iv?: Uint8Array
}

export type AppStateEncodeResultHybrid = {
	status: 'encoded' | 'missing-key'
	/** The produced patch, decoded from patchWire. null on missing-key. */
	patch: proto.ISyncdPatch | null
	/** The SyncdPatch protobuf encoding (no version stamped — the stanza layer stamps it, as in TS). */
	patchWire: Buffer | null
	/** The encoder's new state, REMOVE-re-add quirk included. null on missing-key. */
	state: LTHashState | null
	indexMac: Buffer | null
	valueMac: Buffer | null
}

const ASE1_MAGIC = Buffer.from('ASE1')

type AppStateEncodeHeaderOut = {
	status: 'encoded' | 'missing-key'
	state: { version: number; hash: string; indexValueMap: [string, string][] } | null
	indexMac: string | null
	valueMac: string | null
}

/**
 * Encode one outgoing app-state patch through Rust: the
 * encodeSyncdPatch semantics (key expansion, record encryption,
 * value/index MACs, LTHash update, snapshot + patch MACs). The
 * SyncActionData plaintext is built with protobufjs exactly as
 * chat-utils builds it and crosses once with the state, key and IV;
 * the SyncdPatch wire and the new state cross back once. Returns
 * null when the module is disabled. No call sites are rewired.
 */
export const encodeAppStatePatchHybrid = (input: AppStateEncodeInput): AppStateEncodeResultHybrid | null => {
	const native = appStateNative()
	if (!native?.appStateEncodePatchInto || !native?.appStateEncodePatchSize) {
		appStateStats.nullReturns++
		return null
	}

	const { patch, state } = input
	const iv = input.iv ? Buffer.from(input.iv) : randomBytes(16)
	if (iv.length !== 16) {
		throw new Error('app-state encode: iv must be 16 bytes')
	}

	const indexBuffer = Buffer.from(JSON.stringify(patch.index))
	const dataProto = proto.SyncActionData.fromObject({
		index: indexBuffer,
		value: patch.syncAction,
		padding: new Uint8Array(0),
		version: patch.apiVersion
	})
	const plain = proto.SyncActionData.encode(dataProto).finish()

	const header = {
		name: patch.type,
		operation: patch.operation,
		keyId: Buffer.from(input.keyId).toString('base64'),
		...(input.keyData ? { keyData: Buffer.from(input.keyData).toString('base64') } : {}),
		iv: iv.toString('base64'),
		state: {
			version: state.version,
			hash: Buffer.from(state.hash).toString('base64'),
			indexValueMap: Object.entries(state.indexValueMap).map(
				([k, v]) => [k, Buffer.from(v.valueMac as Uint8Array).toString('base64')] as [string, string]
			)
		}
	}
	const headerBytes = Buffer.from(JSON.stringify(header))
	const headerLen = Buffer.alloc(4)
	headerLen.writeUInt32BE(headerBytes.length)
	const frame = Buffer.concat([ASE1_MAGIC, headerLen, headerBytes, Buffer.from(plain)])
	const out = callInto(native.appStateEncodePatchInto, native.appStateEncodePatchSize, frame, frame.length + 1024)
	const outHeaderLen = out.readUInt32BE(0)
	const parsed = JSON.parse(out.subarray(4, 4 + outHeaderLen).toString()) as AppStateEncodeHeaderOut
	const patchWire = parsed.status === 'encoded' ? out.subarray(4 + outHeaderLen) : null
	appStateStats.rustEncodes++

	return {
		status: parsed.status,
		patch: patchWire ? proto.SyncdPatch.decode(patchWire) : null,
		patchWire,
		state: parsed.state
			? {
					version: parsed.state.version,
					hash: Buffer.from(parsed.state.hash, 'base64'),
					indexValueMap: Object.fromEntries(
						parsed.state.indexValueMap.map(([k, v]) => [k, { valueMac: Buffer.from(v, 'base64') }])
					)
				}
			: null,
		indexMac: parsed.indexMac ? Buffer.from(parsed.indexMac, 'base64') : null,
		valueMac: parsed.valueMac ? Buffer.from(parsed.valueMac, 'base64') : null
	}
}

// ---------------------------------------------------------------------------
// R-8: compression utilities — streaming zlib/gzip inflate + deflate
// in Rust (native/src/codecutil.rs, on the flate2 crate already in
// the tree from R-6; the zlib half shares its streaming core with
// the R-6 history processor, so the two paths cannot drift).
//
// Why this module exists (the Phase 9 audit, recorded in
// IMPLEMENTATION_LOG): production src/ contains NO synchronous zlib
// calls — the remaining Node zlib uses are the async callback
// `inflate` in WABinary/decode.ts (every compressed stanza on the
// connection path) and Utils/history.ts (async callback for the
// inline bootstrap payload + a createInflate stream for downloaded
// history), and the streaming decoders in Utils/link-preview.ts
// (gzip/deflate content-encodings on the HTTP feature path). Those
// async calls do not block the loop the way inflateSync does, but
// they still run a general-purpose JS-facing pipeline per call; the
// Rust replacement below is what the rollout/wiring phase switches
// those call sites to. Until then no call sites are rewired.
//
// - Formats: 'zlib' (RFC 1950 — WABinary + history) and 'gzip'
//   (RFC 1952 — link-preview). Raw DEFLATE is not offered: the audit
//   found no raw call site in src/, and an unused format surface is
//   attack surface without a consumer.
// - Inflate carries a hard cap on total inflated bytes per stream
//   (default 256 MiB, the R-6 zip-bomb guard value): crossing it
//   throws COMPRESSION_TOO_LARGE, never a partial result.
// - Verdicts (COMPRESSION_INFLATE / COMPRESSION_DEFLATE /
//   COMPRESSION_TOO_LARGE / COMPRESSION_STATE) are thrown, never
//   masked by a fallback — the fallback decision is made before a
//   stream starts, never mid-stream (R-3/R-4/R-5 precedent).
// - Streams are synchronous per chunk (one native call per update,
//   like R-5's media sessions): the chunk the caller feeds is the
//   unit of work, so a caller that feeds bounded chunks and yields
//   between them bounds its own event-loop segments. The one-shot
//   helpers below are async and yield between 64 KiB feed slices
//   for exactly that reason (the R-6 history discipline).
// - Gated by BAILEYS_HYBRID_COMPRESSION=1, default off: creators and
//   one-shot helpers return null when disabled, and the caller then
//   uses Node zlib.
// ---------------------------------------------------------------------------

export type CompressionFormat = 'zlib' | 'gzip'

export type CompressionOptions = {
	/**
	 * Inflate only: hard cap on total inflated bytes for the stream.
	 * 0/omitted = the Rust default (256 MiB, the R-6 guard value).
	 */
	maxOutputBytes?: number
	/** Deflate only: compression level 0..9 (or -1 for the zlib default, mapped to 6). Default 6. */
	level?: number
}

export type HybridCompressionStream = {
	readonly format: CompressionFormat
	/** Feed one chunk; returns the output produced by this chunk (possibly empty). */
	update: (chunk: Uint8Array) => Buffer
	/** Finish the stream; returns the final output. Throws the stream's verdict on failure. */
	finish: () => Buffer
	/** Destroy the stream without finishing. True when a live stream was destroyed. */
	destroy: () => boolean
}

export type CompressionRoutingStats = {
	rustCompresses: number
	rustDecompresses: number
	nullReturns: number
}

const compressionStats: CompressionRoutingStats = { rustCompresses: 0, rustDecompresses: 0, nullReturns: 0 }

export const getCompressionRoutingStats = (): CompressionRoutingStats => ({ ...compressionStats })

export const resetCompressionRoutingStats = (): void => {
	compressionStats.rustCompresses = 0
	compressionStats.rustDecompresses = 0
	compressionStats.nullReturns = 0
}

const compressionNative = (): NativeCoreBindings | null => {
	if (process.env.BAILEYS_HYBRID_COMPRESSION !== '1' || !isNativeAvailable()) {
		return null
	}

	return loadNative()
}

const checkCompressionFormat = (format: CompressionFormat): void => {
	if (format !== 'zlib' && format !== 'gzip') {
		throw new Error(`COMPRESSION_BAD_INPUT: unknown compression format '${format}' (expected 'zlib' or 'gzip')`)
	}
}

type CompressionSessionHandle = {
	coreId: bigint
	sessionId: bigint
	native: NativeCoreBindings
	callIntoSession: (fn: (out: Buffer) => number, estimate: number) => Buffer
	destroy: () => boolean
}

const createCompressionSession = (
	kind: 'inflate' | 'deflate',
	format: CompressionFormat,
	options: CompressionOptions
): CompressionSessionHandle | null => {
	const native = compressionNative()
	if (
		!native?.compressionInflateBegin ||
		!native?.compressionDeflateBegin ||
		!native?.compressionSessionDestroy ||
		!native?.noisePendingSize
	) {
		compressionStats.nullReturns++
		return null
	}

	checkCompressionFormat(format)
	const coreId = native.createCore()
	try {
		let sessionId: bigint
		if (kind === 'inflate') {
			const maxOutputBytes = options.maxOutputBytes ?? 0
			if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 0 || maxOutputBytes > 0xffffffff) {
				throw new Error('COMPRESSION_BAD_INPUT: maxOutputBytes must be a u32 (0 = the 256 MiB default)')
			}

			sessionId = native.compressionInflateBegin(coreId, format, maxOutputBytes)
		} else {
			const level = options.level === undefined || options.level === -1 ? 6 : options.level
			if (!Number.isInteger(level) || level < 0 || level > 9) {
				throw new Error('COMPRESSION_BAD_INPUT: level must be an integer in 0..=9 (or -1 for the default)')
			}

			sessionId = native.compressionDeflateBegin(coreId, format, level)
		}

		// Stateful ops cannot be re-run for sizing: a too-small buffer
		// stashes the result in the core and the retry of the same
		// call serves it verbatim (the R-2/R-5 pending discipline,
		// reported by the shared noisePendingSize export).
		const callIntoSession = (fn: (out: Buffer) => number, estimate: number): Buffer => {
			let out = Buffer.allocUnsafe(Math.max(estimate, 64))
			let written = fn(out)
			if (written === 0) {
				const size = native.noisePendingSize!(coreId)
				if (size) {
					out = Buffer.allocUnsafe(size)
					written = fn(out)
					if (written === 0) {
						throw new Error('compression session op retry still reports a too-small buffer')
					}
				}
				// No stash: a streaming update legitimately produced no
				// output yet (the codec is holding a partial block).
			}

			return Buffer.from(out.subarray(0, written))
		}

		let destroyed = false
		return {
			coreId,
			sessionId,
			native,
			callIntoSession,
			destroy: () => {
				if (destroyed) {
					return false
				}

				destroyed = true
				try {
					native.compressionSessionDestroy!(coreId, sessionId)
				} catch {
					// the session may already be consumed by finish()
				}

				return native.destroyCore(coreId)
			}
		}
	} catch (e) {
		native.destroyCore(coreId)
		throw e
	}
}

const createCompressionStream = (
	kind: 'inflate' | 'deflate',
	format: CompressionFormat,
	options: CompressionOptions
): HybridCompressionStream | null => {
	const handle = createCompressionSession(kind, format, options)
	if (!handle) {
		return null
	}

	const { native, coreId, sessionId } = handle
	const updateInto = kind === 'inflate' ? native.compressionInflateUpdateInto! : native.compressionDeflateUpdateInto!
	const finishInto = kind === 'inflate' ? native.compressionInflateFinishInto! : native.compressionDeflateFinishInto!
	let finished = false
	return {
		format,
		update: chunk => {
			if (finished) {
				throw new Error('COMPRESSION_STATE: compression stream already finished')
			}

			const data = asMediaBuffer(chunk)
			if (kind === 'inflate') {
				compressionStats.rustDecompresses++
			} else {
				compressionStats.rustCompresses++
			}

			return handle.callIntoSession(out => updateInto(coreId, sessionId, data, out), 64 * 1024)
		},
		finish: () => {
			if (finished) {
				throw new Error('COMPRESSION_STATE: compression stream already finished')
			}

			finished = true
			try {
				return handle.callIntoSession(out => finishInto(coreId, sessionId, out), 64 * 1024)
			} finally {
				handle.destroy()
			}
		},
		destroy: () => handle.destroy()
	}
}

/** Create a streaming compressor through Rust, or null when the module is disabled. */
export const createCompressorHybrid = (
	format: CompressionFormat = 'zlib',
	options: CompressionOptions = {}
): HybridCompressionStream | null => createCompressionStream('deflate', format, options)

/** Create a streaming decompressor through Rust, or null when the module is disabled. */
export const createDecompressorHybrid = (
	format: CompressionFormat = 'zlib',
	options: CompressionOptions = {}
): HybridCompressionStream | null => createCompressionStream('inflate', format, options)

const COMPRESSION_FEED_SLICE = 64 * 1024
// Deflate output per slice is bounded by the slice itself (compressed
// data never exceeds the input by more than stored-block overhead),
// so deflate can feed in larger slices and pay fewer crossings: at
// 64 KiB slices the crossing overhead measured ~20% of deflate wall
// time on a 16 MB payload. Inflate keeps 64 KiB compressed slices —
// one such slice can expand to megabytes, and the slice is the
// event-loop segment bound.
const COMPRESSION_DEFLATE_FEED_SLICE = 256 * 1024

const runOneShotCompression = async (
	kind: 'inflate' | 'deflate',
	data: Uint8Array,
	format: CompressionFormat,
	options: CompressionOptions
): Promise<Buffer | null> => {
	const stream = createCompressionStream(kind, format, options)
	if (!stream) {
		return null
	}

	const slice = kind === 'deflate' ? COMPRESSION_DEFLATE_FEED_SLICE : COMPRESSION_FEED_SLICE
	const input = asMediaBuffer(data)
	const parts: Buffer[] = []
	try {
		for (let off = 0; off < input.length; off += slice) {
			parts.push(stream.update(input.subarray(off, Math.min(off + slice, input.length))))
			// Yield between feed slices: a one-shot call over a large
			// buffer must not become the event-loop block this module
			// exists to remove (the R-6 history discipline).
			await yieldTurn()
		}

		parts.push(stream.finish())
	} catch (e) {
		stream.destroy()
		throw e
	}

	return Buffer.concat(parts)
}

/**
 * Compress a whole buffer through Rust (streaming internally, in
 * 64 KiB feed slices, yielding between them). Returns null when the
 * module is disabled — the caller then uses Node zlib.
 */
export const compressHybrid = async (
	data: Uint8Array,
	format: CompressionFormat = 'zlib',
	options: CompressionOptions = {}
): Promise<Buffer | null> => runOneShotCompression('deflate', data, format, options)

/**
 * Decompress a whole buffer through Rust (streaming internally, in
 * 64 KiB feed slices, yielding between them). The inflated-bytes cap
 * applies (options.maxOutputBytes; default 256 MiB). Returns null
 * when the module is disabled — the caller then uses Node zlib.
 */
export const decompressHybrid = async (
	data: Uint8Array,
	format: CompressionFormat = 'zlib',
	options: CompressionOptions = {}
): Promise<Buffer | null> => runOneShotCompression('inflate', data, format, options)

/**
 * Fase 10 wiring adapter: a Node `Transform` over a hybrid
 * decompression session, shaped exactly like the `zlib` decoder
 * streams call sites already pipe through (link-preview's
 * decodeBody). Returns null when the compression module is off or the
 * native addon is unavailable, so the caller keeps its Node zlib
 * decoder. Bridge verdicts surface as stream errors, which is where
 * zlib errors surface today; the session is destroyed on stream
 * teardown either way.
 */
export const createDecompressorStreamHybrid = (
	format: CompressionFormat,
	options: CompressionOptions = {}
): Transform | null => {
	const stream = createDecompressorHybrid(format, options)
	if (!stream) {
		return null
	}

	return new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			try {
				const out = stream.update(chunk)
				if (out.length > 0) {
					this.push(out)
				}

				callback()
			} catch (err) {
				callback(err as Error)
			}
		},
		flush(callback) {
			try {
				const out = stream.finish()
				if (out.length > 0) {
					this.push(out)
				}

				callback()
			} catch (err) {
				callback(err as Error)
			}
		},
		destroy(error, callback) {
			stream.destroy()
			callback(error)
		}
	})
}
