# Hybrid Rollout Guide (Fase 10)

How to turn the Rust hybrid modules on in production, what each flag
buys (and what it does not), and how to roll back.

## Installing (auto-install)

End users only run `npm install` — no Rust toolchain is needed. A
postinstall script (`native/install.mjs`) resolves the native addon
in three tiers:

1. `native/index.node` already present (a local build) — untouched.
2. A bundled prebuild for this platform/arch
   (`native/prebuilds/<platform>-<arch>/index.node`) — copied into
   place. **Verified prebuilds: `linux-x64` (glibc) only**, committed
   in the repo and proven end-to-end from a clean install with no
   cargo on PATH (see IMPLEMENTATION_LOG.md, auto-install phase).
3. No prebuild, but the Rust sources and `cargo` are available — a
   local build with `target-cpu=native`.

If none of these apply (any other platform/arch without cargo), the
install still succeeds: the addon is simply absent and every flag
silently resolves to the stock TS path. A GitHub Actions workflow
(`native-prebuilds.yml`) builds the remaining matrix (linux-arm64,
darwin-x64, darwin-arm64, win32-x64) at release time; those binaries
are **not yet CI-verified** — until they are committed under
`native/prebuilds/`, users on those platforms get tier 3 or the TS
fallback. The bridge also resolves
`native/prebuilds/<platform>-<arch>/index.node` directly at load
time, so a prebuild dropped in by hand works even without the
postinstall copy.

### Prebuild CPU requirements

The shipped linux-x64 prebuild is compiled for the plain **x86-64-v2
baseline and nothing more** — it runs on any x86-64 CPU implementing
that baseline (in practice, 2008-era and later). It requires
glibc ≥ 2.34 symbols.

AES-NI and SHA-NI are **opportunistic, never assumed**: no optional
ISA extension is enabled at compile time, so the RustCrypto crates
select their hardware backends through runtime CPU detection. On a
CPU (or hypervisor) exposing AES-NI/SHA-NI the hybrid crypto runs at
hardware speed — on the media bench the prebuild measures at parity
with a `target-cpu=native` build. On a CPU without them, the same
binary silently takes the crates' software backends: slower crypto,
**never a crash**.

> **Defect history (Phase 13):** the first shipped prebuild was built
> with static `+aes,+sha,+pclmulqdq` target features. That silently
> disabled the crates' runtime detection (it compiles to
> constant-true), so the binary executed SHA instructions
> unconditionally and killed the host process with SIGILL
> ("Illegal instruction", exit code 132) on a machine without SHA-NI.
> The codec module was unaffected (it uses no SHA/AES), which is why
> the crash surfaced on the media/noise/signal/app-state paths only.
>
> **If you hit this:** reinstall the package (or replace
> `native/prebuilds/linux-x64/index.node` with the current one) so
> the postinstall installs the rebuilt prebuild, then restart. No
> state migration is involved — the TS store was never touched by
> the crash. Local builds via `native/build.sh` were never affected:
> they use `target-cpu=native` on the machine that runs the result.

## Ground rules

- Every hybrid path is behind an environment flag
  `BAILEYS_HYBRID_<MODULE>=1`. **All flags default to OFF.**
  Invariant (updated by the 7.1.0 adaptation): with all flags off the library is **7.4.0** — the TypeScript implementation as shipped in this package, with every hybrid module inert. (proto field 115, media
  redirect/MAC corrections, deviceSentMessage unwrap, hardened auth
  adapters, the Stage 1–10 concurrency/race-fix series, media_conn
  host binding, app-state closed-connection guard, and the query()
  408/409 semantics below), with every hybrid module inert. The adopted fixes live
  in the TS layer and are **flag-independent** — they apply whether
  or not any hybrid flag is on; the flags only choose whether the
  Rust module paths run. Before the adaptation this line read
  "byte-for-byte stock 7.0.2"; that is no longer the baseline.
  (Verified: full jest suite passes with flags off and
  with flags on.)
- A flag only takes effect when the native addon (`native/index.node`)
  is present and loadable. If it is missing, every flag silently
  resolves to the TS path — the TypeScript implementation shipped in this package.
- Flags are read when a socket / repository / core is created. Toggling
  a flag is a config change plus a process restart (or a reconnect that
  recreates the socket); there is no hot-switching mid-connection, by
  design: for Signal especially, the fallback decision is made once at
  core creation and never revisited mid-conversation.
- **No state migration exists or is needed.** The TS `SignalKeyStore`
  remained the source of truth on every path: hybrid cores hold
  in-memory working state only, and every mutation leaves as a batch
  in the stock store shapes (legacy v1 session JSON, sender-key
  structures, identity buffers, pre-key deletions as `null`). A stock
  build reads everything a hybrid build wrote, and vice versa.
- **Auth adapters (7.1.0 adaptation):** Alongside the hardened
  `useMultiFileAuthState` (atomic tmp+rename writes, `.bak` recovery,
  `AuthFileCorruptError` on torn files), two additive adapters from
  upstream are available: `useSqliteAuthState({ dbPath })` (async,
  SQLite-backed, needs the optional `better-sqlite3` peer) and
  `migrateAuthState({ from, to })` to move an existing state between
  adapters with id-set verification and resume. Neither changes the
  default: multi-file remains the default behaviour, nothing is
  migrated automatically, and record formats are unchanged.
- **Consumer-visible behavior change (the adaptation's only one):**
  `query()` no longer resolves
  `undefined` on timeout. A timed-out query now **throws** a Boom
  with `output.statusCode === 408` (`DisconnectReason.timedOut`)
  and `output.data = { msgId, timeoutMs }`; reusing a message tag
  that is still in flight throws a Boom with statusCode **409**.
  Internal callers (`onWhatsApp`, `fetchStatus`, …) were not
  wrapped — exactly as upstream ships it — so a timeout inside
  them now propagates as that throw instead of an empty result.
  Consumers that treated an empty/`undefined` result as "not
  found" should catch the 408 instead.

## Rollback procedure

1. Unset the flag (or set it to anything other than `1`) for the
   module you want to disable.
2. Restart the process (or recreate the affected sockets).
3. Done. No data conversion, no store cleanup, no downgrade step:
   persisted state is in stock formats because the TS store was never
   bypassed.

Rollback can be per module and per account group (run separate
processes/shards with different flag sets) — the design's rollout unit
is "per module, per account group", with metrics watched between
steps.

## Per-flag reference

### `BAILEYS_HYBRID_CODEC=1` — WABinary stanza codec (R-1)

- **Switches:** `encodeBinaryNode` (default options only) routes
  through the Rust encoder when the estimated flat size is at least
  `BAILEYS_HYBRID_CODEC_MIN_BYTES` (default 512). Decode stays on TS:
  `BAILEYS_HYBRID_CODEC_DECODE_MIN_BYTES` defaults to unreachable,
  per the R-1 ruling (Rust decode measured no win once bridge
  crossing costs are counted).
- **Evidence for:** fan-out 64 encode 3.74× the TS encoder after the
  into-buffer retrofit; 16 KiB payloads 17.7×. Byte parity 243/243.
- **Evidence against:** payloads under ~512 flat bytes lose to TS
  (bridge crossing dominates) — that is exactly what the threshold
  excludes.
- **Recommendation:** safe to enable; gains concentrate in fan-out /
  group sends.

### `BAILEYS_HYBRID_COMPRESSION=1` — zlib/gzip streams (R-8)

- **Switches:** `decompressingIfRequired` (WABinary), the history
  download inflater, and link-preview `gzip`/`deflate` response
  decoding. Brotli (`br`) stays on Node — the Rust side deliberately
  offers no raw-DEFLATE/brotli path.
- **Evidence for:** inflate beats Node's async zlib at every measured
  size and reaches 0.40–0.96× of Node's *blocking* sync zlib without
  blocking: in the event-loop probe, a 16 MiB inflate cost 23 ms of
  drift on the sync path vs 1 ms through the bridge. Parity 55/55.
- **Evidence against:** deflate (compression) is 0.51–0.69× of Node —
  miniz_oxide vs C zlib. There is no production deflate caller in the
  codebase, so this is currently theoretical. One nuance: the Rust
  gzip decoder is single-member; Node's gunzip also accepts
  multi-member gzip bodies. Multi-member responses are rare, but if a
  link-preview target serves them, that decode errors on the hybrid
  path instead of succeeding.
- **Recommendation:** enable for inflate-heavy workloads (history
  downloads); the SSRF guards in link-preview are untouched (§11).

### `BAILEYS_HYBRID_NOISE=1` — Noise handshake + framing (R-2)

- **Switches:** the socket's noise handler, selected at socket
  creation. Certificate verification is the 7.0.2 behaviour reproduced
  exactly: full chain against the WhatsApp root (`WA_CERT_DETAILS`),
  `noiseCertificateRoot` override honoured, identical Boom error
  strings (§11).
- **Evidence for:** handshake ~50–70× faster than the TS handler;
  TS↔Rust interop byte-identical (handshake, transport both
  directions, frames split at every byte position, foreign root
  rejected with the same message).
- **Evidence against / divergence:** the Rust side caps the inbound
  buffer at one maximum frame + 64 KiB and fails with
  `NOISE_FRAME_TOO_LARGE`; TS has no such cap. This is a deliberate
  hardening divergence from the design requirements, not a bug.
- **Recommendation:** enable; watch for `NOISE_FRAME_TOO_LARGE` in
  logs during the first days (would indicate a peer sending frames
  beyond the WhatsApp maximum).

### `BAILEYS_HYBRID_HISTORY=1` — history sync processing (R-6)

- **Switches:** `downloadAndProcessHistorySyncNotification` feeds the
  (inline or downloaded) blob to the Rust streaming processor and
  returns its bounded batches into the same `messaging-history.set`
  flow. `HISTORY_*` verdicts reject the promise exactly where the TS
  path throws on a corrupt blob; the socket does not crash.
- **Evidence for:** at the 80k-message fixture, peak RSS during sync
  dropped ~23% (sync-attributable delta) and worst event-loop drift
  fell ~3.4× (≈490–510 ms → ≈140–150 ms). Parity 26/26, including
  zip-bomb caps and backpressure verdicts.
- **Evidence against:** total wall time is parity, not faster, at
  that fixture size; the predicted −60–80% sync memory did **not**
  materialise because the output objects the consumer requires
  dominate. **The <20 ms p99 event-loop gate is not met** (see the
  load-test note below) — do not enable this expecting that number.
- **Recommendation:** enable for sync-heavy accounts; the win is
  memory headroom and drift reduction, not latency.

### `BAILEYS_HYBRID_MEDIA=1` — media crypto (R-5)

- **Switches:** `getMediaKeys`, the `encryptedStream` encryptor, and
  full-download decryption (range downloads stay on TS). The MAC is
  verified in Rust as a distinct, non-skippable step; plaintext
  emitted by a streaming decrypt is **untrusted until `finish()`
  succeeds**, exactly mirroring the TS MAC check point (§11).
- **Evidence for:** byte-identical ciphertext for all 19 media types;
  flat streaming memory (256 MB stream at flat RSS proven); the win
  is event-loop relief, not throughput.
- **Evidence against:** raw throughput is parity with Node/OpenSSL
  (≈0.72–0.99×), not ahead. One documented micro-divergence: a
  MAC-only file with a *valid* MAC raises the library's intended
  `Media file is empty` Boom on the hybrid path, where TS leaks a raw
  OpenSSL error string.
- **Recommendation:** enable when the event loop is the bottleneck;
  do not expect CPU savings.

### `BAILEYS_HYBRID_APPSTATE=1` — app-state sync (R-7)

- **Switches:** `decodePatches`, `decodeSyncdSnapshot` and
  `encodeSyncdPatch` in chat-utils route through the Rust engine.
  Structured statuses map onto the existing TS control flow exactly:
  patch-MAC failure skips the patch, index-MAC failure keeps partial
  mutations, snapshot-MAC failure returns partial state with the same
  warning, missing keys throw the same `isMissingKey` Booms, and
  `resyncRequired` drives the same collection parking / resync
  signalling.
- **Evidence for:** parity 91/91 on decode paths, 77/77 on encode,
  including every MAC-failure branch.
- **Evidence against:** chained *encode* throughput is worse than TS
  at 500+ patches (0.14–0.22×): the engine is stateless, so the whole
  LTHash state crosses the bridge per patch. Decode paths do not pay
  this.
- **Recommendation:** enable for accounts with heavy app-state
  *syncing* (decode); if your workload is dominated by large chained
  patch encodes, measure before enabling.

### `BAILEYS_HYBRID_SIGNAL=1` — Signal sessions + sender keys (R-4)

- **Switches:** at repository creation (socket init) a Rust core is
  created; `decryptMessage`, `encryptMessage`, `injectE2ESession`,
  group encrypt/decrypt, SKDM create/process delegate to it. Every op
  runs inside the same store transaction as the TS op, re-imports the
  current store state, and commits its mutation batch through the
  `SignalKeyStore` **before resolving** (persist-before-resolve, B3).
  A `pkmsg` imports the exact pre-key it references from the store on
  demand, so replenished pre-keys work. Identity changes are handled
  inside the core (session wipe + `identityChanged`); the TS log line
  is reproduced.
- **Not wired, deliberately:** `validateSession`, `getSessionInfo`,
  `hasSenderKey` (read-only store checks — the store is current by
  the commit discipline), `lidMapping` (the TS `LIDMappingStore` owns
  `lid-mapping` persistence and the USync fallback), and the bodies
  of `deleteSession`/`migrateSession` (TS bulk store surgery; the
  hybrid core is reset afterwards so no stale copy can resurrect
  state).
- **Evidence for:** TS↔Rust interop harness 19/19 (1:1 both
  directions, groups, identity rotation, pre-key consumption);
  Fase 10 wiring tests run full conversations between a TS peer and a
  hybrid peer over a real multi-file store, including a fresh
  repository continuing a conversation from committed batches alone.
- **Evidence against / caveats:** benchmark ratios for this module
  measure per-op file persistence vs batching, not raw crypto speed —
  do not quote them as crypto benchmarks. **Counter lease:** wacore's
  chains derive message keys in leases of 64, and the legacy
  projection exports the chain key at the lease boundary (a freshly
  used sender chain exports counter 63, not 0). That representation
  is faithful for a peer or a fresh importer, but it means a record
  must not be re-imported after every operation: each re-import
  discards the unconsumed lease and the next message lands ~64
  counters later, piling up skipped keys until the record exceeds
  the 2,000 skipped-key import cap (this broke in-order
  conversations at ~33 messages during Fase 10 testing, and is
  fixed: the wiring re-imports a record only when its store
  fingerprint changed, i.e. when an outside writer touched it).
  A process restart has the same one-lease cost as any re-import —
  the first message afterwards skips ahead, which stock libsignal
  peers absorb as ordinary skipped keys. One documented divergence:
  if a `pkmsg` decrypt *fails* after an identity change, the hybrid
  path commits nothing, where TS has already saved the new identity
  and cleared the session; the next operation re-imports from the
  store, so the core self-heals, but the store converges one
  operation later than on the TS path. Session export is wacore's
  operational projection of the legacy v1 record, not a byte-exact
  copy — conversations continue in both implementations, but do not
  diff stored records byte-for-byte across paths.
- **Recommendation:** this is the riskiest flag. Enable per account
  group, watch decrypt-failure rates, and keep the rollback (flag
  off) rehearsed.

### `BAILEYS_HYBRID_PROTO` — WAProto protobuf codec (R-3)

- **Stays OFF.** Thresholds (`BAILEYS_HYBRID_PROTO_MIN_BYTES`,
  `BAILEYS_HYBRID_PROTO_DECODE_MIN_BYTES`) default to unreachable, so
  protobuf traffic stays on protobufjs even if the flag is set. The
  Rust codec measured 0.004–0.27× of protobufjs across the bridge at
  every size; it ships as parity-proven infrastructure (620/620) for
  future combined operations, not as a rollout candidate. The wiring
  in Fase 10 deliberately did not connect any production path to it.

## Load-test summary (Fase 9 harness, synthetic)

Measured with `bench/load-harness.mjs` (no live accounts). Note on
what the harness exercises after Fase 10: the hybrid arm's per-account
Signal cores are still created bridge-direct (that is the harness's
own account factory), but every lib/ path it calls — stanza codec,
repository parties on the TS side, history, media — now routes
through the production wiring, and the TS arm runs with all flags
explicitly off. A Fase 10 flags-on smoke of the accounts+lag
scenarios completes on both arms with the wired code paths active
(hybrid lag p99 39 ms in that run, inside the Fase 9 range below):

- 50 accounts under load: settled RSS per account **−82…−85%** vs TS
  (the ≥30% gate is met on synthetic evidence); at 1 account only
  −16%.
- **Idle cost:** at 50 idle accounts the hybrid build uses
  **+13…+18% more** RSS per account (one native core per account is
  not free). The idle gate was **not** met — size shards accordingly.
- Event-loop lag under burst: TS p99 211–291 ms; hybrid p99
  **28–45 ms**. Better, but the design's **<20 ms p99 gate is NOT
  met**; the residual is GC over consumer-required output objects
  plus cold-JIT decode on the TS side of the boundary. Rollout
  material must not claim <20 ms.
- 10,000-receive slope test: heap growth flat on both paths
  (+0.11 MB hybrid / +0.12 MB TS). The harness does not exercise the
  socket-layer caches behind issue #2090, so it neither exonerates
  nor condemns them.

## Operational notes

- Build the addon with `native/build.sh`; it compiles with
  `target-cpu=native` (the §10.5 hardware-crypto gate — a generic
  build silently falls back to software AES/SHA and loses the media
  and noise numbers above).
- Never replace `native/index.node` while test or production
  processes have it mapped, and let `native/build.sh` finish before
  starting tests: during Fase 10 an overlapping rebuild/copy
  corrupted mapped pages and produced SIGILL crashes that vanished
  once builds and test runs were strictly sequential.
- Routing statistics for every module are exposed from
  `src/Hybrid/bridge.ts` (`get*RoutingStats`) — use them to confirm a
  flag is actually taking the Rust path after enabling it.

## Troubleshooting: 401 / loggedOut around pairing

A 401 (`DisconnectReason.loggedOut`, delivered as a `<failure>`
node or stream:error) is a **post-handshake** server verdict: the
server only sends it after decrypting your ClientFinish and
evaluating the login/registration payload. A Noise-layer failure
(bad keys, bad framing, certificate rejection) aborts earlier,
inside connection setup, with a handshake/decrypt/certificate
error — it cannot surface as a clean 401. Work through these steps
in order; each one discriminates between the remaining causes.

**Step 0 — confirm what actually ran, and what actually failed.**
- Log `process.platform`/`process.arch`, whether the native addon
  loaded (`isNativeAvailable()` from the bridge), and the noise
  handler's `isNative`. Only a linux-x64 prebuild ships today; on
  any other platform without a local cargo build, every flag
  silently resolves to the TS path and the run was stock-equivalent
  by construction.
- Capture the full `connection.update` payload: the Boom
  `statusCode`, its `data` node (for stream:error, the reason child
  — e.g. `device_removed`), and for a `<failure>` node its
  `attrs.reason`. Confirm the 401 came from the server, not from
  your own framework mapping another disconnect onto loggedOut.

**Step 1 — place the failure in the pairing timeline.**
- *401 before any QR is shown:* the client found existing creds
  (`creds.me` set) and attempted a login the server no longer
  accepts. Prime suspect is the auth folder (stale, logged-out, or
  written by an incompatible implementation), not the transport.
- *401 after scanning, before pair-success:* the server rejected
  the pairing itself (account/ref side). Stock-side cause.
- *401 after pair-success + the 515 restart, on the new
  connection:* check persistence — after pair-success your app must
  receive `creds.update` with `me` set and actually write it
  (verify `creds.json` on disk changed and contains the new `me`).
  A restart that reads stale creds produces exactly this 401.
- Also rule out two processes sharing one auth folder.

**Step 2 — flag bisection (one variable per run, same auth
folder, same bot code).**
1. `BAILEYS_HYBRID_NOISE=0` — the only hybrid module inside the
   handshake. If 401 persists, the Rust transport is exonerated.
2. `BAILEYS_HYBRID_SIGNAL=0` — the only module adjacent to creds
   state (audit note: no wired signal operation can execute before
   login completes, so this is elimination, not expectation).
3. `BAILEYS_HYBRID_CODEC=0` — pairing stanzas are below the encode
   threshold and the pair-success reply is byte-identical even when
   forced through Rust (regression-pinned), but one run closes the
   class.
4. `BAILEYS_HYBRID_COMPRESSION=0` — covers the inbound-frame
   inflate of the pair-success frame.
   HISTORY / MEDIA / APPSTATE cannot execute before login; they
   are already exonerated for a pairing-time 401 by timing.

**Step 3 — the two decisive controls.**
- *All flags off, same auth folder, same bot code:* in the pairing window flags-off runs only the 7.4.0 TypeScript implementation, with every hybrid module inert. If 401 persists here, the cause is in the auth state, the account, or the app wiring — not in a hybrid module.
- *Fresh empty auth folder, all flags on:* if pairing completes,
  the old folder was the problem. If it fails at the same point
  with the same server verdict, keep the Step 0/1 captures and
  report them — that combination is the one the local audit could
  not reproduce or explain.
