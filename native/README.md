# baileys-native

NAPI-RS native core for the hybrid Baileys design. Build with
`native/build.sh` (plain `cargo build --release`; the cdylib is copied
to `native/index.node`, where `src/Hybrid/bridge.ts` loads it).

## Modules

- Task 1: `ConnectionCore` lifecycle — opaque `u64`/`BigInt` handles in
  a registry, `ping` flat-buffer round-trip, every entry point wrapped
  in `catch_unwind` so a Rust panic returns a structured `PANIC:` error
  instead of killing the Node process.
- R-1 (`src/codec.rs`): WABinary codec, a faithful port of
  `src/WABinary/{encode,decode}.ts`. Token tables live in
  `src/tokens.rs`, **generated** from the TS constants (DICT_VERSION 3)
  by `node native/gen-tokens.mjs` after `npm run build` — never
  hand-edit them.
- R-2 (`src/noise.rs`): Noise_XX_25519_AESGCM_SHA256 handshake +
  3-byte length framing, a faithful port of
  `src/Utils/noise-handler.ts`. State lives inside the
  `ConnectionCore` (design rule B2). Gated in TS by
  `BAILEYS_HYBRID_NOISE=1` (`makeNoiseHandlerHybrid` /
  `verifyNoiseCertificateChainHybrid` in the bridge), default off,
  pure-TS fallback; no socket call sites rewired yet. Proven by
  `native/noise-interop.test.mjs` (certificate parity with 7.0.2's
  verifier incl. error strings, byte-identical handshake output vs
  the TS handler, transport interop both directions through a
  mirrored mock server, chunk splits at every byte position).

- R-3 (`src/proto.rs`): WAProto protobuf encode/decode at the wire
  level, guided by `src/protoschema.rs`, **generated** from
  `WAProto/WAProto.proto` by `node native/gen-proto.mjs` (closure of
  Message, WebMessageInfo, HandshakeMessage, ClientPayload + the
  Syncd app-state family; the same script emits the TS-side table
  `src/Hybrid/proto-schema.ts`). Gated in TS by
  `BAILEYS_HYBRID_PROTO=1` (`encodeProtoHybrid` / `decodeProtoHybrid`),
  default off, pure-TS fallback; no call sites rewired. Proven by
  `native/proto-parity.test.mjs` (byte-for-byte encode parity and
  cross-decode structural parity vs protobufjs, incl. unknown fields)
  and `native/proto-routing.test.mjs`.

- R-4 (`src/signal.rs`): Signal protocol (Double Ratchet 1:1 +
  Sender Keys for groups) and the LID mapping cache, built on
  **wacore-libsignal 0.7.0** (crates.io, MIT, pinned `=0.7.0`, with
  its `legacy-session-interop` feature) — the whatsapp-rust
  workspace's Signal implementation, adopted after a bidirectional
  wire-interop spike against Baileys' JS libsignal (see
  IMPLEMENTATION_LOG Phase 5). All operations cross the bridge as one
  generic call (`signalCallInto`: op name + JSON header + raw bytes,
  into-pattern envelope out). State lives in the `ConnectionCore`;
  persistence is a transactional mutation batch
  (`exportMutations`/`ackMutations`) the TS side writes through its
  SignalKeyStore — the TS store remains the source of truth (§12).
  Gated in TS by `BAILEYS_HYBRID_SIGNAL=1`
  (`createSignalHybridCore`), default off; no call sites rewired.
  Proven by `native/signal-interop.test.mjs` (19 checks: cross
  ratchet conversations both directions, out-of-order delivery,
  pre-key bootstrap, session import/export round trips, sender keys
  incl. a late joiner, identity change, mutation shape) and
  `native/signal-state.test.mjs` (sender-key record round trips,
  LID bound, flag-off contract).

- R-5 (`src/media.rs`): media crypto — HKDF-SHA256 key expansion
  (112 bytes, per-type `WhatsApp <X> Keys` info strings),
  AES-256-CBC + HMAC-SHA256 with the 10-byte trailing MAC, one-shot
  and chunked (streaming) encrypt/decrypt. Gated in TS by
  `BAILEYS_HYBRID_MEDIA=1` (`getMediaKeysHybrid` /
  `encryptMediaHybrid` / `decryptMediaHybrid` /
  `createMediaEncryptorHybrid` / `createMediaDecryptorHybrid`),
  default off, pure-TS fallback; no call sites rewired. Proven by
  `native/media-parity.test.mjs` (all 19 media types, block-edge
  sizes, chunked round trips with random boundaries, the full MAC
  failure taxonomy).

- R-6 (`src/history.rs`): history-sync processing — streaming zlib
  inflate (flate2/miniz_oxide) + streaming HistorySync wire parse +
  the extraction `processHistoryMessage` performs, emitted to TS in
  bounded batches. Gated in TS by `BAILEYS_HYBRID_HISTORY=1`
  (`processHistorySyncHybrid`, async), default off, TS fallback; no
  call sites rewired. Proven by `native/history-parity.test.mjs`
  (26 checks: equivalence against the TS pipeline on fixtures built
  through WAProto + zlib, batch caps, the full error taxonomy) and
  benched by `bench/history-bench.mjs`.

- R-7 (`src/appstate.rs`): app-state sync engine — key expansion,
  LTHash arithmetic, value/index/patch/snapshot MAC verification,
  AES-256-CBC record decryption, and Syncd patch/snapshot
  application reproducing `src/Utils/chat-utils.ts`
  (decodeSyncdMutations / decodeSyncdPatch / decodePatches /
  decodeSyncdSnapshot) semantics line for line. Stateless one-shot
  ops in an ASF1 frame: name + options + the caller's LTHashState +
  the app-state keys + the Syncd wire cross once, and the verified
  result (status, resync signal, new state, mutations) crosses back
  once. Gated in TS by `BAILEYS_HYBRID_APPSTATE=1`
  (`applyAppStatePatchHybrid` / `applyAppStateSnapshotHybrid`),
  default off, TS fallback; no call sites rewired. Proven by
  `native/appstate-parity.test.mjs` (91 checks: fixtures built
  through the TS pipeline itself — encodeSyncdPatch chains and real
  snapshots — plus the full tamper taxonomy) and benched by
  `bench/appstate-bench.mjs`.
- R-7 tidy-up (`src/appstate.rs`, same module): the outgoing side —
  `encodeSyncdPatch` — as a third one-shot op in an ASE1 frame: the
  SyncActionData wire (built by the bridge with protobufjs exactly
  as chat-utils builds it), the caller's LTHashState, the key and
  the AES-CBC IV cross once; the SyncdPatch wire and the new state
  cross back once. The IV is an input because TS's `aesEncrypt`
  draws it randomly per call — that draw is the encoder's only
  nondeterminism, and with it fixed the Rust wire is byte-identical
  to the TS encoder's, REMOVE-re-add quirk included. Gated by the
  same flag (`encodeAppStatePatchHybrid`), default off, TS
  fallback; no call sites rewired. Proven by
  `native/appstate-encode-parity.test.mjs` (77 checks: byte parity
  across all five collections and operation kinds, chained encodes,
  cross-decoding through both decoders, missing key) and benched by
  `bench/appstate-encode-bench.mjs` — where the stateless transit
  shows its price: one crossing per single-mutation encode carries
  the whole state, so chained-encode throughput wins at 10
  mutations (2.56x) and loses at 500/3000 (0.14x/0.22x) to TS's
  cheaper in-process map copies. Per-action latency stays
  sub-millisecond-to-milliseconds either way; the op ships for
  parity and for callers that value it, with the economics on the
  record.

## R-7 rulings worth knowing

- **Verification outcomes are data, never exceptions.** The result
  envelope carries a `status` (`applied`,
  `applied-snapshot-mac-mismatch`, `patch-mac-invalid`,
  `index-mac-invalid`, `snapshot-mac-invalid`, `missing-key`,
  `malformed`) and an explicit `resyncRequired` flag. A MAC/LTHash
  failure cannot be silently accepted, and — unlike TS, where the
  same outcomes are a thrown Boom here, a swallowed log line there
  and a warn-only comparison in a third place — every one of them is
  visible in one field. The per-status state/mutation payloads mirror
  exactly what the TS code is left holding (e.g. patch-MAC failure:
  version advanced, hash/map untouched, no mutations; index-MAC
  failure: mutations emitted before the bad record are returned,
  LTHash result discarded).
- **`missing-key` is not a resync.** TS throws an `isMissingKey`
  Boom and the chats layer parks the collection until the key
  arrives; the bridge returns `status: 'missing-key'` with
  `resyncRequired: false` and no state.
- **`wacore-appstate` was evaluated and NOT adopted** (Jev's library
  rule). It is the design's named crate for this module and the
  spike compiled, but it drags the waproto/buffa codegen tree
  (~5 min builds on this VM; its build also exhausted a 512 MiB
  /tmp) to provide two primitives — key expansion and LTHash —
  whose complete definitions fit in this file and were verified
  byte-for-byte against the project's own WASM exports
  (`expandAppStateKeys`, `LTHashAntiTampering`) before being
  implemented on the hkdf/sha2/hmac crates already in the tree.
  Parity is proven end-to-end against the TS pipeline, which runs
  those same WASM implementations.
- **The encoder-side REMOVE quirk is TS's, and it is preserved, not
  "fixed".** `encodeSyncdPatch` re-adds a REMOVE'd index to its own
  state map after the LTHash mix, so a patch chained on an
  encoder-produced state can carry a snapshotMac no decoder
  reproduces. Both decoders agree with each other on such patches
  and both flag `applied-snapshot-mac-mismatch`; the parity harness
  asserts exactly that (with an independent HMAC oracle for the
  post-apply check) instead of papering over the fixture.
- **Mutations are returned as the ordered emission list**, not
  pre-folded into TS's ChatMutationMap. Folding the list by index
  (last write wins) reproduces the map exactly; the list is the
  stronger surface (a streaming caller sees overwritten mutations
  too, as TS's onMutation callback does).

## R-6 rulings worth knowing

- **Nothing whole is ever materialised.** Not the inflated blob
  (64 KiB inflate chunks), not the HistorySync tree (the parser
  holds at most one top-level field), not the result (batches are
  capped at 500 records / 1 MiB by default, the record queue behind
  them at 16 MiB — a caller that feeds without draining gets
  `HISTORY_BACKPRESSURE`, design rule B7). The anti-pattern is issue
  #2954's 1.58 GB offline-drain peak.
- **The zip-bomb guard is a hard cap on total inflated bytes**
  (default 256 MiB, `maxInflatedBytes`): exceeding it fails with
  `HISTORY_TOO_LARGE`, never a partial result.
- **Extraction semantics live half in Rust, half in the bridge.**
  Rust derives what needs the whole conversation (LID/PN mapping
  branches, `lastMessageRecvTimestamp`, stub contacts, the
  `messages`-stripped conversation bytes); the bridge decodes each
  record's original wire bytes with protobufjs and applies the
  remaining object-level expressions verbatim. Output deep-equals
  `processHistoryMessage`'s, quirks included (verified in the
  parity harness, incl. the falsy-timestamp overwrite rule and the
  absent-syncType protobuf default).
- **The bridge function is async and yields** between feed slices
  (16 KiB compressed by default — measured: 256 KiB slices parse in
  one ~95 ms segment) and between batch pulls, so no single segment
  can pin the event loop the way `inflateSync` + a full-tree decode
  does. Bench (12.4 MB inflated, 80k messages): wall ≈ parity,
  peak RSS −15% (sync-attributable delta −23%), worst timer drift
  ~140 ms vs ~500 ms for the TS path on this VM — better, but NOT
  the design's <20 ms p99 gate; the residual is GC over the output
  objects themselves, which any equivalent implementation must
  materialise for the consumer.
- **Verdict taxonomy:** `HISTORY_INFLATE` (zlib corrupt/truncated),
  `HISTORY_PROTO` (wire malformed — including a HistorySyncMsg with
  no message, where TS throws a bare TypeError), `HISTORY_TOO_LARGE`,
  `HISTORY_BACKPRESSURE`. A failed session is poisoned: later calls
  re-report the same verdict. Bytes after the zlib stream's end are
  ignored (zlib trailer semantics; `inflateSync` behaves the same
  on the single-stream blobs WhatsApp sends).

## R-5 rulings worth knowing

- **MAC verification is not optional.** There is no flag, parameter
  or code path in the Rust media module that decrypts a full media
  file without verifying the trailing 10-byte MAC (GHSA-j837-5w38-8ccf).
  One-shot decrypt verifies before any plaintext is returned.
- **Streamed plaintext is untrusted until `finish()` succeeds.** The
  chunked decryptor, like the TS transform it mirrors, must release
  plaintext before the MAC (which sits at the very end of the file)
  can be checked. It holds back only the final ciphertext block +
  MAC; everything `update()` returns before `finish()` returns
  without error must be treated as attacker-controlled. Callers that
  cannot tolerate that must use the one-shot path (equivalent to
  `downloadMediaMessage(..., 'buffer')` in TS).
- **Verdicts are thrown, not fallen back from.** `MEDIA_MAC_MISMATCH`,
  `MEDIA_TRUNCATED`, `MEDIA_EMPTY` and `MEDIA_DECRYPT` surface as
  structured errors from the bridge; the TS fallback is chosen before
  an operation/session starts, never mid-stream. A decrypt session is
  consumed by `finish()` whether it succeeds or fails.
- **The build is CPU-native.** `build.sh` compiles with
  `target-cpu=native` so the aes/sha2 crates use AES-NI/SHA-NI
  instead of their software backends (design §10.5). Build the addon
  on the machine class that will run it; do not copy `index.node`
  across CPU generations.

## R-4 rulings worth knowing

- **Legacy session conversion is an operational projection, not
  byte-exact.** wacore's `into_legacy_session_v1_operational` rebuilds
  a JS-libsignal v1 record that continues the conversation; it does
  not reproduce the original record byte-for-byte (chain ordering /
  closed-session bookkeeping may differ). Sessions imported from TS
  keep working in both directions (proven), but do not diff records.
- **Sender-key records do NOT go through `into_components()`.** That
  API fast-forwards the sender chain to wacore's counter-lease
  ceiling (a persistence optimisation for wacore's own store),
  exporting an iteration far ahead of the next message; TS peers then
  reject real messages as "old counter". The bridge converts via
  `SenderKeyRecord::serialize()`/`deserialize()` plus a minimal
  protobuf wire walk of `SenderKeyRecordStructure`, which preserves
  the true next iteration.
- **Decrypt deletes the consumed one-time pre-key in the core** (the
  wacore decrypt API returns `consumed_prekey_id` and leaves deletion
  to the caller, mirroring Baileys) and reports it as a `null`
  mutation in the next batch.
- **Identity semantics are enforced at op level, exactly as TS:**
  a pkmsg whose remote identity differs from the stored one wipes
  the session for that address and reports `identityChanged: true`;
  a matching identity reports `false` (TOFU otherwise).
- **The LID cache is hard-bounded FIFO, no timers** (the issue #2090
  anti-pattern was unbounded TTL caches): default max 10,000
  entries, override `BAILEYS_HYBRID_SIGNAL_LID_MAX`.
- **No key material is logged anywhere** in the module (GHSA
  libsignal 6.0.1 baseline); errors carry op names and protocol
  error strings only.

## R-3 rulings worth knowing

- **waproto was assessed and rejected for this bridge** (spike against
  crates.io `waproto =0.8.0`, pinned): its own crate docs state the
  generator "disables unknown-field preservation globally", and the
  spike confirmed decode→re-encode drops unknown fields — a hard
  requirement here. It also generates its types at build time from
  whatsapp-rust's own descriptor (~90 s for a trivial consumer in
  debug), its schema is not Baileys' `WAProto.proto`, and it is
  pre-1.0 with the churn the design already flags for wacore. prost
  types generated from `WAProto.proto` were rejected on the same
  ground (prost has no unknown-field retention). The chosen codec is
  schema-guided wire-level encode/decode: the schema only
  distinguishes nested messages from strings/bytes and validates wire
  categories, so unknown fields round-trip byte-for-byte.
  (Empirical footnote: protobufjs's generated decode *also* drops
  unknown fields — the premise that it retains them did not survive
  testing. The Rust path is strictly better here, and objects carrying
  `$$unknown` are always routed to Rust for that reason.)
- **WPF1 flat format** (one crossing per message, B1): header
  `'WPF1' + str typeName`, then entries `u32be fieldNo + u8 class +
  payload` — class 0 varint (u64be, TS pre-applies zigzag/sign
  extension), 1 length-delimited string/bytes, 2 nested message
  (u32be len + recursive entry stream), 3/4 fixed32/64 (wire-order
  bytes), 5 packed (elemClass + count + values), 6 unknown (wireType
  + raw payload). TS unflatten mirrors protobufjs's constructor shape
  (repeated fields default to `[]`, maps to `{}`).
- **Caller-provided output buffers (the into-pattern, all modules):**
  napi 2's Vec→Uint8Array/Buffer return conversion measured ~3 µs/KB
  (~185 µs at 64 KB; a pure echo export ran at 5.4k ops/s), while
  writing into a caller-provided Buffer ran at 323k ops/s for the
  same 64 KB. Input Buffers are free (3M ops/s). R-3 shipped the
  pattern first (`protoEncodeInto` / `protoDecodeInto` + `*Size`);
  the into-buffer retrofit then applied it to the R-1 codec
  (`encodeNodeStanzaInto` / `decodeNodeStanzaInto` + `*Size`) and the
  R-2 noise ops, and the Vec-returning exports were removed. Contract
  for stateless ops: `*Into` returns bytes written, or 0 when the
  buffer is too small; the bridge then queries `*Size` and retries
  once with an exact buffer. The noise ops are stateful and cannot
  be re-run for sizing (counters/transcript advance), so they adapt
  the contract: a too-small call runs the op once and stashes the
  result inside the core; `noisePendingSize` reports its exact
  length and the retry of the same `*Into` export serves the stash
  verbatim. Calling a different byte-producing op while a stash is
  pending returns a structured `NOISE_PENDING_MISMATCH` error.
- **Routing: TS by default at every size.** The Phase 4 bench
  (`bench/proto-bench.mjs`) found no crossover in the realistic range
  (encode 0.04–0.27x, decode 0.004–0.22x of protobufjs from 13 B to
  256 KB): protobufjs's generated code is JIT-optimized object
  walking, and the bridge pays the same walk in generic schema loops
  plus transit. Default thresholds are therefore
  `Number.MAX_SAFE_INTEGER` (env-overridable; 0 forces Rust). The
  codec's value lands in later combined ops (R-4/R-6), where message
  bytes are processed inside Rust without a TS object walk.
- **Decode strictness divergence (deliberate):** the Rust decoder
  rejects truncated/malformed wire with `PROTO_DECODE: …`;
  protobufjs's generated readers silently clamp a truncated final
  field. `decodeProtoHybrid` does not mask a `PROTO_DECODE` verdict
  with the TS fallback (bridge failures — panics, unavailability —
  still fall back). Small inputs still take the TS path under the
  default thresholds and keep the lenient behaviour.
- **Two bench bugs were caught and fixed in-phase:** the first bench
  run let V8 dead-code-eliminate unused results (TS "decoded" 256 KB
  at 429 GB/s), fixed by consuming results into a sink; and
  `containsUnknowns` originally walked `Uint8Array` values with
  `Object.values` (every byte a property — ~2 ms per 64 KB
  thumbnail), fixed by only walking plain objects/arrays.

## R-2 rulings worth knowing

- **Certificate verification is full-chain, 7.0.2 semantics**:
  intermediate must name the root as issuer and be signature-valid
  under the root key; leaf must name the intermediate and be valid
  under its key; leaf key must equal the handshake's server static
  key. The root defaults to WhatsApp's pinned `WA_CERT_DETAILS`;
  `noiseCertificateRoot` (root public key + optional serial) is the
  supported override for mock/test servers. There is deliberately
  no expiry/validity-window check — 7.0.2 performs none.
- **The signature scheme is not textbook XEdDSA.** libsignal's
  `Curve.verify` (curve25519-js, a ref10 `crypto_sign` port) clamps
  the raw Curve25519 private key into an Ed25519 scalar and smuggles
  the Edwards point's sign bit in the top bit of the signature's
  last byte. Verification restores the sign from `signature[63]`,
  masks it out of S, and checks the plain Ed25519 equation. A
  sign-0-only XEdDSA verifier rejects ~half of valid signatures
  (measured); see `xeddsa_verify` in `src/noise.rs`.
- **Inbound buffering is capped** (`MAX_BUFFERED_BYTES` = one maximal
  3-byte-length frame + 64 KiB): the TS handler buffers without a
  cap. Overshoot returns `NOISE_FRAME_TOO_LARGE` and clears the
  buffer (the connection ends; the process never crashes). This is
  the one deliberate behavioural divergence from the TS handler, per
  the design's R-2 maximum-frame requirement.
- **No key material is logged** anywhere in the noise path, and
  error strings never contain key bytes (§11).
- **Into-buffer retrofit evidence (Phase 3 shortcoming #1 revisited):**
  with the Vec-return tax removed, transport encrypt 245 B rose from
  ~157k to ~510k ops/s and decrypt 245 B from ~227k to ~365k ops/s in
  the retrofit session's before/after runs of `bench/noise-bench.mjs`.
  At 16 KB, decrypt improved in absolute terms (~15.8k → ~23.6k ops/s)
  and feedBytes likewise (~13.4k → ~21.2k frames/s, matching Phase 3's
  best run), but the TS side of this shared VM also measured faster
  in the after session, so the 16 KB decrypt ratio sits at ~1.0x and
  feed at ~0.6x of the TS loop — the residual is the bridge wrapper +
  per-crossing cost and VM variance, not the cryptography (in-process
  Rust AES-GCM remains ~678 MB/s vs OpenSSL ~257 MB/s). No routing
  change follows from this: `feedBytes` already amortises crossings
  by decrypting whole chunks inside Rust.

## WBF1 flat format (one crossing per stanza, design rule B1)

```
magic: 4 bytes 'WBF1'
node := u8 contentKind (0 none, 1 string, 2 bytes, 3 children)
        str tag, u32be attrCount, (str key, str value)*
        content := str | (u32be len + raw bytes)
                 | (u32be childCount + node*)
str  := u32be byteLen + utf8 bytes
```

`encodeNodeStanzaInto` consumes WBF1 and writes stanza bytes (leading
0x00 prefix included, exactly like the TS encoder) into a
caller-provided buffer. `decodeNodeStanzaInto` consumes stanza bytes
and writes WBF1 for `unflattenNode` in the bridge. Compressed frames
(prefix bit 1) are rejected with a `COMPRESSED:` error so the TS side
falls back to its inflating decoder.

## Rulings worth knowing

- **No export returns a Vec anymore (into-buffer retrofit).** The
  original R-1 ruling — bindgen `Uint8Array`, never `Buffer::from(Vec)`,
  because the by-value `Buffer` return path leaked the Vec allocation
  per call (~24 MB RSS per 1k fanout-64 decodes) — was superseded when
  R-3 measured the Uint8Array conversion itself at ~3 µs/KB. Every
  byte-producing export (codec, noise, proto) now writes into a
  caller-provided buffer per the into-pattern above. One echo of the
  old behaviour remains visible in benches: the codec bench process's
  end-of-run RSS dropped from ~982 MB to ~361 MB between the
  Vec-return and into-pattern builds of the same bench (allocator/GC
  high-water under back-to-back loops, not a per-account figure).
- The codec is gated in TS by `BAILEYS_HYBRID_CODEC=1`
  (`encodeBinaryNodeHybrid` / `decodeBinaryNodeHybrid` in the bridge),
  default off, with pure-TS fallback on any native error. Existing
  `src/WABinary` call sites are not rewired yet.
- **Encode is size-gated (R-1 tidy-up).** Through the bridge, Rust
  encode only wins above a measured crossover: workloads under ~500
  flattened (WBF1) bytes lose to TS (ack 0.37x, text-1to1 0.80x,
  fanout-1 0.98x), everything at/above 653 flat bytes wins by at least
  1.35x (`bench/codec-bench-crossover.mjs`). The bridge therefore
  routes encode to Rust only when the estimated flattened length is
  >= 512 bytes (`BAILEYS_HYBRID_CODEC_MIN_BYTES` overrides, compared
  against the estimate). The estimate is a summation walk using string
  lengths — no flattening happens before the decision.
- **Decode is NOT routed through the bridge (ruling revisited after
  the into-buffer retrofit — it stands).** Native-only decode is on
  par with TS (8,220 vs 7,929 ops/s on fanout-64), but the WBF1 flat
  transit forces a second tree walk (`unflattenNode`) that made
  bridge decode slower than TS at every measured size (0.23–0.39x).
  The retrofit re-measured with the Vec-return tax removed
  (`bench/codec-decode-bench.mjs`, decode threshold forced to 0):
  bridge decode improved everywhere (payload-16384 0.03x → 0.14x,
  text-1to1 0.24x → 0.60x, fanout-64 0.38x → 0.46x) but still loses
  at every size — the unflatten walk, not the return path, dominates.
  `decodeBinaryNodeHybrid` therefore routes decode by a threshold
  (`BAILEYS_HYBRID_CODEC_DECODE_MIN_BYTES`) whose default is
  `Number.MAX_SAFE_INTEGER`, i.e. decode stays on the TS codec;
  `decodeNodeStanzaInto` remains in use by the parity harness and by
  the bench when the threshold is forced.
- Verify with `node native/codec-parity.test.mjs` (byte parity vs the
  TS codec, 243 fixtures), `node native/codec-routing.test.mjs`
  (threshold routing incl. decode, env overrides, native-error
  fallback), `node bench/codec-bench-rust.mjs` and
  `node bench/codec-decode-bench.mjs` (same methodology as
  `bench/BASELINE.md`).
- R-8 (`src/codecutil.rs`): compression utilities — streaming
  zlib/gzip inflate + deflate on flate2 (the crate R-6 already
  adopted; no library added). The zlib streaming core
  (`ZlibDecompressor`: 64 KiB scratch steps, total_in/total_out
  accounting, StreamEnd tracking) is shared with R-6 — history.rs
  drives the same type, so the history path and the generic path
  cannot drift in how a zlib stream is run. Gated in TS by
  `BAILEYS_HYBRID_COMPRESSION=1` (`createCompressorHybrid` /
  `createDecompressorHybrid` / `compressHybrid` /
  `decompressHybrid`), default off, Node-zlib fallback; no call
  sites rewired. Proven by `native/compression-parity.test.mjs`
  (55 checks: cross-implementation parity vs Node zlib in both
  directions and both formats, 0 B–16 MB, 1-byte dribble and
  random chunk boundaries, corrupt/truncated verdicts, the
  inflated-bytes cap) and benched by
  `bench/compression-bench.mjs`.

## R-8 rulings worth knowing

- **The audit found no synchronous zlib in production `src/`.**
  The design's verification line ("no `inflateSync`/`deflateSync`
  left on the connection path") is met by the codebase as-is: the
  remaining Node zlib uses are the async callback `inflate` in
  `src/WABinary/decode.ts` (every compressed stanza) and
  `src/Utils/history.ts` (inline bootstrap payload + a
  `createInflate` stream for downloaded history), and the
  streaming decoders in `src/Utils/link-preview.ts`. The only
  `*Sync` zlib calls in the repo are in
  `src/__tests__/Utils/link-preview.test.ts` (fixture generation)
  and in this project's own bench/parity harnesses (reference
  oracles). The full inventory + the exact call sites the
  rollout/wiring phase must switch are in IMPLEMENTATION_LOG
  Phase 9.
- **Raw DEFLATE is not offered.** The audit found no raw-format
  call site in `src/`; an unused format surface is attack surface
  without a consumer. `zlib` and `gzip` are the two formats with
  real call sites (WABinary/history, link-preview).
- **Inflate is hard-capped per stream** (default 256 MiB, the R-6
  guard value, shared constant): crossing it throws
  `COMPRESSION_TOO_LARGE` mid-stream, checked after every 64 KiB
  scratch chunk — a bomb is stopped at the cap, never allocated
  whole and never partially returned.
- **Deflate through miniz_oxide is slower than Node's C zlib**
  (measured 0.51–0.69× across 64 KB–16 MB); inflate beats Node
  *async* zlib at every measured size (1.10–1.32×) and runs
  0.40–0.96× of Node *sync*. No production call site compresses
  anything today (deflate is utility surface for future callers),
  so the gap is recorded, not chased: closing it means switching
  flate2's backend from miniz_oxide to a C zlib (zlib-ng), which
  would also change R-6's deliberately pure-Rust backend and its
  no-C-toolchain property — a cross-phase dependency decision,
  priced here for whoever wants to take it.
- **The event-loop point is the async one-shot shape, and it is
  measured, not asserted:** on a 16 MB inflate, a 5 ms timer's
  worst drift was a median 23 ms under Node `inflateSync` vs
  1 ms through the bridge one-shot (64 KiB feed slices, yields
  between them). The per-chunk stream calls are synchronous —
  the chunk the caller feeds is the segment bound, exactly as
  with R-5's media sessions.
