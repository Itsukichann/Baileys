# Implementation Log — Hybrid TS+Rust (fork of Baileys v7.0.2)

Branch: `hybrid/ts-rust-v1` · Baseline commit: `161a8bf` (v7.0.2)
Design: `2026-12-05-baileys-ts-rust-hybrid.md` (FINAL — §11 binding 7.0.2
security requirements; §12 decisions: Node `ws` transport first, no Rust
event filter in v1, TS store is the source of truth).
Execution approved by Jev in plain words on 2026-12-05 after an
execution-risk check blocked the first attempt.

Superpowers skills applied: **executing-plans** (inline, task-by-task,
ledgered rulings), **test-driven-development** (smoke test written and
watched failing before the bridge existed), **systematic-debugging**
(root-cause before fixes), **verification-before-completion** (every
claim below is backed by a command run in this session).

---

## Phase 0 — Baseline (Task 0)

Skill: executing-plans (setup), verification-before-completion.

- `npm install`: exit 0, 798 packages. Note: repo `AGENTS.md` prefers
  Yarn 4 via Corepack; npm was used per the task brief. npm rewrote
  `yarn.lock` (14k-line diff) and created `package-lock.json` — both
  reverted/removed before committing, per repo rules.
- Pre-change jest baseline on the pristine tree (`npm test`):
  **505 tests — 503 passed, 2 failed; 36 suites — 35 passed, 1 failed.**
  Both failures pre-existing in `src/__tests__/Utils/link-preview.test.ts`
  (`getUrlInfo request handling` credential-to-thumbnail cases, a
  DNS/fetch-environment behaviour, unrelated to codec/hybrid work).
- `npm run build`: exit 0.
- Bench harness created: `bench/README.md` (workload definitions),
  `bench/codec-bench.mjs` (pure-TS WABinary codec, median of 3 runs),
  results in `bench/BASELINE.md`. Headline numbers (AMD EPYC 9D64,
  4 vCPUs, Node v24.22.1): fanout-64 encode **1,017 ops/s** (15,719 B),
  decode **7,929 ops/s**; ack encode 180,915 ops/s; text-1to1 encode
  89,096 ops/s; appstate-patch encode 33,670 ops/s. Bench process RSS
  86.5 MB → 164.0 MB (harness footprint, not per-account).
- Explicitly not measured (needs live WhatsApp accounts): per-account
  RSS, end-to-end latency, real history-sync time/RAM, event-loop lag
  under traffic. No numbers claimed for these.
- Committed: `5ac3d44 bench: Task 0 pure-TS codec baseline harness and numbers`.

## Phase 1 — Bridge + ConnectionCore skeleton (Task 1)

Skills: test-driven-development (RED first), systematic-debugging
(napi u64 compile failure), verification-before-completion.

- TDD RED: `native/smoke.test.mjs` written first; ran and failed with
  `Cannot find module './index.node'` — the expected failure.
- Rust toolchain: rustup installed into `~/.cargo`;
  **cargo 1.100.1, rustc 1.100.1**.
- `native/` NAPI-RS crate (napi 2.16, napi-derive 2.16):
  - Opaque handle registry: `createCore`/`destroyCore`/`coreCount`,
    cores keyed by `u64` id (JS `BigInt`), TS never sees a pointer (B6).
  - `ping(id, Buffer) -> Buffer` flat-buffer round-trip (B1).
  - Every entry point wrapped in `catch_unwind` (`guard`), panics return
    structured errors (`PANIC: <msg>`, `CORE_NOT_FOUND: …`) per B5.
  - Release profile: `lto = true`, `codegen-units = 1`,
    `panic = "unwind"` (panic="abort" forbidden — §10.5).
  - `testPanic` test-only export.
- Systematic debugging, one real failure: first cargo build failed
  (E0277, `u64: FromNapiValue` not satisfied for function arguments in
  napi 2). Root cause: napi 2 exposes 64-bit ids to JS as `BigInt`;
  argument positions must use `napi::bindgen_prelude::BigInt`. Fixed by
  switching argument types to `BigInt` (`get_u64()`), return stays `u64`.
- Ruling: built with plain `cargo build --release` + copy of the cdylib
  to `native/index.node` (`native/build.sh`) instead of adding
  `@napi-rs/cli` — avoids package.json/lockfile churn in a Yarn-4 repo.
  Cost if wrong: a future move to napi-cli prebuilds would rename the
  artifact path; the bridge loads `native/index.node` in one place.
- TS side: `src/Hybrid/bridge.ts` (task instruction naming wins over the
  plan's `src/Native/`) — lazy native load, `isNativeAvailable()`,
  `isHybridEnabled(module)` gated on env `BAILEYS_HYBRID_<MODULE>=1`
  (default off), `createHybridCore(module)` returning `null` for the
  pure-TS fallback when disabled/absent. **No existing socket code was
  rewired.**
- GREEN: `npm run build` exit 0; `node native/smoke.test.mjs` →
  **"smoke: all assertions passed"** — load, create→ping→destroy,
  unknown-core `CORE_NOT_FOUND`, triggered panic surfaced as `PANIC:`
  error with the process alive and the same core still usable
  afterwards. (Rust's default panic hook prints one line to stderr
  before `catch_unwind` intercepts; cosmetic, noted here.)
- Post-change jest: **505/505 tests passed, 36/36 suites** (exit 0).
  The 2 link-preview tests that failed in the pre-change baseline
  passed this run — they are environment-flaky and unrelated to this
  change (no existing source files were modified).

## Phase 2 — R-1 WABinary codec in Rust

Skills: test-driven-development (parity harness written first, watched
failing on the missing exports), systematic-debugging (napi Buffer
return-path leak hunt; E0499 borrow fixes), verification-before-completion
(parity + bench + full jest + smoke, all fresh below).

- **Flat format WBF1** (design R-1, rule B1): one buffer per node tree —
  `u8 contentKind, str tag, u32be attrCount + string pairs, content as
  string / bytes / childCount + recursive nodes`, `str = u32be len +
  utf8`. TS flattens in ONE pass into a growable buffer; Rust encodes
  from borrowed byte slices (zero String allocs on the encode path) and
  decodes into `Cow` strings (dictionary tokens borrow the 'static
  tables). Documented in `native/README.md`.
- **Port fidelity:** `native/src/codec.rs` ports encode.ts/decode.ts
  including quirks — token precedence over nibble/hex/JID, `parseInt`
  agent → domainType, `jidDecode` split rules, FB_JID/INTEROP_JID
  decode-only tags. Token tables are **generated** from the TS constants
  (`native/gen-tokens.mjs` → `native/src/tokens.rs`, DICT_VERSION 3);
  the Rust token map is built in the same order as TS (singles, then
  dictionaries overwriting).
- **TDD RED:** `native/codec-parity.test.mjs` first failed with
  `native must export encodeNodeStanza`. **GREEN: 243 fixtures pass** —
  the 5 Task 0 workloads, ~38 hand-built edge cases (empty/long/unicode
  strings incl. BINARY_20 and BINARY_32 sizes, nibble/hex odd+even,
  JID plain/device/LID/hosted/agent/empty-user/group/broadcast, byte
  contents 0 B–1.1 MB, deep nesting, 40 attrs), 200 seeded generated
  trees, and hand-crafted FB_JID/INTEROP_JID decode fixtures. Checks per
  fixture: Rust encode == TS encode byte-for-byte; TS decode of Rust
  bytes == TS decode of TS bytes; Rust decode (via WBF1 + unflatten)
  == TS decode.
- **Systematic debugging — the "leak":** the first bench run showed
  fanout-64 decode at 1,437 ops/s and bench RSS ballooning to 2.2 GB.
  Isolation (per-export loops, forced GC) showed RSS growing ~output
  size per call on the codec exports only. Root cause #1: napi 2's
  by-value `Buffer::from(Vec<u8>)` return path never reclaims the Vec.
  Switching returns to bindgen `Uint8Array` (proper finalizer) plus a
  settle test (GC + event-loop turns) proved the remainder is
  allocator high-water, not a leak: after settling, a second 30k-decode
  batch added **0 MB**. Ruling recorded in `native/README.md`.
- **Performance work:** three flatten implementations were measured
  (per-string Buffers → two-pass exact-size → single-pass growable);
  Rust-side: FNV-1a token map (std SipHash was slow on short keys),
  byte-based nibble/hex packing (was a `Vec<char>` per JID string),
  borrowed-slice encode parse, `Cow` decode strings, unflatten without
  subarray allocs and with view (not copy) byte contents — matching the
  TS decoder's slice semantics.
- **Benchmark** (`bench/codec-bench-rust.mjs`, same methodology as
  Task 0 — median of 3, bridge path incl. flatten/unflatten; TS
  baseline from `bench/BASELINE.md`):

  | Workload | Encode Rust vs TS | Decode Rust vs TS |
  |---|---:|---:|
  | ack | 73,179 vs 180,915 (0.40×) | 113,020 vs 426,411 (0.27×) |
  | text-1to1 | 65,524 vs 89,096 (0.74×) | 81,545 vs 350,628 (0.23×) |
  | fanout-8 | 19,028 vs 11,360 (1.68×) | 18,939 vs 54,928 (0.34×) |
  | fanout-64 | **3,190 vs 1,017 (3.14×)** | 3,118 vs 7,929 (0.39×) |
  | appstate-patch | 52,342 vs 33,670 (1.55×) | 63,461 vs 269,575 (0.24×) |

  Honest scorecard against the R-1 verification line: parity 100% ✓;
  fanout-64 encode ≥3× ✓ (3.14× this run; earlier runs 2.82–3.12×, so
  it sits at the gate, not comfortably above it); appstate-patch encode
  ≥3× ✗ (1.55× — at 1.1 KB the fixed napi/flatten overhead dominates;
  small stanzas are slower through the bridge in both directions, ack
  encode 0.40×). **Decode through the bridge is slower than TS at every
  size** (0.23–0.39×): the flat format forces a second tree walk
  (unflatten) that the single-pass TS decoder doesn't pay. Native-only
  decode (pre-flattened comparison excluded) is 8,220 ops/s on
  fanout-64 vs TS 7,929 — the loss is the flat transit, not the Rust.
  Implication, not hidden: enabling `BAILEYS_HYBRID_CODEC` today pays
  off only for large-stanza encode; a size threshold in the bridge
  would be the sensible follow-up before any call-site rewiring.
- **Bridge wiring:** `encodeBinaryNodeHybrid` / `decodeBinaryNodeHybrid`
  in `src/Hybrid/bridge.ts`, gated by `BAILEYS_HYBRID_CODEC=1`, TS
  fallback on any native error (incl. `COMPRESSED:` rejection).
  No existing `src/WABinary` or socket call sites were modified.
- **Verification (fresh):** parity 243/243 ✓; `node
  native/smoke.test.mjs` → all assertions passed ✓; full jest
  **505/505 tests, 36/36 suites** ✓ (the deliberate-panic stderr line
  during the run is the Task 1 smoke export, cosmetic as before).

## Phase 2 tidy-up — R-1 size threshold + decode ruling

Skills: executing-plans (tidy-up completed before R-2 starts, per Jev's
standing rule), test-driven-development (routing test written first,
watched failing on the missing stats/test-hook exports; one test bug
found and fixed during GREEN — the TS decoder is async and the test
initially compared against an un-awaited Promise), systematic-debugging
(the flatten-first threshold regression, root-caused by micro-benchmark
before fixing), verification-before-completion (all numbers below are
fresh runs in this session).

- **Crossover measurement** (`bench/codec-bench-crossover.mjs`, new;
  TS and bridge measured in the same process per workload, median of
  3, 800 ms runs; flat = flattened WBF1 bytes):

  | Workload | Encoded B | Flat B | Bridge/TS encode |
  |---|---:|---:|---:|
  | ack | 29 | 113 | 0.37x |
  | text-1to1 | 245 | 349 | 0.80x |
  | fanout-1 | 284 | 434 | 0.98x |
  | payload-512 | 551 | 653 | 1.41x |
  | fanout-2 | 529 | 753 | 1.35x |
  | fanout-4 | 1,019 | 1,391 | 1.54x |
  | fanout-8 | 1,999 | 2,667 | 1.89x |
  | fanout-16 | 3,959 | 5,219 | 2.24x |
  | fanout-32 | 7,879 | 10,323 | 2.65x |
  | fanout-64 | 15,719 | 20,531 | 3.47x |
  | payload-16384 | 16,423 | 16,525 | up to 12.9x (noisy) |

  The bands separate cleanly: every workload below 512 flat bytes
  loses or ties, every workload at/above 653 flat bytes wins by
  >= 1.35x. **Chosen threshold: 512 estimated flat bytes**, overridable
  via `BAILEYS_HYBRID_CODEC_MIN_BYTES`.
- **Decision cost matters (systematic debugging):** the first
  implementation flattened the node to learn its size, then encoded —
  small stanzas paid flatten (~11 us for an ack, micro-measured) + TS
  encode and got *slower* (ack ~101k vs 181k ops/s). The decision now
  uses `estimatedFlatLength`: a summation walk over string lengths
  (UTF-16 length == UTF-8 bytes for the ASCII that dominates tags,
  keys and JIDs; non-ASCII underestimates, which can only misroute a
  borderline node to TS — a perf miss, never a correctness issue,
  since both paths are parity-identical). The flag check on the hot
  path also reads `process.env.BAILEYS_HYBRID_CODEC` directly instead
  of building the flag name per call through `isHybridEnabled`.
- **Final thresholded ratios** (same crossover bench, final build):
  ack 0.83x, text-1to1 0.87x, fanout-1 0.93x, fanout-2 1.15x,
  fanout-4 1.48x, fanout-8 1.74x, fanout-16 2.06x, fanout-32 1.84x,
  fanout-64 3.11x, payload-512 1.14x, payload-1024 1.70x,
  payload-2048 2.40x, payload-4096 3.37x, payload-8192 5.13x,
  payload-16384 2.97x. Honest residue: the sub-threshold workloads no
  longer pay codec work, but they still pay the ~1 us per-call
  decision overhead (env read + native check + estimate walk + stats)
  against a 5–16 us TS encode, so the 29-byte ack sits at 0.83x and
  text-1to1 at 0.87x rather than exactly 1.00x; run-to-run variance on
  this shared-CPU box is roughly +/-10%. Every realistic message
  stanza from fanout-2 up now wins through the bridge.
- **Decode ruling:** `decodeBinaryNodeHybrid` no longer routes
  through the bridge at all — it always uses the TS codec (documented
  in the bridge and `native/README.md`). Rationale, unchanged from
  Phase 2 evidence: native-only decode is on par with TS (8,220 vs
  7,929 ops/s on fanout-64); the loss is the WBF1 flat transit's
  second tree walk, not the Rust. The native decoder stays exported
  for the parity harness.
- **Routing observability:** the bridge now exports
  `getCodecRoutingStats` / `resetCodecRoutingStats` (rustEncode,
  tsEncode, tsDecode, nativeFallbacks) and a test-only
  `__setEncodeNodeStanzaForTesting` hook, following the Task 1
  `__testNativePanic` precedent.
- **Verification (fresh):** `node native/codec-routing.test.mjs` →
  all assertions passed (small → TS, large → Rust, decode always TS,
  env override both directions, injected native error → byte-identical
  TS fallback, flag off → TS). Parity: **243/243** fixtures still
  pass. Smoke test: all assertions passed. Full jest: one run gave
  503/505 with exactly the 2 pre-existing link-preview failures from
  the Phase 0 baseline, and a repeat run gave **505/505, 36/36
  suites** — those 2 tests are environment-flaky (DNS/fetch), as
  already recorded in Phase 0/1; no existing source files were
  modified by this tidy-up. `bench/codec-bench-rust.mjs` with the
  threshold active: fanout-64 encode 3,112 ops/s in one run (3.06x
  baseline) and decode now measures the TS path (7,730 ops/s on
  fanout-64, ~baseline). Note: that bench process's RSS climbed to
  ~785–885 MB end-of-run in both tidy-up runs — a bench-process
  footprint under back-to-back decode loops (allocator/GC high-water,
  the same class ruled on in Phase 2), not a per-account figure; the
  Task 0 baseline process ended at 164 MB on its lighter loop mix.

## Phase 3 — R-2 Noise handshake + framing in Rust

Skills: executing-plans (phase completed incl. all in-phase follow-ups
before reporting, per Jev's standing rule), test-driven-development
(interop harness written first, watched failing on the missing
`noiseInit` export), systematic-debugging (the certificate-signature
investigation below; the mirrored-pair interop correction; the bench
loop-count bugs), verification-before-completion (all numbers and
test outcomes below are fresh runs in this session).

- **What 7.0.2 verifies (documented before porting, from
  `src/Utils/noise-handler.ts` `verifyNoiseCertificateChain`):** the
  CertChain protobuf (leaf = field 1, intermediate = field 2;
  NoiseCertificate { details = 1, signature = 2 }; Details { serial =
  1 u32, issuerSerial = 2 u32, key = 3 bytes, notBefore/notAfter
  present but **not checked** }) is verified as a chain: (1) the
  intermediate's issuerSerial must equal the root serial
  (`WA_CERT_DETAILS.SERIAL` = 0 by default, or
  `noiseCertificateRoot.serial ?? 0`); (2) the intermediate's
  signature must verify under the root public key
  (`WA_CERT_DETAILS.PUBLIC_KEY` hex `142375…ee6b`, or the configured
  root) over its raw Details bytes; (3) the leaf's issuerSerial must
  equal the intermediate's serial; (4) the leaf's signature must
  verify under the intermediate's key; (5) the leaf key must equal
  the decrypted server static key of this handshake. Missing
  serial/issuerSerial/key/details/signature each produce a specific
  Boom-400 message. There is **no** pinned-serial-only shortcut and
  no validity-window check — the Rust port reproduces all of it,
  error strings included, and the standalone verifier is exported
  (`noiseVerifyCertChain`) so the parity harness checks every TS
  error message case-for-case.
- **Implementation** (`native/src/noise.rs`, state inside the
  ConnectionCore per B2): full Noise_XX state machine mirroring the
  TS handler step for step — 32-byte padded protocol-name hash,
  shared handshake counter reset by `mixIntoKey`, HKDF-SHA256
  (salt = current salt, info = "") with enc = dec = second half,
  `finishInit` transport split (enc = first half, dec = second),
  intro header with the ED/routing-info variant, 3-byte framing with
  partial-chunk reassembly. Primitives from established crates only
  (aes-gcm, sha2, hmac/hkdf, x25519-dalek, curve25519-dalek); nothing
  hand-rolled except the XEdDSA-style verify glue and a minimal
  protobuf reader for the CertChain messages. No key material is
  logged or embedded in errors (§11). All entry points remain
  panic-caught; a garbage frame surfaces a structured error and the
  core stays destroyable (asserted in the harness).
- **Systematic debugging — the signature scheme is not XEdDSA.**
  First implementation used textbook XEdDSA verification
  (Montgomery→Edwards sign 0, SHA-512(R‖A‖M)) and rejected ~half of
  libsignal's valid signatures; trying both signs won 0 of the
  remainder. Reading the actual source (`libsignal/src/curve.js` →
  `curve25519-js` `curve25519_sign`/`curve25519_sign_open`, a ref10
  `crypto_sign` port) showed the real scheme: the signer clamps the
  raw Curve25519 private key into an Ed25519 scalar, signs with the
  resulting Edwards point, and **smuggles A's sign bit in the top
  bit of signature byte 63**. Verification restores the sign from
  the signature, masks it out of S (unmasked S is non-canonical,
  which is exactly why the textbook check failed), converts the
  Montgomery key with that sign, and checks the plain Ed25519
  equation. Implemented as such; a 40-key probe went from 18–26/40
  to full parity, and the harness's chain factory (fresh random keys
  every run) passes repeatedly.
- **Interop harness** (`native/noise-interop.test.mjs`, TDD RED
  first): certificate parity (valid chain under its own root; the
  same chain under WhatsApp's default root; foreign
  intermediate/leaf signers; wrong issuer serials; missing
  serial/issuerSerial/key/leaf; static-key mismatch; garbage bytes —
  each with the exact TS message); full handshake against a
  deterministic mock Noise responder built from the TS primitives —
  TS client and Rust client produce **byte-identical** keyEnc,
  payloadEnc and transport frames from the same ServerHello, with
  and without routing info; transport interop both directions
  through each client's mirrored server (two identical clients
  cannot decrypt each other — write/read halves are mirrored, an
  early version of the harness tried and corrected this); server
  frames fed to Rust split at **every** byte position; two frames in
  one chunk; frame + partial frame; garbage ciphertext → structured
  error, process alive; foreign-root handshake without
  `noiseCertificateRoot` rejected with the TS message; flag-off
  fallback completes the same handshake via the TS handler.
  Result: **all assertions passed, 3 consecutive runs** (fresh random
  keys each run).
- **Deliberate divergence (design R-2 requirement):** inbound
  buffering is capped at one maximal frame (0xFFFFFF) + 64 KiB;
  overshoot returns `NOISE_FRAME_TOO_LARGE` and clears the buffer.
  The TS handler has no cap; ours only triggers on input that could
  never complete a legitimate frame.
- **Benchmark** (`bench/noise-bench.mjs`, median of 3; this VM's CPU
  is heavily throttled/shared and round-to-round variance reaches
  3–7×, so figures are ranges across the session's four runs):
  handshake (client side) TS 23–28 ops/s vs Rust 1,274–1,757
  (**~50–70×** — the TS path pays pure-JS curve25519-js signature
  verification and protobuf decoding per handshake); transport
  encrypt 245 B: 91–106k vs 273–294k (~2.9×); decrypt 245 B:
  98–137k vs 202–252k (~1.9×); encrypt 16 KB: 5.8–11.2k vs
  14.7–24.4k (~2×); decrypt 16 KB (primitive): TS 16.9–51k vs Rust
  11.9–20.4k — Rust at or below TS in the bridge path; feed path
  (8×16 KB frames/chunk): TS decrypt-loop 27.4k frames/s vs Rust
  feedBytes 21.2k frames/s in the final run. Isolation measurements
  explain the large-frame decrypt picture: in-process Rust AES-GCM
  decrypt runs at **678 MB/s vs Node OpenSSL's 257 MB/s** (AES-NI is
  present on this CPU and used — the §10.5 hardware-crypto gate is
  satisfied), while the raw napi export without the bridge wrapper
  measures 13–20k ops/s at 16 KB — i.e. the residual is per-crossing
  transit/copy cost plus this VM's variance, the same structural
  lesson as R-1's flat transit, not the cryptography. Two bench
  bugs of mine were caught and fixed during the phase (workload
  functions not looping `iterations`; a missing import) — the
  absurd intermediate numbers (115M ops/s) were discarded, not
  reported.
- **In-phase follow-ups fixed (tidiness gate):** bridge input copies
  removed where callers already pass Buffers (`asBuffer` guard —
  16 KB encrypt rose from ~14.7k to ~24.4k ops/s in the following
  run); pre-existing R-1 dead code in `codec.rs` (unused
  `Content`/`FlatNode`/`write_flat_node`/`FlatReader::{string,node}`)
  removed — cargo now builds with **zero warnings** and parity still
  passes; `bridge.ts` lint brought to zero errors (import sort,
  padding, prettier, and a `max-depth` restructure extracting
  `tryNativeNoiseHandler`). Repo lint total is back to exactly the
  **10 pre-existing errors** in untouched files (Types/Call.ts,
  Utils/decode-wa-message.ts, Utils/signal.ts, WABinary/jid-utils.ts,
  __tests__/Socket/remote-input-hardening.test.ts).
- **Verification (fresh, final state):** interop harness all passed
  (×3 runs); full jest **505/505 tests, 36/36 suites**; Task 1 smoke
  test all passed; R-1 codec parity **243/243**; `npm run build`
  exit 0; cargo release build zero warnings.
- **Shortcomings named, not hidden:** (1) large-frame (16 KB)
  decrypt/feed through the bridge measures at parity or slightly
  below TS on this VM despite the faster in-process crypto — the
  napi per-crossing transit is the identified residual; the design's
  answer is the same as R-1's (amortise crossings — feedBytes already
  decrypts whole chunks inside Rust; per-frame primitive calls are
  not the socket path), and a caller-provided output buffer would be
  the next optimisation if a future phase needs it. (2) Bench
  variance on this shared VM is large; all figures above are
  medians-of-3 reported as ranges, and handshake/transport ratios
  should be re-measured on a quieter machine before being quoted
  elsewhere. Nothing else is outstanding from this phase: no socket
  call sites were rewired (by design), the flag remains default-off.

## Not done / next

- No push performed (main agent pushes via GitHub API after review).
- R-2 is complete: handshake + framing in Rust, 7.0.2 certificate
  semantics reproduced exactly, interop-proven against the TS
  handler. Next per design: R-3 WAProto protobuf in Rust.

## Phase 4 — R-3 WAProto protobuf in Rust

Skills: executing-plans (phase completed incl. all in-phase follow-ups
before reporting, per Jev's standing rule), test-driven-development
(parity harness written first, watched failing on the missing bridge
exports), systematic-debugging (the waproto spike; the napi return-path
transit isolation; the containsUnknowns byte-walk; the bench DCE bug),
verification-before-completion (all numbers and test outcomes below
are fresh runs in this session).

- **waproto assessment (spike, evidence-based): REJECTED for this
  bridge.** `waproto =0.8.0` from crates.io compiles and encodes a
  `Message{conversation}` byte-identically to protobufjs, but (1) its
  own crate docs state the generator "disables unknown-field
  preservation globally", and the spike confirmed it: a wire message
  carrying unknown fields 999/500 decoded and re-encoded **without**
  them — failing this phase's hard requirement; (2) it code-generates
  the whole WhatsApp schema at build time from whatsapp-rust's own
  descriptor (~90 s to compile a trivial consumer in debug), and that
  schema is not Baileys' `WAProto.proto`, so field drift would need a
  field-by-field audit anyway; (3) pre-1.0 churn, the risk the design
  already flags for wacore. prost types from `WAProto.proto` were
  rejected on the same ground (prost retains no unknown fields).
  **Chosen:** a schema-guided wire-level codec (`native/src/proto.rs`)
  — the schema only distinguishes nested messages from strings/bytes
  and validates wire categories; payloads are carried losslessly, so
  unknown fields round-trip byte-for-byte. Schema tables are
  **generated** from `WAProto/WAProto.proto` by
  `native/gen-proto.mjs` → `native/src/protoschema.rs` +
  `src/Hybrid/proto-schema.ts` (326 types / 130 enums: closure of
  Message, WebMessageInfo, HandshakeMessage, ClientPayload + the
  Syncd app-state family). Packed-field determination (explicit
  `[packed=true]`, else the proto3 default) was verified against
  pbjs for every repeated numeric/enum field in the closure
  (7 fields, 0 mismatches — WAProto's repeated fields are almost all
  messages/strings/bytes).
- **Premise correction, recorded:** the phase brief assumed
  protobufjs keeps unknown fields. It does not — its generated decode
  drops them exactly like waproto (verified empirically). The Rust
  path is therefore strictly better on this axis: unknown fields
  surface as `$$unknown` on the unflattened object, and any object
  carrying them is always routed to Rust on encode, regardless of
  thresholds, because the TS path would silently drop them.
- **WPF1 flat format** (documented in `native/README.md`): one buffer
  per message; TS pre-converts scalars to wire patterns (zigzag, sign
  extension, fixed LE, enum names → ids via the generated tables);
  Rust frames, validates and parses. TS unflatten mirrors
  protobufjs's constructor shape (repeated → `[]`, maps → `{}` as own
  properties), produces `Long` for 64-bit fields, and views (not
  copies) bytes fields — matching protobufjs decode semantics.
- **TDD + parity:** `native/proto-parity.test.mjs` — **620 checks**:
  hand-built fixtures (text, extended text + contextInfo, image/video/
  document/audio stubs, reaction, protocol message with
  history-sync-notification, ephemeral/view-once wrappers,
  messageContextInfo, location doubles, WebMessageInfo ×2,
  HandshakeMessage, ClientPayload, SyncdRecord, poll, packed
  scanLengths + DeviceListMetadata indexes), 100 seeded generated
  messages, and unknown-field fixtures (trailing → byte-identical
  round-trip; interleaved → preserved; nested → byte-identical).
  Per fixture: Rust encode == protobufjs encode byte-for-byte;
  cross-decodes structurally equal both ways; Rust decode→encode
  round-trips the original bytes.
- **Systematic debugging — the transit tax is the napi return path.**
  First bench showed the bridge at 0.02–0.06x of TS everywhere.
  Isolation (echo exports, since removed): input Buffers are free
  (2.96M ops/s at 64 KB), in-process Rust is fast (cargo timing test:
  encode 64 KB in 11.6 µs, decode in 56.5 µs), but **returning a Vec
  through napi (Uint8Array or Buffer) costs ~3 µs/KB — a pure echo
  ran at 5.4k ops/s at 64 KB (~185 µs)**, while writing into a
  caller-provided Buffer ran at 323k ops/s. This tax was silently
  part of the "transit cost" recorded in R-1/R-2 as well; those
  phases are closed, and the **into-pattern is the rule from R-3
  onward**: `protoEncodeInto`/`protoDecodeInto` write into a
  TS-provided buffer (0 = too small → `*Size` query → one retry).
  Two further in-phase bugs found by measurement and fixed:
  `containsUnknowns` walked `Uint8Array` values via `Object.values`
  (every byte a property — ~2 ms per 64 KB thumbnail; now only plain
  objects/arrays are walked), and the bench itself initially let V8
  dead-code-eliminate unused results (TS "decoded" 256 KB at
  429 GB/s; results are now consumed into a sink).
- **Benchmark** (`bench/proto-bench.mjs`, median of 3, bridge forced
  onto the Rust path, routing stats asserted non-zero so nothing is
  TS-in-disguise; final build):

  | Workload | Wire B | Encode Rust vs TS | Decode Rust vs TS |
  |---|---:|---:|---:|
  | text-small | 13 | 113k vs 2,808k (0.04x) | 132k vs 3,219k (0.04x) |
  | extended-medium | 138 | 20k vs 615k (0.03x) | 51k vs 839k (0.06x) |
  | image-2k | 2,190 | 31k vs 529k (0.06x) | 58k vs 1,004k (0.06x) |
  | image-64k | 65,693 | 6.1k vs 31k (0.20x) | 7.3k vs 921k (0.01x) |
  | contacts-50 | 3,996 | 2.0k vs 37k (0.05x) | 13.6k vs 63k (0.22x) |
  | thumb-256k (synthetic) | 262,233 | 2.3k vs 8.5k (0.27x) | 3.1k vs 1,404k (0.002x) |

  **There is no crossover in the realistic range, and the log says so
  plainly.** protobufjs's generated encode/decode is JIT-optimized
  object-walking code (bytes fields are zero-copy slices on decode,
  which is why its large-message decode numbers look absurd — they
  are real); the bridge pays the same object walk in generic
  schema-driven TS loops (flatten/unflatten) plus transit, while the
  Rust wire work itself is a minor cost (in-process encode of the
  64 KB workload: 86k ops/s, faster than TS encode). **Routing ruling
  (mirrors the R-1 decode ruling): default thresholds are
  `Number.MAX_SAFE_INTEGER` — with the flag on, traffic stays on
  protobufjs; the thresholds are env-overridable (0 forces Rust) and
  the parity-proven codec is positioned for the combined Rust-side
  ops of R-4/R-6, where proto bytes are processed inside Rust with
  no TS object walk at all.** Unknown-carrying objects are the one
  exception: always Rust (correctness, above).
- **§11 bindings:** no key material is logged (the codec logs
  nothing); decode failures are structured `PROTO_DECODE: …` errors,
  never crashes (nesting capped at 100, varint overflow rejected —
  asserted in `native/proto-routing.test.mjs`, including a 200-deep
  hand-wrapped message). **Deliberate divergence:** the Rust decoder
  is strict about truncated wire where protobufjs's generated
  readers silently clamp a truncated final field;
  `decodeProtoHybrid` surfaces `PROTO_DECODE` verdicts instead of
  masking them with the lenient TS fallback (bridge failures still
  fall back). Routing/fallback behaviour is fully asserted in
  `native/proto-routing.test.mjs` (flag off, default thresholds,
  overrides both directions, unknown override, injected native error
  → byte-identical TS fallback, malformed-input cases).
- **Verification (fresh, final state):** proto parity **620/620
  checks**; proto routing all passed; R-1 codec parity **243/243**;
  R-2 noise interop **all passed**; Task 1 smoke **all passed**;
  cargo release build **zero warnings**; `npm run build` exit 0;
  eslint on `src/Hybrid/bridge.ts` + `src/Hybrid/proto-schema.ts`
  (generated, eslint-disabled by header) **zero errors** — repo-wide
  raw eslint totals are not comparable in this npm-installed tree
  (the repo's Yarn-4 lint pipeline is the reference; tsc is green).
  Full jest: one run 503/505 with exactly the 2 known environment-
  flaky link-preview failures from the Phase 0 baseline, and a repeat
  run **505/505, 36/36 suites** — no existing source files modified.
- **Shortcomings named, not hidden:** (1) as measured above, the
  standalone proto bridge does not beat protobufjs at any realistic
  size — shipped anyway as parity-proven infrastructure with TS
  routing by default, because R-4/R-6 combined ops are where the
  design spends it; anyone enabling it standalone via thresholds
  today would be choosing slower code with better unknown-field
  retention. (2) The schema covers the generated closure only;
  types outside it (e.g. ADV* device-identity types) throw a
  structured `PROTO_ENCODE/DECODE: unknown type` and the hybrid
  entries fall back to TS — enforced in code, not just noted.
  (3) The napi Vec-return tax identified here still applies to the
  closed R-1/R-2 exports; retrofitting them is a separate decision
  for the parent, not smuggled into this phase. Nothing else is
  outstanding: no socket call sites were rewired (by design), the
  flag remains default-off.

## Not done / next

- No push performed (main agent pushes via GitHub API after review).
- R-3 is complete: wire-level WAProto codec in Rust with byte parity,
  unknown-field preservation protobufjs does not offer, and an
  honest no-crossover measurement with TS routing by default. Next
  per design: R-4 Signal protocol + LID.

## Retrofit — into-buffer returns for R-1 codec + R-2 noise

Skills: executing-plans (retrofit completed in full, incl. the two
ruling revisits, before R-4 is briefed — Jev's decision and standing
rule), test-driven-development (routing assertions for decode written
first and watched failing on the missing `rustDecode` stat; parity and
interop harnesses rewritten to the *Into exports and watched failing
on their absence before the native work began),
systematic-debugging (the napi `Result` type-alias compile failure,
below), verification-before-completion (every number and test outcome
below is a fresh run in this session; before/after benches use the
same scripts and methodology, run back-to-back in this session).

- **What changed.** Every byte-producing export of R-1/R-2 now follows
  the R-3 into-pattern and the Vec-returning exports were removed:
  codec — `encodeNodeStanzaInto` / `decodeNodeStanzaInto` +
  `encodeNodeStanzaSize` / `decodeNodeStanzaSize` (stateless, exact
  R-3 contract: 0 = too small → `*Size` → one retry); noise —
  `noiseProcessHandshakeInto`, `noiseEncryptInto`,
  `noiseDecryptInto`, `noiseEncodeFrameInto`, `noiseFeedBytesInto`.
  The bridge routes through the shared `callInto` helper (relocated
  above the R-1 section; proto uses it unchanged) and a noise-specific
  `callNoiseInto`. `ping` was audited and left alone: it returns the
  caller's own `Buffer`, allocates no Vec, and pays no return tax.
- **The stateful adaptation (the one real design problem).** R-3's
  size query re-runs a pure function; noise ops cannot be re-run —
  encrypt/decrypt/handshake advance counters and transcript state, so
  a sizing re-run would emit different bytes. Solution, std-only: a
  too-small *Into call runs the op ONCE and stashes the result in the
  core (`ConnectionCore.pending`); `noisePendingSize` reports the
  exact length and the retry of the same export serves the stash
  verbatim (retry arguments are ignored). A different byte-producing
  op called while a stash is pending gets a structured
  `NOISE_PENDING_MISMATCH` error — never a silent overwrite. The
  parity/interop harnesses assert the old exports are gone.
- **No new dependencies.** Jev's guidance for this task was to reach
  for a library only on a genuine obstacle, evaluated and logged. The
  stash design needed nothing beyond std; `Cargo.toml`/`Cargo.lock`
  are untouched.
- **Systematic debugging — one compile failure.** The first build of
  `noise_into` failed with 7 errors (E0277/E0308) pointing at the
  closure's error type. Root cause: in `lib.rs`, `Result` is napi's
  bindgen-prelude alias, so the closure signature
  `Result<Vec<u8>, String>` did not mean std's Result and inference
  unified the error type with `napi::Error` instead. Fixed by
  spelling `std::result::Result<Vec<u8>, String>` in the signature;
  no other code changed.
- **Encode before/after** (`bench/codec-bench-crossover.mjs`, bridge
  column, same-process TS comparison in each session run):

  | Workload | Ratio before | Ratio after |
  |---|---:|---:|
  | fanout-2 | 1.11x | 1.40x |
  | fanout-4 | 1.68x | 1.99x |
  | fanout-8 | 1.81x | 2.33x |
  | fanout-16 | 2.14x | 2.55x |
  | fanout-32 | 2.15x | 2.82x |
  | fanout-64 | 3.62x | 3.74x |
  | payload-2048 | 2.54x | 5.26x |
  | payload-8192 | 2.86x | 10.36x |
  | payload-16384 | 8.07x | 17.72x |

  Sub-threshold workloads (ack 0.89→0.82, text-1to1 0.91→0.91,
  fanout-1 0.98→0.95) are unchanged within variance — they take the
  TS path by the 512-byte threshold, so no change was expected. The
  headline bench (`bench/codec-bench-rust.mjs`) agrees: fanout-64
  encode 2,987 → 4,119 ops/s, appstate-patch 47,025 → 62,391 ops/s,
  and the bench process's end RSS fell from ~982 MB to ~361 MB
  between the two builds (allocator/GC high-water class, as ruled
  before — an observation, not a per-account figure).
- **Ruling revisit (a) — R-1 decode: the decode-stays-TS ruling
  STANDS, now on into-pattern evidence.** A decode threshold was
  implemented (`BAILEYS_HYBRID_CODEC_DECODE_MIN_BYTES`, default
  `Number.MAX_SAFE_INTEGER`, stanza-length comparison, `rustDecode`
  routing stat, routing tests for default/forced/raised) and bridge
  decode measured with the threshold forced to 0
  (`bench/codec-decode-bench.mjs`, new). Bridge decode improved at
  every size when the Vec-return tax was removed — payload-16384
  0.03x → 0.14x (10,412 → 47,810 ops/s), payload-4096 0.07x → 0.26x,
  text-1to1 0.24x → 0.60x, fanout-64 0.38x → 0.46x — **but it still
  loses to TS at every measured size**: with the return path fixed,
  the remaining cost is the WBF1 unflatten second tree walk, exactly
  the Phase 2 diagnosis. The default therefore stays at
  MAX_SAFE_INTEGER; the threshold mechanism ships so the ruling can
  be revisited by measurement if the flat format ever changes.
- **Ruling revisit (b) — R-2 decrypt/feed at 16 KB**
  (`bench/noise-bench.mjs`, before/after in this session): handshake
  unchanged (Rust 1,765 → 1,785 ops/s; the output is 48 bytes, the
  tax never mattered there). Encrypt 245 B: 157,316 → 509,626 ops/s
  (ratio vs TS 2.10x → ~7.8x). Decrypt 245 B: 226,919 → 364,936
  (2.48x → ~3.0x). Decrypt 16 KB: 15,755 → 23,607 ops/s absolute
  (+50%), but TS also measured faster in the after session (13,188 →
  22,888), so the median ratio compresses to ~1.03x — at parity, not
  the clear win the small sizes show. Feed 8×16 KB: 13,372 → 21,154
  frames/s (+58%, matching Phase 3's best run), ratio 0.50x → 0.59x
  of the TS decrypt loop, whose own median also rose (26,683 →
  35,629). No routing change follows (feedBytes already amortises
  crossings inside Rust); the honest summary is that the retrofit
  removed the identified return tax — absolute throughput rose on
  every noise workload — while the 16 KB decrypt/feed ratios on this
  shared VM remain bounded by the bridge wrapper and the 3–7x
  round-to-round variance Phase 3 recorded.
- **Verification (fresh, final state):** R-1 codec parity **243/243**;
  codec routing all passed (encode thresholds, decode
  default/forced/raised thresholds, env overrides, injected-error
  fallback, flag-off); R-2 noise interop **all passed ×3 runs**;
  R-3 proto parity **620/620** + proto routing all passed; Task 1
  smoke all passed; cargo release build **zero warnings**; `npm run
  build` exit 0; full jest **505/505 tests, 36/36 suites** (a clean
  run — not even the flaky link-preview pair failed). Lint: my first
  bridge edit introduced 2 prettier errors (repo total 12 vs the 10
  pre-existing); fixed with the repo formatter scoped to bridge.ts,
  repo total back to exactly **10 pre-existing errors** in untouched
  files, none in `src/Hybrid/`.
- **Shortcomings named, not hidden:** (1) bridge decode still loses
  everywhere — the ruling stands and is now evidence-backed on the
  fixed return path; closing the gap would need the flat format
  itself to change (e.g. a decode that materialises fewer TS
  objects), which is a design question for a later phase, not a
  retrofit item. (2) 16 KB noise decrypt/feed ratios remain ~1.0x /
  ~0.6x on this VM despite absolute gains; quoted ratios should be
  re-measured on a quieter machine before being cited elsewhere,
  same caveat as Phase 3. Nothing else is outstanding: no socket
  call sites were rewired, all flags remain default-off, and this
  closes Phase 4 shortcoming (3).

## Not done / next

- No push performed (main agent pushes via GitHub API after review).
- The retrofit is complete: R-1/R-2/R-3 all speak the into-pattern,
  the R-1 decode ruling stands on new evidence, and the R-2 16 KB
  shortcoming is re-measured. Next per design: R-4 Signal protocol +
  LID.

## Phase 5 — R-4 Signal protocol + LID in Rust

Skills: executing-plans (phase completed incl. all in-phase follow-ups
before reporting, per Jev's standing rule), test-driven-development
(interop harness written first, watched failing on the missing
`createSignalHybridCore` export), systematic-debugging (the
borrow-split fixes in the op dispatch; the sender-key counter-lease
export bug, root-caused to `into_components()` semantics in the
wacore source), verification-before-completion (all numbers and test
outcomes below are fresh runs in this session).

- **Adoption assessment (spike, evidence-based): wacore-libsignal
  ADOPTED.** Pinned `wacore-libsignal = "=0.7.0"` from crates.io
  (MIT; the whatsapp-rust workspace's Signal implementation — the
  design §10 path; the official signalapp libsignal remains rejected
  per design: AGPL-3.0 + incompatible records, and was not used as a
  dependency). Decisive evidence: (1) the crate ships a complete
  `legacy-session-interop` Cargo feature modelling the decoded legacy
  libsignal **SessionRecord v1** layout — exactly the format Baileys'
  JS libsignal persists in its session store — with
  `LegacySessionRecordV1::from_indexed_sessions`,
  `into_session_record(...)` and
  `SessionRecord::into_legacy_session_v1_operational`;
  (2) a bidirectional wire spike (scratch crate, since removed)
  proved live interop with the repo's JS libsignal before any bridge
  code was written: Rust pkmsg → JS decrypt, JS pkmsg (type 3) →
  Rust decrypt, Rust reply (msg) → JS decrypt, all with identical
  plaintexts. Supporting crates added, all MIT/MIT-Apache and pinned
  via Cargo.lock: futures 0.3, async-trait 0.1, rand 0.10 (required —
  wacore's rng traits target rand 0.10; 0.9 lacks `make_rng`),
  serde/serde_json 1, base64 0.22, bytes 1. No other library was
  needed; the sender-key wire conversion uses a small std-only
  protobuf walk (below).
- **Bridge surface (deliverable 1):** one generic into-pattern export
  `signalCallInto(id, op, headerJson, data, out)` — the R-3 ruling
  applied from the start, no Vec-returning exports. Envelope out:
  `u32be headerLen + header JSON + raw bytes`; a too-small buffer
  stashes the result in the core (`PENDING_SIGNAL`) and the retry is
  served verbatim via the existing `noisePendingSize` mechanism, a
  different op against a pending stash → `SIGNAL_PENDING_MISMATCH`.
  Ops: bootstrap, import, bundle (process pre-key bundle), encrypt,
  decrypt, skdm_create, group_encrypt, skdm_process, group_decrypt,
  export, ack, lid_learn, lid_resolve, lid_resolve_rev. TS side:
  `createSignalHybridCore()` in `src/Hybrid/bridge.ts`, gated by
  `BAILEYS_HYBRID_SIGNAL=1`, returns `null` when the flag is off or
  the native export is missing (pure-TS repository stays the path).
  Fallback ruling (mirrors R-2): the choice is made at core creation,
  never mid-conversation; op failures on a live core surface as
  structured errors rather than silently switching implementations
  with divergent state. No existing call sites rewired.
- **State model / B3:** all Signal state lives in the
  `ConnectionCore` (in-core stores implementing the wacore store
  traits over HashMaps). Every store records the keys it touches;
  `exportMutations` renders the pending batch in SignalKeyStore
  shapes — sessions as legacy v1 JSON objects, sender keys as
  `SenderKeyStateStructure[]`, identities as Buffers, pre-keys with
  `null` for deletions (`set` with `null` = delete preserved) — and
  only `ackMutations` clears the batch, so a batch is not considered
  persisted until the TS side has written it (persist-before-
  considered-persisted). The TS store remains the portable source of
  truth (§12); no Rust-side store was introduced in this phase.
  Write-back key ids pass through the TS store layer unchanged; the
  7.0.2 filename sanitisation (`/` `\` → `__`, `:` → `-`) lives in
  `use-multi-file-auth-state`'s `fixFileName`, which every mutation
  written through that store passes through — the bridge itself
  writes no files.
- **§11 bindings honoured:** no session/signal key material in logs
  or errors anywhere in the module (errors carry op names + protocol
  error strings only; GHSA libsignal 6.0.1 baseline). The retry /
  getMessage contract is untouched — the bridge surface contains no
  message-retrieval-for-retry helper, by design (out of scope, as
  the brief permitted). Identity semantics preserved exactly: pkmsg
  carrying a different remote identity wipes that address's session
  and reports `identityChanged: true`; matching identity reports
  `false`; TOFU otherwise (proven in harness scenario F). Decrypt
  deletes the consumed one-time pre-key in-core (wacore returns
  `consumed_prekey_id` and leaves deletion to the caller, mirroring
  Baileys) and the deletion appears in the next mutation batch as
  `preKeys[id] = null` (harness scenario G).
- **LID (deliverable 2):** PN↔LID learn/resolve/reverse at bridge
  level over a hard-bounded FIFO cache — default max **10,000**
  entries, env override `BAILEYS_HYBRID_SIGNAL_LID_MAX`, **no
  timers** (issue #2090's unbounded TTL caches are the anti-pattern
  this replaces). Resolve returns the known/unknown split so the TS
  side can fall back to its USync query for misses, mirroring
  `LIDMappingStore`'s contract. Bound proven with max=3 in
  `native/signal-state.test.mjs`.
- **Legacy conversion rulings (honest residues):** (a) Export of a
  session record is wacore's *operational projection*
  (`into_legacy_session_v1_operational`), not a byte-exact v1
  record: the projected record continues the conversation in JS
  libsignal (proven both directions), but chain bookkeeping may be
  re-based — do not diff records byte-for-byte. (b) **Sender-key
  records must not use `into_components()`**: that API fast-forwards
  the sender chain to wacore's counter-lease ceiling (measured:
  iteration 64 after a single message), and a TS peer holding such a
  record rejects the sender's real next messages as "old counter".
  The bridge converts via `SenderKeyRecord::serialize()` /
  `deserialize()` plus a minimal std-only protobuf wire walk of
  `SenderKeyRecordStructure`, preserving the true next iteration;
  round trips in both directions are proven in
  `native/signal-state.test.mjs`. (c) Observed TS-side behaviour,
  recorded for parity awareness: the JS repository's group encrypt
  advances the sender chain by **2** per message (iterations 0, 2,
  4, …); the Rust path advances by 1. Wire-compatible (receivers
  step to the arriving iteration) and interop is proven, but the
  iteration sequences differ.
- **Interop proof (deliverable 3, TDD):**
  `native/signal-interop.test.mjs` — **19/19 checks**: Rust→TS and
  TS→Rust pre-key bootstrap, two-way ratchet conversations,
  out-of-order delivery with skipped keys in both directions,
  TS session record imported into Rust continuing as `msg`, Rust
  session exported into the TS store via `keys.set({session})` and
  continued by TS, sender keys both directions incl. a late joiner
  (SKDM after 2 messages, decrypts the next), LID learn/resolve/
  reverse with known/unknown split, identity change reporting,
  mutation batch shape. `native/signal-state.test.mjs` — **4/4**:
  flag-off returns null, sender-key record export Rust→TS store and
  import TS store→Rust (conversation continues both times), LID
  hard bound. Byte-level ciphertext equality is not required and was
  not asserted (Signal is randomised); correctness = cross-decrypt
  success + identical plaintext + compatible state advance.
- **Bench (deliverable 4)** — `bench/signal-bench.mjs`, median of 3,
  fixed counts per run (ratchet state is stateful; JS libsignal
  refuses counters >2000 ahead of the receiver, so time-window loops
  would strand the decrypt side):

  | payload | path | JS libsignal ops/s | Rust bridge ops/s | ratio |
  |---|---|---|---|---|
  | 32 B | 1:1 encrypt | 1,655 | 85,331 | 51.6x |
  | 32 B | 1:1 decrypt | 426 | 5,936 | 13.9x |
  | 32 B | group encrypt | 43 | 26,499 | 616x |
  | 32 B | group decrypt | 21 | 14,380 | 685x |
  | 1024 B | 1:1 encrypt | 1,942 | 68,559 | 35.3x |
  | 1024 B | 1:1 decrypt | 409 | 5,794 | 14.2x |
  | 1024 B | group encrypt | 40 | 19,648 | 491x |
  | 1024 B | group decrypt | 21 | 10,167 | 484x |

  **Caveat, stated plainly:** the JS column is the full Baileys
  repository path over `useMultiFileAuthState` — every op pays a
  store transaction with file I/O, which dominates (group ops at
  ~20–45 ops/s are store-bound, not crypto-bound). The Rust column
  is in-core state with batched write-back (the B3 design), so the
  ratios mostly measure per-op persistence vs batching, not raw
  cryptography. That is the design's intended win, but the numbers
  must not be cited as crypto speedups.
- **Verification (deliverable 5), all fresh:** signal interop
  **19/19**, signal state **4/4**, R-1 codec parity **243/243** +
  codec routing, R-2 noise interop **all passed**, R-3 proto parity
  **620/620** + proto routing, Task 1 smoke **all passed**; cargo
  release build **zero warnings**; `npm run build` exit 0; full jest
  via `npm test` **505/505 tests, 36/36 suites**. (A bare `npx jest`
  run fails 32 suites on WAProto ESM loading — that is the wrong
  invocation; the repo's test script uses
  `node --experimental-vm-modules`, under which everything passes.
  Recorded so nobody re-chases it.) Lint: repo total remains exactly
  the **10 pre-existing errors** in untouched files, none in
  `src/Hybrid/` (bridge.ts is eslint-ignored, as in prior phases).
- **Shortcomings named, not hidden:** (1) The legacy session export
  is an operational projection, not byte-exact (ruling (a) above) —
  acceptable for the store contract, but a future phase that wants
  record-level diffing must revisit it. (2) The bench's JS column is
  bound to the multi-file store; a DB-backed TS store would narrow
  the ratios considerably — the comparison to cite is "repository as
  Baileys ships it vs bridge as designed", nothing stronger.
  (3) PQXDH / Kyber pre-key bundles are out of scope (`UsePQRatchet::No`),
  matching Baileys' current JS behaviour; if Baileys adopts PQXDH,
  the bundle op must be revisited. Nothing else is outstanding: no
  socket call sites were rewired, the flag remains default-off, and
  the spike scratch crate was deleted.

## Not done / next

- No push performed (main agent pushes via GitHub API after review).
- Phase 5 / R-4 is complete: wacore-libsignal adopted and proven
  interoperable in both directions for sessions and sender keys, LID
  cache bounded, §11 bindings honoured. Next per design: R-5 media
  crypto.

## Phase 6 — R-5 media crypto in Rust

Skills: executing-plans (phase completed incl. all in-phase follow-ups
before reporting, per Jev's standing rule), test-driven-development
(parity harness written first, watched failing on the missing bridge
exports), systematic-debugging (the zero-length into-pattern collision;
the bench-fairness audit; the target-cpu A/B), verification-before-
completion (all numbers and test outcomes below are fresh runs in
this session).

- **Semantics ported (from `src/Utils/messages-media.ts`, read before
  writing):** `getMediaKeys` = HKDF-SHA256(mediaKey, 112,
  `WhatsApp <X> Keys` via MEDIA_HKDF_KEY_MAPPING), iv [0,16),
  cipherKey [16,48), macKey [48,80). Encrypt (`encryptedStream`) =
  AES-256-CBC/PKCS7, HMAC-SHA256(macKey) seeded with the iv, file =
  ct || mac[0..10], fileSha256 = SHA256(plaintext), fileEncSha256 =
  SHA256(ct || mac). Decrypt (`downloadEncryptedContent`, full
  downloads) holds back the tail, and its `final` checks, in order:
  held-back bytes != exactly whole blocks + 10 MAC bytes → Boom 400
  'Media file is truncated or malformed'; MAC compare → 'Media MAC
  mismatch'; no cipher ever created → 'Media file is empty'; Node
  padding errors propagate. The Rust port reproduces that order and
  those verdicts as structured codes (MEDIA_TRUNCATED /
  MEDIA_MAC_MISMATCH / MEDIA_EMPTY / MEDIA_DECRYPT).
- **Library evaluation (Jev's rule: a library only on a genuine
  obstacle, evaluated and logged).** HKDF/HMAC/SHA-256 reuse the
  hkdf/hmac/sha2 crates already pinned for R-2 — no new dependency
  there (and HKDF parity with the whatsapp-rust-bridge `hkdf` that
  TS itself calls is proven for all 19 media types, so the bridge's
  implicit zero-salt convention matches). The one genuine gap was an
  AES block cipher: added **`aes = "=0.8.4"`** (RustCrypto, MIT OR
  Apache-2.0, the same crate aes-gcm already builds on; pinned
  exactly, lockfile updated). The `cbc` crate was evaluated and NOT
  adopted: its padded API is one-shot `Vec` only, and its block-mode
  API offers nothing over CBC chaining + PKCS7 written as glue on
  the `aes` block functions — the R-2 precedent (XEdDSA glue over
  curve25519-dalek). Chaining glue is ~30 lines and is parity-proven
  at every block edge below. Nothing else was needed.
- **Implementation** (`native/src/media.rs`, state in the
  ConnectionCore as sessions keyed by a u64 session id, B2):
  stateless exports `mediaKeys` (the raw 112-byte expansion),
  `mediaEncryptFullInto`/`Size` (envelope: encLen + ct||mac +
  fileSha256 + fileEncSha256) and `mediaDecryptInto`/`Size` follow
  the into-pattern (pure functions; sizing re-runs are safe);
  streaming sessions (`mediaEncryptBegin/UpdateInto/FinishInto`,
  `mediaDecryptBegin/UpdateInto/FinishInto`, `mediaSessionDestroy`)
  use the established stash discipline (run once, stash on a
  too-small buffer, `noisePendingSize` reports it, kind mismatch is
  a structured error). Encrypt sessions emit whole blocks only;
  decrypt sessions hold back the final block + MAC, so `finish` is
  the single MAC-verification point. The decrypt one-shot is built
  on the same stream code as the chunked path — semantics cannot
  drift between them. TS side: `getMediaKeysHybrid`,
  `encryptMediaHybrid`, `decryptMediaHybrid`,
  `createMediaEncryptorHybrid`, `createMediaDecryptorHybrid` +
  routing stats in `src/Hybrid/bridge.ts`, gated by
  `BAILEYS_HYBRID_MEDIA=1`, default off, null when disabled. No
  existing call sites rewired; HTTP/host/directPath policy stays in
  TS-6 untouched (§11).
- **§11 bindings honoured:** MAC verification is a distinct,
  non-skippable step inside the Rust decrypt path — there is no
  parameter to disable it (GHSA-j837-5w38-8ccf). Chunked decrypt
  emits plaintext before the verdict exactly like the TS transform;
  the bridge types and `native/README.md` state that this data is
  UNTRUSTED until `finish()` succeeds, and the parity harness
  asserts the shape (data emitted, then finish throws on a corrupted
  MAC). Verdicts are thrown, never masked by a TS fallback (the R-3
  PROTO_DECODE precedent); the fallback decision is made before an
  op/session starts, never mid-stream (the R-4 precedent). A decrypt
  session is consumed by `finish()` on success and on failure. No
  key material in any error string (asserted in the harness). A
  broken stream surfaces as a structured error — the state machine
  has no panic path on adversarial input (all slicing is
  length-checked; GHSA-mpch-h3qj-2v56).
- **TDD + parity** (`native/media-parity.test.mjs`, RED first on the
  missing exports): **10 groups pass** — flag-off null contract;
  key parity for **all 19 media types**; one-shot cross-compat for
  every type × sizes {0, 1, 15, 16, 17, 1000} with **byte-identical**
  ciphertext (media encryption is deterministic — the IV derives
  from the media key); one-shot at 64 KB and 1 MB+13; chunked
  encrypt with seeded-random boundaries byte-identical to one-shot
  and TS-decryptable; chunked decrypt with random boundaries and a
  1-byte dribble; the streaming-trust shape above; the one-shot
  negative taxonomy (bit-flipped ct → MAC_MISMATCH, bit-flipped MAC
  → MAC_MISMATCH, dropped byte / empty file / MAC stripped →
  TRUNCATED, wrong key → MAC_MISMATCH, empty media key →
  MEDIA_BAD_INPUT, MAC-valid empty file → MEDIA_EMPTY, bad PKCS7
  padding under a valid MAC → MEDIA_DECRYPT); chunked negatives
  (truncated stream, flipped byte → verdicts at finish); no key
  material in errors; routing stats move.
- **Systematic debugging — two finds.** (1) The into-pattern's
  0 = too-small signal collides with legitimately empty outputs:
  one-shot decrypt of a 0-byte plaintext and streaming updates that
  emit nothing (partial block held) both return 0. Fixed in the
  bridge, not the pattern: decrypt disambiguates via the pure size
  query (a data-sized output buffer can never be too small), and
  session calls treat "0 with no pending stash" as an empty result.
  (2) The first bench compared against TS references that omitted
  work the real TS path does (decrypt without its HMAC pass, encrypt
  without the second SHA-256) — the references were corrected to the
  full semantics before any number was recorded.
- **Benchmark** (`bench/media-bench.mjs`, median of 3, full-semantics
  TS references, sink-consumed): with the generic x86-64 build the
  Rust path measured 0.69–0.93× of TS — root cause: with the generic
  target the `aes`/`sha2` crates use software backends (no AES-NI /
  SHA-NI codegen). **`build.sh` now compiles with
  `target-cpu=native`** (the addon is built per deployment by that
  script, never shipped prebuilt, so non-portability costs nothing;
  this is exactly the design §10.5 hardware-crypto gate). Final
  numbers on the native build: encrypt 64 KB 0.99×, 1 MB 0.98×,
  16 MB 0.88× one-shot (chunked 0.94–0.97×); decrypt 64 KB 0.98×,
  1 MB 0.94×, 16 MB 0.72× one-shot (chunked 0.90×). Honest summary:
  the bridge is at **parity with Node/OpenSSL, not ahead of it** —
  media crypto in TS was already native code (OpenSSL), so R-5's
  win is the design's other axis: the work leaves the event loop and
  streams with flat memory (below), it is not a throughput win, and
  no number here should be cited as one. The 16 MB one-shot decrypt
  ratio is the noisiest single figure (the chunked path measures
  0.90× in the same run; this VM's 3–7× round variance is recorded
  in Phase 3).
- **Design gate evidence (hash identity + flat RAM):** a 100 MB
  payload encrypted chunked (64 KiB) produces fileSha256 and
  fileEncSha256 identical to the one-shot path, and an independently
  streamed SHA-256 over the emitted ct||mac matches fileEncSha256.
  A 256 MB stream generated chunk-by-chunk (never held in memory)
  ran with RSS *falling* 347 → 167 MB across the run (GC of the
  earlier one-shot buffers) — the streaming path itself holds only
  chunk-sized buffers, i.e. memory is flat against file size. The
  1 GB design-gate size was not run end-to-end; 100 MB identity +
  256 MB flat-RAM streaming is the evidence recorded, and the
  remaining step to 1 GB is file I/O, which stays in TS-6.
- **Verification (fresh, final state, all under the target-cpu=
  native build):** media parity **10/10 groups**; R-1 codec parity
  **243/243** + codec routing; R-2 noise interop **all passed**;
  R-3 proto parity **620/620** + proto routing; R-4 signal interop
  **19/19** + signal state **4/4**; Task 1 smoke **all passed**;
  cargo release build **zero warnings**; `npm run build` exit 0;
  full jest **505/505 tests, 36/36 suites**. (One invocation note:
  signal-interop must be run as `BAILEYS_HYBRID_SIGNAL=1 node
  native/signal-interop.test.mjs`, as its header says; run without
  the env it fails its own availability assert — my loop initially
  did exactly that, and the failure was the harness contract, not a
  regression.) eslint on bridge.ts: the file is eslint-ignored in
  this repo (0 errors; tsc is the gate and is green).
- **Shortcomings named, not hidden:** (1) Throughput parity, not a
  win (above) — anyone enabling BAILEYS_HYBRID_MEDIA today buys
  event-loop relief and flat streaming memory, not MB/s. (2) The
  design's 1 GB gate size was verified by composition (100 MB hash
  identity + 256 MB flat-RAM streaming), not by a single 1 GB run.
  (3) Range downloads (startByte/endByte) are out of scope by
  design — TS cannot MAC-verify them either (documented in the TS
  source); the bridge covers full files only. Nothing else is
  outstanding: no socket/media call sites were rewired (by design),
  the flag remains default-off.

## Phase 7 — R-6 history-sync processor in Rust

Status: complete (TDD: harness written first, watched failing on the
missing bridge exports; then Rust processor + bridge section to
green; bench; full fresh verification below).

Skills applied: executing-plans, test-driven-development (harness
first, RED confirmed), systematic-debugging (napi borrow split in
the parser; bench RSS contamination traced to in-child fixture
generation; event-loop segment analysis by slice-size probe),
verification-before-completion (fresh full suite below).

Scope: the CPU/memory burst path only — compressed blob bytes in
(the blob arrives decrypted via the R-5 path conceptually), the
processHistoryMessage-shaped result out. No call sites rewired;
`downloadHistory` / messages-recv untouched.

What was built:

- `native/src/history.rs`: a `HistorySession` per core with three
  bounded stages. (1) Streaming zlib inflate via flate2 (see crate
  evaluation) in 64 KiB output chunks, with a hard cap on TOTAL
  inflated bytes (default 256 MiB, configurable) — the zip-bomb
  guard. (2) A streaming HistorySync wire parser reusing the R-3
  wire primitives (varint/length framing, skip rules): it buffers
  at most one incomplete top-level field, never recurses into
  message content (message wire bytes pass through opaquely; the
  conversation walk is fixed-depth), and tolerates fields arriving
  before syncType by deferring conversations/pushnames until the
  type is known — protobufjs decodes the whole message before TS
  reads syncType, so field order must not matter. A syncType that
  never arrives resolves to the protobuf default 0
  (INITIAL_BOOTSTRAP) at finish. (3) The extraction
  processHistoryMessage performs: per-conversation LID/PN mapping
  branches (incl. the PN recovered from the first outgoing message's
  userReceipt), lastMessageRecvTimestamp under TS's exact falsy
  rule, BIZ_PRIVACY_MODE stub contacts, and the conversation bytes
  with the `messages` field stripped at the wire level.
- Bounded batches out (B7): records queue under a byte cap
  (default 16 MiB; feeding without draining →
  HISTORY_BACKPRESSURE), batch frames are capped at 500 records /
  1 MiB (defaults), frame = u32be headerLen + header JSON + raw
  record payloads, delivered via the into-buffer + stash discipline
  (new pending kind 11). A single record larger than the byte cap
  travels alone — progress is always possible.
- Bridge (`processHistorySyncHybrid`, gated by
  BAILEYS_HYBRID_HISTORY=1, default off, null → TS fallback):
  deliberately ASYNC, unlike the other bridge entry points — it
  yields to the event loop between feed slices and between batch
  pulls. Feed slices default to 16 KiB compressed (measured: a
  256 KiB slice inflates to ~3.4 MB and parses in one ~95 ms
  segment; 16 KiB keeps segments in the ~20–30 ms class at equal
  or better wall time; 4 KiB loses to per-call overhead). The
  bridge decodes each record's original wire bytes with protobufjs
  and applies the remaining object-level expressions verbatim
  (contact construction, first-message `chat.messages`, mapping
  order: direct mappings before per-chat mappings).
- Error taxonomy (thrown, never masked by fallback — R-3/R-5
  precedent): HISTORY_INFLATE (corrupt/truncated zlib, incl. empty
  input), HISTORY_PROTO (invalid wire type, truncated field, a
  HistorySyncMsg with no message field), HISTORY_TOO_LARGE,
  HISTORY_BACKPRESSURE, HISTORY_SESSION_NOT_FOUND. A failed session
  is poisoned and re-reports its verdict.

Crate evaluation (Jev's library rule — one genuine obstacle):
hand-writing a zlib inflater is exactly the kind of error-prone,
security-adjacent code the rule exists to avoid, and the design
names inflate as a library concern. **flate2 =1.1.11 adopted**
(rust-lang organisation, MIT OR Apache-2.0, the standard Rust
compression crate, actively maintained), default features =
miniz_oxide 0.9.1 backend (pure Rust; no zlib-ng C build). No other
crate added; the wire parser reuses R-3's in-crate primitives.

Equivalence (native/history-parity.test.mjs, 26 checks, all
passing): fixtures built through the TS pipeline itself (WAProto
encode + zlib deflate) and compared, canonicalised deep-equal,
against `processHistoryMessage(HistorySync.decode(inflateSync(blob)))`.
Covered: flag-off null contract; empty; bootstrap; a rich RECENT
fixture hitting every mapping branch + stub contacts + the falsy
timestamp rule; the same fixture fed in 97-byte slices; PUSH_NAME;
FULL + pastParticipants; INITIAL_STATUS_V3 (conversations ignored,
mappings kept); absent syncType (protobuf default); 120-level
nested message content; large fixture 1,500 chats × 12 messages =
18,000 messages under default caps (41 batches, record cap holds)
and tight caps (50 records / 8 KiB — both caps hold); adversarial:
truncated zlib, empty input, invalid wire type, truncated
length-delimited field, inflated bomb over a 1 MiB cap
(HISTORY_TOO_LARGE; the same blob passes under the default cap),
and queue backpressure.

Bench (bench/history-bench.mjs; fixture 4,000 conversations ×
20 messages = 80,000 messages, 12.4 MB inflated / ~0.9 MB
compressed; each run a fresh child process, median-of-3, two
independent bench runs in agreement):

- TS pipeline (inflateSync + full decode + processHistoryMessage):
  wall ~490–510 ms, peak RSS ~237 MB (sync-attributable delta
  ~155 MB), worst 5 ms-timer drift ~490–510 ms — i.e. the event
  loop is blocked for essentially the entire run, as designed
  against.
- Rust bridge: wall ~515–540 ms (≈ parity, slightly slower),
  peak RSS ~201 MB (delta ~119 MB; −15% total peak, −23% on the
  sync-attributable delta), 177 batches, worst timer drift
  ~140–150 ms (3.4× lower).
- Honest read: the design predicted sync peak −60–80%; at this
  fixture size that does NOT materialise, because the output itself
  (80k decoded message objects the consumer requires) dominates
  both paths equally and the intermediates saved (inflated buffer
  + full HistorySync tree) are a minority share. The structural
  wins are real — no whole-tree materialisation anywhere, bounded
  batches/queues, a 3.4× lower worst lag — but the headline RSS
  percentage would need a much larger sync (where intermediates
  dominate) and is NOT claimed from this measurement.

Verification (fresh, this phase): history parity 26/26; codec
parity 243/243; codec routing; noise interop; proto parity
620/620; proto routing; signal interop 19/19; signal state 4/4;
media parity 10 groups; Task 1 smoke; cargo build zero warnings;
`npm run build` exit 0; full jest 505/505.

Shortcomings named, not hidden: (1) The event-loop gate is NOT met
on this VM: worst drift ~140 ms vs the design's <20 ms p99 target.
Segments are bounded and yield-driven by construction, and the
residual is dominated by GC over the output objects (which any
equivalent implementation must materialise) plus cold-JIT decode
in the first batches; a per-account p99 under real multi-account
load remains a Phase 9 measurement, not a claim. (2) Wall time is
parity, not a win — per-record protobufjs decode on the TS side is
the shared bottleneck (the R-3 ruling's combined-op payoff is only
partially realised here: Rust avoided the tree, not the per-message
decode, because output equivalence requires protobufjs-shaped
objects). (3) Documented divergences, all fail-or-equivalent:
HistorySyncMsg without a message → HISTORY_PROTO where TS throws a
bare TypeError; invalid UTF-8 in string fields is lossy-decoded
like protobufjs's reader; bytes after the zlib stream end are
ignored. (4) Real history sync remains unmeasurable without a live
account (Phase 0 note stands); all fixtures are synthetic by
construction. Nothing else outstanding: flag default-off, no call
sites rewired.

## Phase 8 — R-7 app-state sync engine in Rust

Status: complete (TDD: harness written first, watched failing on the
missing bridge exports; then the Rust engine + bridge section to
green; an O(n^2) found by the bench fixed in-phase; full fresh
verification below).

Skills applied: executing-plans, test-driven-development (harness
first, RED confirmed), systematic-debugging (the mutation-map fold,
the missing patch-version fixture fault, the value-MAC/patch-MAC
tamper interaction, and the O(n^2) LTHash map — each root-caused
before any fix), verification-before-completion (fresh full suite
below).

Scope: the decode side of app-state sync — the per-collection
(critical_block, critical_unblock_low, regular, regular_high,
regular_low) patch/snapshot application that `decodePatches` /
`decodeSyncdSnapshot` perform: key expansion, LTHash128
add/subtract of index MACs, value/index/patch/snapshot MAC
verification, AES-256-CBC record decryption, mutation extraction,
and the new version + state hash. No call sites rewired;
`chat-utils.ts` / `chats.ts` untouched. Outgoing patch *encoding*
(encodeSyncdPatch, design's Op.AppStateEncodePatch) is not part of
this phase's brief and remains TS — noted as a shortcoming below.

What was built:

- `native/src/appstate.rs`: a stateless engine behind two one-shot
  into-pattern ops (`appStatePatchInto/Size`,
  `appStateSnapshotInto/Size`). One ASF1 frame crosses per patch or
  snapshot (B1): collection name, validate/collect options, the
  caller's LTHashState, every app-state key the patch may reference
  (keyId -> keyData, supplied per operation — no new key store; the
  TS store remains the source of truth, §12), and the Syncd wire
  bytes. Nothing is retained in Rust between calls, so there is no
  un-acked Rust-side state: the returned state is the write-back,
  and it becomes durable only when the caller persists it through
  the TS store (the R-4 batch discipline, restated for a stateless
  op). SyncdPatch/SyncdSnapshot/SyncdMutation/SyncdRecord and the
  SyncActionData index are decoded with a small local wire reader
  (R-6 style); the R-3 schema already covers these types but its
  flat-object format is the wrong shape for a processing engine,
  and mutations leave as decrypted SyncActionData *wire bytes* that
  the bridge decodes with protobufjs (the R-6 precedent), so the
  object-level result is protobufjs-shaped by construction.
- Failure semantics reproduced from chat-utils.ts line for line,
  and surfaced as a structured result (status + resyncRequired),
  never an exception and never a silent acceptance:
  value-MAC mismatch -> that record skipped; patch-MAC mismatch ->
  nothing applied, version advanced, hash/map untouched,
  resyncRequired; index-MAC mismatch -> patch aborted, mutations
  emitted before the bad record returned, LTHash result discarded,
  resyncRequired; post-apply snapshot-MAC mismatch -> new state
  kept, resyncRequired (TS: warn + stop the collection);
  snapshot-MAC mismatch -> computed partial state returned with
  snapshotMacValid=false and resyncRequired (TS decodeSyncdSnapshot
  warns and continues with the partial state; the bridge makes the
  signal unmissable per the phase brief while still returning the
  state TS would keep); missing key -> status 'missing-key',
  resyncRequired=false, no state (TS throws isMissingKey and the
  collection is parked, not resynced); malformed wire/records ->
  status 'malformed', resyncRequired, no process crash
  (GHSA-mpch-h3qj-2v56 class). No key material in any error or
  result surface (asserted in the harness).
- Bridge (`applyAppStatePatchHybrid` /
  `applyAppStateSnapshotHybrid` + routing stats in
  `src/Hybrid/bridge.ts`), gated by `BAILEYS_HYBRID_APPSTATE=1`,
  default off, null -> TS fallback.

Library evaluation (Jev's rule — one genuine candidate):
**wacore-appstate =0.7.0** (MIT, the design's named crate for this
module, same pinned family as R-4's wacore-libsignal) was spiked:
it compiles and its `keys.rs`/`lthash.rs` are exactly the two
primitives needed. It was NOT adopted: the crate drags the
waproto/buffa codegen tree (a ~5-minute compile on this VM for the
spike alone, and the spike build exhausted the 512 MiB /tmp —
root-caused to tmpfs size, not the crate) to provide two primitives
whose complete definitions (read from the crate source during the
spike) fit in ~100 lines and were verified byte-for-byte against
the project's own WASM exports from Node *before* implementation:
expansion = HKDF-SHA256 (no salt, info "WhatsApp Mutation Keys",
160 B, split 5x32); LTHash = per-element HKDF-SHA256 (info
"WhatsApp Patch Integrity", 128 B) with wrapping LE-u16 pointwise
subtract-then-add. Both are implemented in appstate.rs on the
hkdf/sha2/hmac crates already in the tree; parity is then proven
end-to-end against the TS pipeline, which itself runs the WASM
builds of the same algorithms. No crate was added in this phase.

Equivalence (`native/appstate-parity.test.mjs`, **91 checks**, all
passing): fixtures built through the TS pipeline itself —
encodeSyncdPatch chains (SET/REMOVE, five collections) combined
into multi-mutation patches with harness-computed patch MACs, and
a real snapshot assembled from a chain (its mac is the chain's
final snapshotMac). Covered: flag-off null contract; snapshot apply
(state + mutations identical to decodeSyncdSnapshot); sequential
and combined patch application identical to decodePatches at every
step; tampered patch MAC; tampered index MAC (partial mutations
kept, state untouched); tampered ciphertext (record skipped,
post-apply snapshot-MAC mismatch); tampered snapshot MAC (partial
state kept, resync signalled); patch applied against the wrong base
state (diverged state identical to TS, mismatch flagged); missing
key (TS isMissingKey throw <-> bridge 'missing-key'); all five
collection names, incl. a patch replayed under the wrong name
(patch MAC binds the name); the REMOVE flow incl. REMOVE of a
never-present index; validateMacs=false; collectMutations=false;
truncated and garbage wire (structured 'malformed', no crash); a
3000-mutation patch (state + all mutations identical); routing
stats; no key material in the result surface.

Three fixture-side root causes found by systematic debugging (the
engine was right each time; the harness now documents all three):
(1) TS surfaces mutations through ChatMutationMap — last write per
index wins — so the equivalence relation folds the bridge's
ordered emission list through the same map before comparing (the
list is the stronger surface; a streaming caller sees overwrites
too, as TS's onMutation does). (2) encodeSyncdPatch does not stamp
patch.version (the stanza layer does), so fixtures must stamp it —
an unstamped patch crashes TS's own decodePatches. (3) Flipping a
record's value MAC also breaks the patch MAC (which covers the
value MACs), so the value-MAC-skip path is only reachable by
tampering with the ciphertext — the fixture does that, and the
distinction is recorded in the harness.

One genuine TS quirk preserved, not fixed: encodeSyncdPatch
re-adds a REMOVE'd index to its own state map after the LTHash mix,
so a patch chained onto an encoder-produced state can carry a
snapshotMac that no decoder reproduces. Both decoders agree with
each other on such a patch and both flag the mismatch; the harness
asserts exactly that, using an independent Node-crypto HMAC oracle
for TS's post-apply check (which decodePatches itself only logs).

Bench (`bench/appstate-bench.mjs`, median-of-3, two runs in
agreement): patch apply — 10 mutations: TS 1.0–1.2 ms vs Rust
0.3–0.7 ms (1.75–3.0x); 500: 17–20 ms vs 14–18 ms (1.1–1.35x);
3000: 89–98 ms vs 77–81 ms (1.15–1.2x). Snapshot apply tracks the
same shape (up to 4.4x at 10 records, 1.15–1.2x at 3000). The first
bench run exposed a real defect: the LTHash index map was a Vec
with a linear scan per record — O(n^2) — putting the 3000-mutation
patch at 0.82x; a hash index (insertion order preserved, tombstoned
removals) fixed it in-phase and parity stayed 91/91. The remaining
large-patch margin is modest because both sides pay per-record
AES + two HMAC-SHA512/256 + an HKDF-128 expansion, and the bridge
additionally pays the ASF1/JSON transit and a protobufjs
SyncActionData decode per mutation on the TS side; the structural
win (verification and LTHash off the event loop's JS, one crossing
per patch) is the design's point, not a large multiple.

Verification (fresh, this phase): appstate parity **91/91**;
history parity **26/26**; codec parity **243/243** + codec routing;
noise interop **all passed**; proto parity **620/620** + proto
routing; signal interop **19/19** + signal state **4/4**; media
parity **10 groups**; Task 1 smoke **all passed**; cargo release
build **zero warnings**; `npm run build` exit 0; full jest
**505/505 tests, 36/36 suites**. (Invocation note, same class as
the Phase 6 log: media-parity and signal-state must be run with
their module flags UNSET — they assert the flag-off contract
first; my verification loop initially exported every flag and
both failed their first assertion, which was the harness contract,
not a regression. Re-run per their headers, both green.)

Shortcomings named, not hidden: (1) Outgoing patch encoding
(encodeSyncdPatch / the design's Op.AppStateEncodePatch) is not
ported — this phase's brief scoped the decode/apply engine; the
encode path is one mutation per patch and comparatively cheap, and
it shares every primitive proven here if a later phase picks it
up. (2) The SyncActionData nested-message framing is validated at
the top level in Rust; a mutation whose SyncActionData has
malformed *nested* framing surfaces as a protobufjs throw on the
TS side of the bridge rather than as a 'malformed' status (the
wire bytes are returned verbatim, so the failure is still loud,
never silent). (3) externalMutations are the caller's to merge
before the op, exactly as decodePatches expects after its download
step; the Rust op ignores the field, as documented in the bridge.
(4) Real app-state sync remains unmeasurable without a live
account; all fixtures are synthetic by construction (built through
the TS pipeline itself). Nothing else outstanding: flag
default-off, no call sites rewired.

## Not done / next

- No push performed (main agent pushes via GitHub API after review).
- Phase 8 / R-7 is complete: app-state sync engine (LTHash + MAC
  verification + patch/snapshot application) in Rust,
  equivalence-proven against the TS pipeline. Remaining per
  design: R-8 compression utilities (bundled with this phase in
  the design's phase table, but a separate module brief), then
  Phase 9 load/leak testing and Phase 10 rollout.

---

## Phase 8 tidy-up — R-7 outgoing patch encoding (encodeSyncdPatch) ported

Status: complete — this closes the one named functional shortcoming
of Phase 8 ("Outgoing patch encoding (encodeSyncdPatch / the
design's Op.AppStateEncodePatch) is not ported"). TDD: the parity
harness was written first and watched failing
(`encodeAppStatePatchHybrid is not a function`); then the Rust
encoder + bridge section to green.

Skills applied: executing-plans, test-driven-development (harness
first, RED confirmed), systematic-debugging (the bench regression
root-caused to the stateless state transit — with one probe
artifact caught and corrected on the way, below),
verification-before-completion (fresh full suite below).

What was built:

- `native/src/appstate.rs`: a third one-shot op in the same module,
  `encode_patch`, behind `app_state_encode_patch_into/size`
  (ASE1 frame: 'ASE1' + u32be headerLen + header JSON +
  SyncActionData wire; output envelope = header JSON + SyncdPatch
  wire). It reuses this module's proven primitives and nothing
  else: `expand_keys`, `generate_mac`, `snapshot_mac`, `patch_mac`,
  `LtGen` (mix + finish), `sync_action_index`, and an AES-256-CBC
  *encrypt* written as the mirror of the existing decrypt (the
  `aes` crate already in the tree — no library added; Jev's rule
  evaluated, no genuine obstacle found). The SyncdPatch wire is
  emitted by a small local writer whose field order mirrors
  protobufjs (ascending; the mutation operation varint always
  written, including SET=0, because the property is present on the
  TS encoder's object). The bridge builds the SyncActionData
  plaintext with protobufjs exactly as chat-utils does (the R-6/R-7
  object-shaping precedent) and Rust reads the index back out of
  that wire, so the encrypted payload and the index MAC can never
  disagree. No parallel reimplementation of any primitive.
- The TS encoder's quirk is reproduced exactly, not fixed: after
  the LTHash mix, encodeSyncdPatch unconditionally (re)writes the
  index's entry into its own state map. In the Rust map (insertion
  ordered, tombstoned removals) that is: entry present -> value
  replaced in place; entry absent (REMOVE of a present index had
  deleted it, or REMOVE of a never-present index) -> appended at
  the end, matching JS delete-then-assign key order. The chained
  fixtures assert encoder-state equality at every step, so the
  quirk is pinned by tests, not just described.
- Bridge (`encodeAppStatePatchHybrid` in `src/Hybrid/bridge.ts`),
  gated by the same `BAILEYS_HYBRID_APPSTATE=1`, default off, null
  -> TS fallback; routing stats gained `rustEncodes`. Missing key
  is reported as status 'missing-key' with no patch/state (the
  decode ops' treatment) where TS throws the isMissingKey Boom.
  No call sites rewired; `chat-utils.ts` untouched.

Nondeterminism, identified and controlled (the brief's explicit
ask): encodeSyncdPatch's only nondeterministic input is the
AES-CBC IV — `aesEncrypt` (src/Utils/crypto.ts) draws
`randomBytes(16)` per call. Everything else is a pure function of
(key, state, index, syncAction, apiVersion, operation). The ASE1
frame therefore carries the IV as an input: the bridge draws it
(randomBytes) when the caller does not supply one, keeping the
production behaviour, and the engine stays deterministic. The
harness extracts the IV the TS encoder happened to use (the first
16 bytes of the record's encrypted value) and injects it into the
Rust call; it also asserts the premise (two TS encodes of one
input differ, and the differing component is the IV prefix) and
the consequence (two Rust encodes under one IV are
byte-identical).

Equivalence (`native/appstate-encode-parity.test.mjs`, **77
checks**, all passing): single SET in each of the five
collections; SET new / SET overwrite / SET of a second index type
/ REMOVE present / REMOVE never-present; a six-step mixed chain
where every step's SyncdPatch wire is **byte-identical** to the TS
encoder's and every post-encode state is identical, including the
REMOVE-re-add quirk steps; the whole chain then cross-decoded
through BOTH decoders (TS decodePatches and the R-7 Rust engine)
with identical states at every step, each status judged by the
independent Node-crypto HMAC oracle from the Phase 8 harness; a
combined multi-mutation patch assembled from the chain's singles
(combinePatches-style, harness-computed patch MAC) decoded
identically by both; a Rust-encoded patch under a fresh IV applied
cleanly by the TS decoder, landing exactly on the encoder's state
(and by the Rust decoder likewise); missing key on both sides;
routing stats; no key material in the result surface.

Bench (`bench/appstate-encode-bench.mjs`, median-of-3, chained
single-mutation encodes with the state threaded — the production
shape): 10 mutations: TS 2.3 ms vs Rust 0.9 ms (**2.56x**); 500:
TS 60.0 ms vs Rust 415.5 ms (**0.14x**); 3000: TS 3616 ms vs Rust
16814 ms (**0.22x**). The large-chain loss was root-caused, not
shrugged at: the stateless frame carries the WHOLE LTHashState per
crossing, and encode crosses once per single mutation (decode
amortizes the same transit over a whole patch). Both sides are
O(state) per encode — TS also degrades (8338 -> 830 enc/s from
the 500- to the 3000-chain) on its own per-call map copies — but
the bridge pays per-entry string conversion (base64/JSON) on both
sides of the crossing where TS pays shallow object spreads; a raw
native call on a prebuilt 256-entry frame measures ~0.49 ms of
the ~0.87 ms bridge total, the rest being the JS-side
conversions. Probing note, recorded for honesty: an early probe
seemed to show the cost plateauing at ~256 entries — that was
the probe's own artifact (its synthetic value MACs,
`Buffer.alloc(32, i & 0xff)`, collide after 256 distinct keys, so
its maps never grew past 256); the chained bench's maps grow
genuinely and its numbers are the real ones. No algorithmic
defect was found in the new code (every pass is O(n) in the
state, mix/finish O(1) per mutation); the deficit is the frame
economics Phase 8 already documented for its own margins, priced
per-mutation here instead of per-patch. Per-action latency (the
production encode trigger — a user archives/pins/mutes) stays in
the 0.06–1 ms band across realistic state sizes; the throughput
loss is a bulk-chaining property, on the record in
native/README.md. Making the encoder stateful to erase it would
break the Phase 8 stateless discipline (no un-acked Rust-side
state; TS store is the source of truth, §12) and is not a
tidy-up-sized change — it is named here as the known price, not
hidden.

Verification (fresh, this task): appstate encode parity **77/77**;
appstate parity **91/91**; history parity **26/26**; codec parity
**243/243** + codec routing; noise interop **all passed**; proto
parity **620/620** + proto routing; signal interop **19/19** +
signal state **4/4**; media parity **10 groups**; Task 1 smoke
**all passed**; cargo release build **zero warnings**;
`npm run build` exit 0; full jest **505/505 tests, 36/36
suites**. (media-parity and signal-state run with their module
flags unset, per their flag-off contracts — same invocation note
as Phase 8.)

Shortcomings named, not hidden: (1) The chained-encode throughput
economics above — measured, root-caused, recorded in
native/README.md; not a correctness gap, and the fix (a stateful
encoder session) is an architecture change outside this tidy-up.
(2) Real outgoing-patch traffic remains unmeasurable without a
live account; all fixtures are synthetic through the TS pipeline
itself, same as Phase 8. Nothing else outstanding: the Phase 8
shortcoming list now stands at its items (2)–(4) only (nested
SyncActionData framing surfaces via protobufjs on the TS side;
externalMutations are the caller's to merge; live-account
measurement) — item (1), the unported encoder, is closed by this
task.

## Not done / next

- No push performed (main agent pushes via GitHub API after review).
- R-7 is now complete on both sides: decode/apply engine (Phase 8)
  and outgoing patch encoding (this tidy-up), both
  equivalence-proven against the TS pipeline. Remaining per
  design: R-8 compression utilities, then Phase 9 load/leak
  testing and Phase 10 rollout.

## Phase 9 — R-8 compression utilities in Rust

Date: 2026-12-05. Skills applied: executing-plans (this log entry
is the plan record), test-driven-development (the parity harness
was written and watched failing on the missing bridge exports
before any implementation), systematic-debugging (the event-loop
probe's false 0 ms reading root-caused to clearing the interval
before the delayed macrotask could fire; the gzip low-level
compressor spike disproved before adapters were chosen),
verification-before-completion (the full fresh run below, after
the final build).

### The audit (a deliverable of this phase)

Every zlib use in production `src/`, found by grep for
`zlib|inflate|deflate|gunzip|gzip|brotli|createInflate|createDeflate`
over `src/` and read in context:

| Site | API | Sync? | Path |
| --- | --- | --- | --- |
| `src/WABinary/decode.ts:2,7,11` (`decompressingIfRequired`, called by `decodeBinaryNode` line 306) | callback `inflate`, promisified | no | **connection hot path** — every compressed stanza; caller `src/Utils/noise-handler.ts:247` |
| `src/Utils/history.ts:3,13` (line 149) | callback `inflate`, promisified | no | history hot path — inline bootstrap payload |
| `src/Utils/history.ts:37` (`downloadHistory`) | `createInflate()` stream piped from the download | no | history hot path — downloaded history blob; callers `src/Utils/process-message.ts:399` |
| `src/Utils/link-preview.ts:7,156-164` (`createDecoder`/`decodeBody`) | `createGunzip()`, `createInflate()`, `createBrotliDecompress()` streams | no | feature/cold path — HTTP content-encoding on link-preview fetches during message send |
| `src/__tests__/Utils/link-preview.test.ts:7,278,293` | `deflateSync`, `gzipSync` | yes | **test-only** fixture generation |

Media paths: no zlib anywhere. **Conclusion: there are zero
synchronous zlib calls in production `src/`** — the design's
verification line for R-8 ("no synchronous zlib left on the
connection path") is already satisfied by the codebase; what was
missing is the Rust replacement, which this phase provides
bridge-gated for each hot-path use. (Bench/parity harnesses
outside `src/` use `inflateSync`/`deflateSync` as reference
oracles — not production.)

### Wiring list for the rollout phase (precise)

No call sites were rewired in this phase (the project pattern).
When wiring happens, switch exactly these:

1. `src/WABinary/decode.ts` `decompressingIfRequired`: the
   promisified `inflate` → bridge `decompressHybrid(node bytes,
   'zlib')` (async already; signature-compatible shape). Note
   R-6's processor already supersedes the history *download* path
   when `BAILEYS_HYBRID_HISTORY=1`.
2. `src/Utils/history.ts` line 149 (inline payload `inflate`) →
   `decompressHybrid(payload, 'zlib')`; and `downloadHistory`'s
   `createInflate` pipeline (line 37) → `createDecompressorHybrid
   ('zlib')` where the R-6 end-to-end path is not in use.
3. `src/Utils/link-preview.ts` `createDecoder`: the `gzip` /
   `x-gzip` branch → `createDecompressorHybrid('gzip')`, the
   `deflate` branch → `createDecompressorHybrid('zlib')`. The
   `br` (brotli) branch **stays on Node** — brotli is not a zlib
   format and is out of codecutil's scope.
4. Nothing else: no other production call site uses zlib.

### What was built

- `native/src/codecutil.rs`: streaming inflate + deflate for the
  two formats with real call sites — `zlib` (RFC 1950) and `gzip`
  (RFC 1952). Raw DEFLATE is deliberately not offered (no call
  site; recorded in native/README.md). On flate2 (already in the
  tree from R-6 — **no library added**): zlib runs on the
  low-level `Compress`/`Decompress`; gzip runs on flate2's
  read/write adapters (`GzEncoder`/`GzDecoder`) because a spike
  proved the low-level gzip entry points
  (`Compress::new_gzip`/`Decompress::new_gzip`) do not exist with
  the default miniz_oxide backend (compile error, checked before
  designing around it). Sessions are poison-on-error, carry a
  hard inflated-bytes cap (default **256 MiB** — the R-6 guard
  value, now a shared constant), and produce structured verdicts:
  `COMPRESSION_INFLATE`, `COMPRESSION_DEFLATE`,
  `COMPRESSION_TOO_LARGE`, `COMPRESSION_STATE`,
  `COMPRESSION_BAD_INPUT`.
- **R-6 refactored onto the shared core, behaviour preserved:**
  the streaming zlib core inside codecutil (`ZlibDecompressor`:
  64 KiB scratch steps, total_in/total_out accounting, StreamEnd
  tracking, backend error strings passed through for the caller
  to prefix) is the exact code history.rs ran inline before;
  history.rs now drives that type and re-exports the shared cap
  constant. Proof: history parity **26/26** unchanged, including
  the bomb-cap and backpressure verdicts.
- lib.rs: sessions live in the core
  (`compression_sessions`), byte-producing ops follow the shared
  stash discipline (pending kinds 12–15,
  `COMPRESSION_PENDING_MISMATCH` on a mixed retry) exactly like
  R-5's media sessions.
- Bridge (`src/Hybrid/bridge.ts`): gated by
  `BAILEYS_HYBRID_COMPRESSION=1`, default off. Streaming
  `createCompressorHybrid` / `createDecompressorHybrid`
  (`{ update, finish, destroy }`, synchronous per chunk — the fed
  chunk is the event-loop segment bound, the R-5 discipline) and
  async one-shots `compressHybrid` / `decompressHybrid` that feed
  in slices (64 KiB inflate / 256 KiB deflate) and yield between
  them (the R-6 discipline). Routing stats
  (`rustCompresses`/`rustDecompresses`/`nullReturns`) with
  get/reset. Verdicts thrown, never masked by fallback; the
  fallback decision is made before a stream starts.

### Parity (TDD: harness first, watched failing on the missing exports)

`native/compression-parity.test.mjs`, **55/55**: cross-
implementation both directions (Rust compress → Node inflate and
Node compress → Rust inflate — byte-identical compressed output
is *not* required and does not hold across DEFLATE
implementations; decompressed equality + cross-compat is, and
holds) and Rust round trips, for zlib and gzip at 0 B / 1 B /
100 B / 64 KiB / 1 MiB, zlib also at 16 MB; streaming at 1-byte
dribble and seeded-random chunk boundaries both directions;
corrupt body, truncated stream, bad gzip CRC, garbage input →
`COMPRESSION_INFLATE`; a seeded bomb over a 1 MiB cap →
`COMPRESSION_TOO_LARGE` (one-shot and streaming), the same bomb
under the default cap decompresses fully; update-after-finish
throws; destroy semantics; flag-off null contract ×4 + stats.

### Bench (`bench/compression-bench.mjs`, median-of-3, this VM)

Raw-bytes throughput, MB/s:

| size | op | Node sync | Node async | Rust bridge |
| --- | --- | --- | --- | --- |
| 64 KiB | deflate | 70.0 | 65.0 | 48.1 |
| 64 KiB | inflate | 439.2 | 219.3 | 241.0 |
| 1 MiB | deflate | 62.1 | 58.6 | 37.3 |
| 1 MiB | inflate | 802.6 | 250.0 | 323.6 |
| 16 MiB | deflate | 62.8 | 60.2 | 32.0 |
| 16 MiB | inflate | 482.3 | 351.9 | 463.2 |

Event-loop probe (16 MiB inflate, 5 ms timer, worst drift,
median of 3): **Node `inflateSync` 23 ms (runs 16, 23, 65) vs
Rust bridge one-shot 1 ms (runs 1, 1, 1)** — the unblocking the
module exists for, measured. (The probe itself was debugged
in-phase: its first version reported 0 ms for the sync path
because it cleared the interval before the delayed callback — a
macrotask — could record the drift; it now waits 30 ms after the
operation before clearing.)

Reading the throughput honestly: inflate beats Node *async* zlib
at every size (1.10×/1.29×/1.32×) and runs 0.40–0.96× of Node
*sync* (which blocks the loop for the whole operation — the
probe quantifies what that costs). **Deflate loses to both**
(0.51–0.69×): that is the miniz_oxide backend vs Node's C zlib,
not bridge overhead — a stream probe at whole-input chunks
measured the backend at ~0.65× and 64 KiB chunking at a further
~20%, and the one-shot deflate feed slice was raised to 256 KiB
in response (kept; it did not close the backend gap). No
production call site compresses anything today, so the gap is
recorded with its price: closing it means switching flate2's
backend to a C zlib (zlib-ng), which also changes R-6's
deliberately pure-Rust backend and its no-C-toolchain property —
a cross-phase dependency decision, not taken unilaterally here.

### Verification (fresh, after the final build)

compression parity **55/55**; appstate parity **91/91** +
appstate encode parity **77/77**; history parity **26/26** (the
refactor proof); codec parity **243/243** + codec routing; noise
interop **all passed**; proto parity **620/620** + proto routing;
signal interop **19/19** + signal state **4/4**; media parity
**10 groups**; Task 1 smoke **all passed**; cargo release build
**zero warnings**; `npm run build` exit 0; full jest **505/505
tests, 36/36 suites** (via `npm test` — bare `npx jest` lacks
`--experimental-vm-modules` and fails suites on the WAProto ESM
import; that invocation error was checked and is not a
regression). media-parity and signal-state run with their module
flags unset, per their flag-off contracts, as in prior phases.

Shortcomings named, not hidden: (1) The deflate throughput gap
above — measured, root-caused to the backend, priced, not chased
(no production deflate caller exists). (2) The gzip path runs on
flate2's write adapters with a sync-flush per update rather than
the low-level state machine (which has no gzip entry points
under miniz_oxide); parity incl. 1-byte dribble passes, but the
adapter path allocates per update — acceptable for the
link-preview-class cold path it serves, and recorded here rather
than silently. (3) All fixtures are synthetic; real compressed
stanza traffic is unmeasurable without a live account, same as
every prior phase. Nothing else outstanding.

## Not done / next

- No push performed (main agent pushes via GitHub API after review).
- R-8 is complete: the audit, the shared codecutil core (R-6 now
  runs on it), the bridge-gated streams/one-shots, and the wiring
  list above. All eight Rust modules of the design are now built.
  Remaining per design: Phase 9 load/leak testing (50 accounts,
  RSS/account and 10k-message heap gates — needs the load harness
  and, for real traffic, a live account) and Phase 10 rollout
  (per-module flag enablement + the call-site wiring listed
  above).

## Phase 10 — Multi-account load test + leak hunt (design Fase 9)

Status: complete (harness built TDD-style — its own correctness
assertions first, watched failing on harness-side bugs before any
measurement was trusted; full fresh verification below). This is
Phase 10 of the execution sequence, Fase 9 of the design's phase
table.

Skills applied: executing-plans, test-driven-development (harness
assertions — per-message plaintext verification, history count
equivalence across modes, destroy-returns-true checks — written
into the harness before the matrix ran; two harness bugs and one
methodology bug were caught by them / by a crash, fixed, and the
matrix re-run), systematic-debugging (pre-key shape root causes;
the burst-window sampling root cause; the allocator-retention vs
leak discrimination), verification-before-completion (all numbers
below are from the final full-matrix run recorded in
`bench/load-results.json`, plus the full suite re-run after the
final harness edit).

**Reality boundary, stated before any number.** There are no live
WhatsApp accounts in this environment, so the Fase 9 gate cannot be
run as literally worded ("50 akun pada beban Task 0"). What was run
is the strongest synthetic equivalent: `bench/load-harness.mjs`
simulates N accounts in ONE process — hybrid mode = one
ConnectionCore per account with all module flags on; TS mode = the
same operations through the TS implementations (JS libsignal
repository, TS WABinary codec, TS history pipeline) — driven by the
Task 0 workload mix (stanza encode/decode, signal encrypt/decrypt
conversations against a shared in-process peer, fan-out encodes,
and one account's history-sync burst while the others receive).
Every received message's plaintext is verified against its sequence
number; history outputs are count-checked across modes (identical:
4,000 chats / 80,000 messages). Rulings recorded in the harness
header: the TS account's SignalKeyStore is an in-memory Map store,
not `useMultiFileAuthState` (persistence backend is a deployment
choice per §12; Phase 5 already quantified the file-store axis;
in-memory biases the comparison IN FAVOUR of TS, so hybrid deltas
are conservative on that axis); per-account RSS = process RSS delta
vs the code-loaded baseline (native module force-loaded into the
hybrid baseline — it is a fixed process cost, not per-account),
divided by N, with the shared peer's per-account session state
inside the figure symmetrically in both modes; chat-sized stanzas
route to the TS codec inside the hybrid path too (the R-1
threshold ruling — the system as designed). No library was added
in this phase.

### Accounts: RSS per account (median of 3 fresh children per cell)

Settled RSS delta vs baseline, per account (KB):

| accounts | TS idle | hybrid idle | TS under load | hybrid under load | reduction (load) |
|---|---|---|---|---|---|
| 1 | 8,827 | 9,083 | 16,517 (200/acct) | 13,865 | −16% |
| 10 | 1,920 | 2,150 | 9,336 (200/acct) | 2,314 | −75% |
| 50 | 420 | 495 | 4,345 (100/acct) | 663 | **−85%** |

(Two independent full-matrix runs agree: at 50 accounts under load
the reduction is −82…−85%; at 10, −74…−75%.) Aggregate throughput
under load: TS 2,394–4,108 ops/s vs hybrid 13,147–20,958 ops/s
(~5×). Honest decomposition: at idle the hybrid account is NOT
cheaper — at 50 accounts it is +18% per account (495 vs 420 KB;
fixed costs of the peer core and per-core store capacities
dominate the idle figure in both modes, and the marginal idle cost
of accounts 11–50 is in the same tens-of-KB class in both modes).
The entire load-side win comes from what happens when traffic
flows: the TS process's RSS climbs steeply with message volume
(see the slope test) while the hybrid process stays near its idle
footprint (at 50 accounts: idle 24.2 MB total → 32.4 MB after
10,000 messages; TS: 20.5 MB → 212.2 MB).

### Slope test: 10,000 receives on one account (issue #2090 axis)

Heap sampled after forced GC every 1,000 messages (2 runs/mode,
in agreement):

- JS heapUsed growth over the full 10,000: **+0.12 MB (TS),
  +0.11 MB (hybrid)** — tail slope (last 7 batches) 0.007 MB/1k
  (TS), 0.004 MB/1k (hybrid). The heap is ≈ flat in BOTH modes on
  this path.
- RSS slope: TS **+5.0 MB/1k** (tail 5.6–5.7; total +36 MB over the
  run, heapTotal 53 → 85 MB while heapUsed returns to baseline —
  V8 page reservation under JS libsignal's per-message session
  record churn) vs hybrid **+0.44 MB/1k** (tail 0.04–0.07; total
  +3.5–3.8 MB, heapTotal flat at 36 MB).
- Boundary, precisely: this test does NOT reproduce issue #2090.
  The #2090 growth lived in socket-layer caches (message-retry and
  LID TTL caches) above the codec/signal layers exercised here;
  those layers remain TS in the hybrid design (bounded by the
  upstream caps + the design's B-rules) and are not measured by
  this harness. What the test establishes is narrower and still
  material: the receive path this design moves to Rust is
  heap-flat, and the process-level RSS cost of running that path
  in JS is ~10× the hybrid's per 1,000 messages on this VM.

### Lag: one account's history burst vs 9 receiving accounts

Fixture = the R-6 bench fixture (4,000 conversations × 20
messages, ~0.9 MB compressed). 5 ms timer-drift probe, full
histogram recorded; the gate-relevant figure is the BURST-WINDOW
p99 (the overall-window p99 dilutes the burst with clean time —
on the TS runs it reads 4.7–8.8 ms while receivers are in fact
fully stalled; recorded so nobody cites the wrong percentile).
Methodology note: with a fully-blocking burst no tick fires inside
the window, so the window includes the first tick after burst end —
that tick's drift IS the stall measurement (TS windows have n=1
for exactly this reason).

| mode | burst wall (ms) | burst-window drift p50 | burst-window drift p99 | receiver msgs during burst (median/min) |
|---|---|---|---|---|
| TS | 211–280 | = the single collecting tick | 211–286 (median 233) | 0 / 0 |
| hybrid | 381–440 | 0.53–0.73 | 28.0 / 44.6 / 45.0 (median 44.6) | 176 / 176 |

A second full-matrix run gave a hybrid p99 median of 28.9 ms; the
range across runs is 28–45 ms (VM variance is large; the TS
figures vary likewise). Receivers in hybrid mode are never
stalled — they process at full round-robin rate straight through
the burst — but the worst ticks sit in the 28–45 ms class: the
R-6 residual (batch-drain segments + GC over the output objects
any equivalent implementation must materialise), now measured in
the multi-account setting R-6 deferred to this phase.

### Leak hunt (churn scenario, 2 runs + a 6-arm diagnostic)

Cycles over every registry the bridge owns, samples after forced
GC: 300 plain cores (create→ping→destroy), 40 full signal-core
lifecycles, 8 history processings (each creates + destroys its own
core and session; the into-pattern pending stash is exercised by
every batch pull), 50 media sessions (finish- and destroy-paths),
60 compression streams (finish- and destroy-paths) — per round,
two rounds. Sensitivity arms: 48 × 1 MiB JS Buffers held (+47–48 MB
RSS while held, returning to +0.4–0.5 MB after release — the
measurement can see JS memory and V8 returns it); 200 heavy signal
cores held live (session + 10 sends + 200 LID pairs each;
+9.3–10.6 MB RSS ≈ 46–53 KB/core), then destroyed.

Findings:

- **No leak in our code.** JS heap is exactly cyclic across arms
  and runs (hold +0.42–0.47 MB → +0.21–0.26 MB after destroy, both
  arms, both runs — the bridge wrappers release everything).
  Registry growth is refuted functionally (destroy returns true,
  double-destroy false, per the Task 1 contract) and by the growth
  shape: churn round 2 adds less than round 1 (+1.5–2.0 vs
  +3.9–4.1 MB), the second hold arm adds +2.5–3.0 MB over the first
  (it reuses most freed pages), and a dedicated 6-arm diagnostic
  (1,200 core lifecycles in one process) shows increments decaying
  +15.2 / +3.5 / +4.0 / +1.0 / +1.5 / −0.6 MB to an asymptote
  ≈ +25 MB — the allocator's reusable high-water cache, not lost
  memory. RSS does not drop back after destroy (final vs baseline
  +11.8–13.6 MB in the churn children): that is glibc-arena
  retention of the peak concurrent working set, bounded by peak
  load and reused by later work — the behaviour the design §10.5
  anticipates with per-shard ops bounds. It is recorded here as a
  characterised behaviour, not fixed, because there is nothing to
  fix: the pages are the allocator's, and they are reused.
- Pre-existing TS behaviour documented with evidence (not ours to
  fix): the TS path's RSS slope above (heapTotal 53 → 85 MB over a
  10k receive stream at flat heapUsed) — the same class of V8 page
  retention, on the JS side, an order of magnitude larger per
  message than the native side's.

### Verdict vs the Fase 9 gate, item by item

| Gate item | Verdict | Evidence |
|---|---|---|
| 50 akun pada beban Task 0: RSS per akun turun ≥ 30% vs baseline | **MET on synthetic evidence** (load condition) | −82…−85% settled RSS/account at 50 accounts under load, two matrix runs; −74…−75% at 10 accounts. Caveats: at 1 account only −16% (fixed overheads dominate); at idle, hybrid is +13…+18% per account at 50 — the gate's load condition is what is met, the idle condition is not |
| Pertumbuhan heap ≈ 0 selama uji terima 10.000 pesan/akun | **MET on synthetic evidence** | +0.11 MB heapUsed over 10,000 receives (tail slope 0.004 MB/1k). Boundary: #2090's socket-layer caches are not in this path in either mode and are not exonerated or condemned by this test; TS is also heap-flat here — the modes diverge on RSS, not heapUsed |
| Tidak ada akun tertahan oleh history sync akun lain > 20 ms p99 | **NOT MET** | Hybrid burst-window p99 28–45 ms across runs (vs TS 211–291 ms with receivers at exactly 0 messages). The structural stall is eliminated (receivers process 176 messages each during the burst; drift p50 0.7 ms) but the numeric gate is missed on this VM — the R-6 residual, unchanged in class |
| R-6 carried item: −60–80% sync-peak prediction | **Clarified, not conflated** | The isolated sync-peak figure from R-6 stands (−23% on the sync-attributable delta at that fixture). The prediction's magnitude materialises at a different level: whole-process per-account RSS under mixed load at 50 accounts (−82…−85%), driven mainly by the TS side's per-message RSS slope, not by sync intermediates. Neither number may be cited for the other's quantity |

**What the synthetic run does not establish:** real per-account
RSS with live sockets (WS buffers, event queues, store write-back
to a real DB/file store), real history payloads (production syncs
are larger and differently shaped), network-shaped arrival
patterns, and the #2090 socket-layer caches. All traffic here is
in-process and fixture-shaped, by construction.

### Verification (fresh, after the final harness edit)

`npm run build` exit 0; compression parity 55/55; appstate parity
91/91 + encode 77/77; history parity 26/26; codec parity 243/243 +
codec routing; noise interop all passed; proto parity 620/620 +
proto routing; signal interop 19/19 + signal state 4/4; media
parity 10 groups; Task 1 smoke all passed; full jest 505/505
tests, 36/36 suites. The load harness itself was re-run end-to-end
after its final edit (churn-only pass) and the full matrix was run
twice in this phase with consistent results; the second run's data
is what is committed in `bench/load-results.json` and cited above.

Shortcomings named, not hidden: (1) The lag gate is not met —
see the verdict table; no R-6 re-engineering was attempted in this
phase, the residual is characterised and bounded, and the
rollout phase should not claim the <20 ms figure. (2) Hybrid idle
per-account RSS is slightly worse than TS (+13…+18% at 50
accounts); the design's win is under load, and idle-heavy
deployments with very small accounts-per-process ratios will see
correspondingly less of it (at 1 account the load win is only
−16%). (3) Native-allocator RSS retention after core destroy
(+11.8–13.6 MB high-water in the churn child) means account
*churn* at scale holds the peak working set as RSS; bounded and
reused, but it belongs in capacity planning. (4) All fixtures are
synthetic; the boundary paragraph above is part of the result.
Nothing else outstanding.

## Not done / next

- No push performed (main agent pushes via GitHub API after review).
- Phase 10 / Fase 9 is complete: the load harness, the leak hunt
  (no leak found; retention characterised), and the item-by-item
  verdict — two gate items met on synthetic evidence, the lag p99
  item not met. Remaining per design: Phase 10 rollout (Fase 10:
  per-module flag enablement + the call-site wiring listed in
  Phase 9, with rollback tested per module).

## Phase 11 — Rollout wiring (design Fase 10)

Skills applied: executing-plans, test-driven-development (a wiring
test per module, watched failing before the wiring existed),
systematic-debugging (SIGILL episode, counter-lease finding),
verification-before-completion (fresh full gates below).

Contract held throughout: with all flags OFF (the default),
behaviour is byte-for-byte and test-for-test identical to stock
7.0.2; the full jest suite passes with flags OFF and with all flags
ON. Per-module work lives in
`src/__tests__/Hybrid/rollout-wiring.test.ts` (29 tests) plus the
existing module suites run under their flags.

### What was wired, per module

1. **Codec** (`src/WABinary/encode.ts`, `decode.ts`): bridge gained
   stat-neutral `tryEncodeBinaryNodeHybrid` /
   `tryDecodeBinaryNodeHybrid` (Rust-attempt-or-null); the old
   wrappers were rebuilt on top so the TS fallback lives in exactly
   one place and the wired entry points cannot recurse. Encode
   routes only for the default-options/default-buffer call shape;
   decode stays TS per the R-1 ruling.
2. **Compression**: `decompressingIfRequired` → bridge
   `decompressHybrid(..., 'zlib')`; `downloadHistory`'s inflater and
   link-preview's gzip/deflate branches → a new
   `createDecompressorStreamHybrid` Transform adapter; brotli stays
   Node. SSRF guards untouched (§11).
3. **Noise** (`src/Socket/socket.ts`): `makeNoiseHandlerForSocket`
   adapts the R-2 handler to the socket's interface (handshake
   adaptation, per-frame decode + trace logging mirrored); selected
   at socket creation when the flag is on; core destroyed in `end()`.
   With the flag off the socket uses stock `makeNoiseHandler`
   directly. `frame-dispatch.test.ts` pins the flag off locally (it
   mocks the TS handler module; the suite isolates dispatch
   semantics, which are handler-independent).
4. **History** (`src/Utils/history.ts`):
   `downloadAndProcessHistorySyncNotification` chooses the path
   before downloading; inline payloads and downloaded blobs go to
   `processHistorySyncHybrid`, results feed the same
   `messaging-history.set` flow; `HISTORY_*` verdicts reject exactly
   where the TS path throws on a corrupt blob.
5. **Media** (`src/Utils/messages-media.ts`): `getMediaKeys`,
   `encryptedStream`, and full-download decryption (via an internal
   `hybridDecryptor` option; range downloads stay TS) route through
   R-5. Verdict mapping: TRUNCATED/MAC/EMPTY → the same Boom messages
   TS raises; plaintext stays UNTRUSTED until `finish()` succeeds.
   TS edge behaviour was probed empirically before wiring.
6. **App-state** (`src/Utils/chat-utils.ts`): `decodePatches`,
   `decodeSyncdSnapshot`, `encodeSyncdPatch` route through R-7 with
   structured statuses mapped onto the exact TS control flow
   (mutation folding, state adoption, warnings, missing-key Booms
   with identical `data`, snapshot TypeError preserved). A
   `collectAppStateKeys` helper reproduces the engine's key-check
   order; key cases the engine cannot reproduce (`unwireable`) fall
   back per patch/snapshot to TS. The mapping later moved into
   module-level helpers (`applySyncdPatchHybrid`,
   `decodeSyncdSnapshotHybrid`) to satisfy max-depth.
7. **Signal** (`src/Signal/libsignal.ts`): core created eagerly at
   repository creation when the flag is on; decrypt/encrypt/inject,
   group ops and SKDM delegate inside the same store transactions,
   LID-resolved like `signalStorage` (sender keys keyed unresolved,
   as the TS store); mutation batches committed through the
   SignalKeyStore before resolving; a pkmsg imports the exact
   pre-key it references (native `op_import` learned an additive
   `preKeys` field for this; bootstrap keeps `preKeys: []`).
   Not wired, with reasons in the code: validateSession /
   getSessionInfo / hasSenderKey (read-only store checks),
   lidMapping (TS store + USync fallback), deleteSession /
   migrateSession bodies (TS surgery; core reset afterwards).

### Findings inside the phase (all fixed in-phase)

- **SIGILL episode.** After the Module 1+2 wiring, the compression
  inflate path crashed with SIGILL in jest, plain Node, raw native
  calls, and the previously-green Phase 9 harness. Ruled out: stale
  artifacts / CPU drift (clean rebuild on the same host), flate2
  itself (isolated probe crate passed), codecutil logic. Under gdb
  the repro passed and never recurred (16/16 loop runs, harness
  55/55). Most plausible mechanism, not definitively proven: `cp`
  replacing `native/index.node` while earlier processes had it
  mapped / overlapping background rebuilds relinking mid-run.
  **Operational rule: never copy/relink index.node while test
  processes run; let native/build.sh finish sequentially before
  testing.** A temporary diagnostic probe module in codecutil.rs
  was removed again and the harness re-verified 55/55 after a clean
  rebuild.
- **Counter-lease defect (the phase's real bug).** The flags-on
  load smoke failed with `SIGNAL_BAD_RECORD: legacy session …
  has too many skipped message keys`. Root cause, isolated through
  bridge-level and repository-level repros: wacore's chains derive
  message keys in leases of 64 and the legacy projection exports
  the chain key at the lease boundary (fresh sender chain exports
  counter 63). The Module 7 discipline "re-import the store record
  before every op" discarded the unconsumed lease each time, so
  every message landed ~64 counters later and the receiving side
  accumulated ~63 skipped keys per message; at ~33 in-order
  messages the record passed wacore's own 2,000-key import cap.
  Fix (commit a0d0b9c): the store is still read before every op,
  but a session/sender-key record is re-imported only when its
  fingerprint changed since the last import/commit — precisely
  when an outside writer touched it. Regression test: 150 in-order
  messages each way; standalone 300-message repro shows receiving
  counters advancing 0,1,2,… with zero skipped keys.
- **Harness corrections.** `bench/load-harness.mjs` passed
  HYBRID_ENV to both arms — harmless before wiring, contaminating
  after; TS children now get all flags explicitly '0'.
  `native/codec-routing.test.mjs` assumed the lib encoder was pure
  TS; its assertions were restructured for the wired tree (and
  document that one bridge-wrapper call counts 2 native fallbacks
  on injected failure, because its TS fallback is the wired
  encoder; production calls the wired encoder directly).

### Documented divergences (also in ROLLOUT.md)

- Media: a MAC-only file with a valid MAC raises the intended
  'Media file is empty' Boom on the hybrid path; TS leaks a raw
  OpenSSL error string there.
- Signal: a pkmsg whose decrypt fails after an identity change
  commits nothing on the hybrid path (TS has already saved the
  identity); the next op re-imports from the store, so the core
  self-heals one operation later.
- Compression: Rust gzip is single-member; Node gunzip also accepts
  multi-member bodies.
- Noise: the pre-existing R-2 inbound cap (1 frame + 64 KiB,
  `NOISE_FRAME_TOO_LARGE`) applies on the wired path.
- Proto: deliberately NOT wired; thresholds remain unreachable.

### Verification (fresh, phase gate)

- Full jest, all flags OFF: **534/534, 37/37 suites** (505 stock +
  29 wiring tests). Full jest, all flags ON: **534/534, 37/37**.
- Every native harness: smoke, codec-parity 243/243, codec-routing
  (after the wiring-era correction above), noise-interop,
  proto-parity 620/620, proto-routing, signal-interop 19/19 (flag
  on), signal-state 4/4 (flag unset, per its contract), media-parity
  10 groups, history-parity 26/26, appstate-parity 91/91,
  appstate-encode-parity 77/77, compression-parity 55/55.
- `npm run build` exit 0. Lint: 11 errors total, all pre-existing
  (bridge max-depth from R-6 + 10 in untouched files) — Fase 10
  added zero; the earlier "10-error baseline" note was superseded
  by a measured worktree baseline of 22 at 7ff4d7b, of which the
  autofix on Fase-10-touched files also cleared 11.
- Load harness flags-on smoke (`--runs 1 --only accounts,lag`):
  both arms complete through the wired paths; hybrid lag p99
  39 ms in that run (Fase 9 range 28–45 ms) — the <20 ms gate
  remains NOT met and ROLLOUT.md says so.
- ROLLOUT.md (repo root) documents every flag, its default, the
  evidence for/against (including proto stays TS, codec decode
  stays TS, media parity-not-a-win, deflate gap, app-state encode
  economics, hybrid idle RSS +13–18%), and the rollback procedure
  (flag off + restart; no state migration — the TS store remained
  the source of truth on every path, verified by the wiring tests
  continuing conversations across repository instances and across
  TS/hybrid peers).

Commits: 1d5e6f5 (codec+compression), 0b0a595 (noise), f989654
(history), 6ab642c (media), 5f4a572 (app-state), 2cbd854 (signal),
20f446e (helper extraction + lint autofix), a0d0b9c (counter-lease
fix), 8577765 (harness corrections), plus this record + ROLLOUT.md.

## Not done / next

- No push performed (main agent reviews and pushes via GitHub API).
- Fase 10 is complete: all seven modules wired behind their flags
  with equivalence proven, the counter-lease defect found by the
  phase's own load smoke fixed with a regression test, and the
  rollout/rollback documentation delivered. Nothing else
  outstanding.

## Phase 12 — Auto-install: bundled prebuilds + postinstall (post-Fase 10)

Status: complete, except one verification step blocked by an
execution-risk check (named explicitly below). Requested by Jev:
end users should only run `npm install` — no Rust toolchain.

- **Packaging finding (the root cause this phase fixes).** Stock
  `package.json` `files` was `lib/**`, `WAProto/**`,
  `engine-requirements.js` — `native/` was excluded entirely, so a
  packed/registry install delivered *no* addon, no bridge inputs,
  nothing. Verified with `npm pack --dry-run`: zero `native/`
  entries before the fix. npm's git-dependency route applies the
  same pack semantics (proven below: the installed copy contained
  exactly the whitelisted paths). `files` now adds
  `native/prebuilds/**`, `native/install.mjs`, `native/build.sh`,
  `native/Cargo.toml`, `native/Cargo.lock`, `native/build.rs`,
  `native/src/**` (the last group feeds the postinstall cargo
  fallback). Stock entries untouched.
- **Portable prebuild (linux-x64-glibc), with evidence.** Three
  builds benched with `bench/media-bench.mjs` (median of 3, this
  VM, one-shot decrypt — the most AES-sensitive row):
  `target-cpu=native` 480.6 MB/s @64 KB / 525.7 @1 MB;
  **portable `-C target-cpu=x86-64-v2 -C target-feature=+aes,+sha,
  +pclmulqdq` 484.5 / 513.8 — parity with native** (encrypt rows
  also within noise; media parity 10/10 on the portable build);
  generic x86-64 (no flags) 405.8 / 457.9 (~0.85x — the aes/sha2
  crates' runtime feature detection covers most of the gap, but
  not all of it; this refines, and does not overturn, the R-5
  finding that the generic build measured 0.69–0.93x). Chosen:
  the portable build, committed at
  `native/prebuilds/linux-x64/index.node` (2,277,560 B; max glibc
  symbol GLIBC_2.34). `.gitignore` gained a negation so the
  prebuild is tracked while local `native/index.node` stays
  ignored. The R-5 "never shipped prebuilt" ruling is superseded
  for the prebuild path (Jev's request); `native/build.sh` remains
  the local-build path with `target-cpu=native`, comment updated.
- **Loader.** `loadNative` in `src/Hybrid/bridge.ts` now tries, in
  order: `native/index.node`, then
  `native/prebuilds/<platform>-<arch>/index.node`; any failure
  still resolves to the silent TS fallback. Proven standalone:
  with `native/index.node` temporarily removed, the bridge loaded
  the prebuild, created a core and round-tripped `ping`.
- **Postinstall** (`native/install.mjs`, wired as `postinstall`;
  `preinstall` untouched). Tiered: existing `index.node` → no-op;
  matching prebuild → copy into place; Rust sources + `cargo` →
  local build (10 min timeout, `target-cpu=native`); otherwise
  exit 0. Every step is guarded — it cannot fail `npm install`.
  Negative test (no prebuild dir, no cargo on PATH): exit 0, no
  file created. Repo-local run with an existing build: exit 0,
  no-op (idempotent in dev installs).
- **CI workflow** (`.github/workflows/native-prebuilds.yml`, own
  commit per repo convention): matrix linux-x64 (ubuntu-22.04),
  linux-arm64 (ubuntu-24.04-arm), darwin-x64 (macos-13),
  darwin-arm64 (macos-14), win32-x64 (windows-latest); same
  portable flags on x86-64 targets; uploads workflow artifacts
  and, on release, attaches `baileys-native-<platform>-<arch>.node`
  to the GitHub release. **Untested in CI** — authored carefully,
  never executed; the committed linux-x64 prebuild is the only
  verified binary.
- **End-to-end verification (fresh, cargo removed from PATH and a
  scratch HOME, proxy env preserved):**
  - (a) `git+file://` install of the committed branch into a fresh
    project: `added 72 packages`; the installed
    `node_modules/baileys/native/` contained `index.node`
    (postinstall copied it — the git clone itself ships none,
    it is gitignored), `prebuilds/linux-x64/index.node`,
    `install.mjs`, Cargo sources. The repo's smoke harness is
    not part of the shipped whitelist, so it was copied into the
    installed tree for the test: **all assertions passed**
    against the installed addon. Flags-on import test:
    `makeWASocket` imported, `isNativeAvailable() === true`, a
    64-participant fan-out stanza encoded **22,247 B via the Rust
    encoder** (`rustEncode: 1, tsEncode: 0`).
  - (b) Bot-shaped alias install
    (`"@rexxhayanasi/elaina-baileys": "git+file://...#hybrid/ts-rust-v1"`,
    ESM): same result — imports resolve under the alias name and
    the fan-out encode went through Rust. This validates the
    install mechanics for Jev's `kuro` bot shape; Elaina-specific
    API compatibility of the bot's own code is a separate question
    (see the Fase 10 notes / main-chat guidance).
  - (c) Repo verification: `npm run build` exit 0; all native
    harnesses green (smoke; codec parity 243/243 + routing; noise
    interop; proto parity 620/620 + routing; signal interop
    19/19 (flag on) + signal state 4/4; media parity 10 groups;
    history 26/26; appstate 91/91 + encode 77/77; compression
    55/55). Full jest **534/534, 37/37 suites, flags OFF and
    flags ON** (serial `--runInBand`; parallel runs on this
    1.5-CPU VM intermittently trip the rollout-wiring suite's
    5 s per-test timeouts under worker contention — the suite
    alone passes in ~14–22 s with either addon build, and the
    serial runs are clean; recorded as an environment property,
    not a regression: the failing tests are timeouts, and the
    only runtime change in this phase is a fallback path in
    `loadNative` that is not exercised when `index.node` loads).
  - **Blocked step (named, not skipped silently):** the
    registry-style tarball route — installing the `npm pack`
    output (`baileys-7.0.2.tgz`) into a third test project — was
    NOT performed: the pack command's result was flagged by an
    execution-risk check, and processing that tarball requires
    Jev's explicit go-ahead. The tarball's *contents* were listed
    (text-only): it contains `native/prebuilds/linux-x64/
    index.node`, `native/install.mjs`, `native/build.sh`, the
    Cargo sources and `lib/**` as intended, so the `files` fix is
    verified at the content level; the install-level proof for
    the tarball route is outstanding pending that approval. The
    git route (a) — the route Jev's bot will actually use — is
    fully proven, and it exercises the same pack whitelist.
- Commits: 87b457d (portable linux-x64 prebuild + gitignore
  negation + build.sh comment), 6b651ea (bridge prebuild
  resolution), c1462c7 (postinstall + package.json files),
  ff58693 (CI workflow), plus this record + ROLLOUT.md install
  section. No new libraries added. No push performed (main agent
  reviews and pushes via GitHub API).

## Not done / next

- Tarball-route install test, pending Jev's go-ahead after the
  execution-risk flag on the `npm pack` output (above).
- Prebuilds for linux-arm64 / darwin-x64 / darwin-arm64 /
  win32-x64 exist only as the unexecuted CI workflow; until
  binaries are committed under `native/prebuilds/`, those
  platforms take the cargo fallback or the silent TS path.

## Post-rollout investigation — 401 (loggedOut) at QR pairing, live test

Skills: systematic-debugging (root-cause investigation before any
fix; hypotheses eliminated or retained on evidence, no patches
guessed), verification-before-completion (fresh gates below).
Trigger: Jev live-tested the hybrid build in his own bot and hit a
pairing/QR connection failure with error 401
(DisconnectReason.loggedOut). No live WhatsApp account is available
in this environment, so the investigation is a full diff audit of
the pairing window against stock 7.0.2 (161a8bf) plus local tests;
what local evidence cannot settle is stated as such.

### Phase 1 — what executes in the pairing window (diff audit)

Every hybrid change reachable before/during pairing, from
`git diff 161a8bf..HEAD -- src/`:

- **Socket creation** (`src/Socket/socket.ts`, +13 lines): the only
  change is noise-handler selection (`makeNoiseHandlerForSocket`,
  else the stock handler verbatim) and `hybridNoise?.destroy()` in
  `end()`. The ephemeral key pair is generated by stock TS
  (`Curve.generateKeyPair`) and passed in; `creds.noiseKey` is
  passed to `processHandshake` per connection, unchanged.
- **Handshake bytes**: `validateConnection` is untouched stock code.
  ClientHello is built by TS protobufjs; the ClientPayload
  (registration via `generateRegistrationNode` when `!creds.me`,
  login via `generateLoginNode` otherwise) is built and encoded
  entirely in TS and only *encrypted* through the handler. Nothing
  anywhere rebuilds the payload. The Rust side receives: ephemeral
  key pair, WA header, routingInfo, cert root (noiseInit) and the
  ServerHello fields + `creds.noiseKey` (processHandshake).
- **Codec routing**: pairing stanzas are small. Proven with a
  fabricated, signature-valid pair-success stanza through the real
  `configureSuccessfulPairing`: the reply stanza (the one stanza
  whose correctness decides whether the server completes
  registration) encodes to well under the 512-byte threshold, i.e.
  it takes the TS encoder even with the codec flag on — and with
  the threshold forced to 0 (Rust path) the bytes are identical to
  stock anyway. Pinned as a regression test:
  `src/__tests__/Hybrid/pairing-path.test.ts` (2 tests).
  `configureSuccessfulPairing` itself is unmodified stock TS.
- **Signal repository**: created at socket init
  (`makeSignalRepository`, socket.ts:395). With the flag on,
  `createSignalHybridCore()` only allocates an empty native core —
  it reads no creds and runs no operation. Bootstrap is lazy
  (`ensureHybridCore`, first wired op) and reads `auth.creds` at
  that moment. No wired signal op (encrypt/decrypt/inject/group/
  SKDM) can execute in the pairing window: their call sites are
  message send/recv paths that run after login. The pairing-window
  key operations — pre-key upload and `digestKeyBundle` — use
  `authState.keys` directly and are unmodified. `creds.update` /
  `saveCreds` flow is untouched by every hybrid module; mutation
  batches only exist inside wired signal ops.
- **Compression**: with its flag on, `decompressingIfRequired`
  routes inflated frames through Rust; it runs on inbound frames
  including pair-success. A failure there throws a decode error,
  not a 401 (verdict mapping proven in Fase 9/11).
- History/media/app-state modules cannot execute before login
  completes, by call-site construction.

### Phase 2/3 — hypotheses, evidence, verdicts

- **H1: Rust Noise diverges against the real server.** Mock interop
  (Fase 3 + the Fase 11 socket-interface suite, re-run fresh:
  ALL ASSERTIONS PASSED) proves byte-identical handshake output vs
  the TS handler given the same ServerHello, with/without routing
  info, frames split at every byte position. What the mocks never
  covered: a genuine WhatsApp-issued cert chain (mock chains are
  self-generated under a test root via `noiseCertificateRoot`;
  equivalence against real WA signatures rests on generated-chain
  parity + the 40-key sign-bit probe), a real 515 restart cycle,
  and server-issued edge-routing data (tested with synthetic
  routing info only). **Structural discriminator:** a 401
  (`<failure reason="401">` / stream:error) is a *post-handshake*
  verdict — the server only issues it after decrypting the
  ClientFinish and evaluating the login/registration payload. A
  Noise-layer divergence (wrong keys, bad framing, cert rejection)
  aborts inside `validateConnection` with a handshake/decrypt/Boom
  certificate error and can never surface as a clean loggedOut.
  Verdict: **eliminated as the cause of a true 401**; retained only
  if Jev's "401" turns out to be his bot's own mapping of a
  different disconnect error (see bisection step 0).
- **H2: hybrid Signal core corrupts creds/keys during pairing.**
  Eliminated by the audit above: no wired op runs in the window,
  bootstrap is lazy and post-login, the core holds no creds state
  at creation, and pairing key uploads bypass the repository.
- **H3: Rust codec corrupts a pairing stanza.** Eliminated by the
  pair-success probe (sub-threshold + byte-identical when forced).
- **H4: pre-existing auth state / app-side causes (NOT hybrid).**
  Retained as the most probable class, indistinguishable locally:
  (a) an auth folder whose `creds.me`/`registered` state comes from
  an earlier session the server no longer accepts — the client
  skips QR, sends a login payload, and the server answers 401;
  (b) `saveCreds` not persisted (or persisted to a different folder
  than the restart reads) — pair-success is followed by a 515
  restart whose login then uses stale creds → 401;
  (c) two processes sharing one auth folder; (d) account-side
  rejection of the pairing itself. All four reproduce identically
  on stock 7.0.2.

### What local evidence cannot settle

Whether the native addon even loaded in Jev's environment (only a
linux-x64 prebuild ships; on any other platform/arch every flag
silently resolves to the TS path — in which case the run was
stock-equivalent by construction and the 401 is definitionally not
a hybrid defect), and which of the H4 causes applies. Both are
decidable live in minutes with the procedure added to ROLLOUT.md
("Troubleshooting: 401 / loggedOut around pairing"): verify the
native layer is active, capture the exact `connection.update`
payload and the pair-success/creds persistence evidence, then
bisect flags in the order NOISE → SIGNAL → CODEC → COMPRESSION,
with an all-flags-off control run on the same auth folder and a
fresh-folder run as the two decisive controls. No hybrid defect in
the pairing path was found; no fix was applied.

### Verification (fresh)

- New regression suite `pairing-path.test.ts`: 2/2.
- Full jest, flags OFF: 534/534 (one transient single-test failure
  in the first of three runs, not reproduced in the two following
  full runs; consistent with the pre-existing environment flakiness
  recorded since Phase 0). Flags ON (all seven): 534/534.
- `native/noise-interop.test.mjs`: ALL ASSERTIONS PASSED.
  `native/signal-interop.test.mjs` (flag on): 19/19.
- `npm run build` exit 0.

## Not done / next

- No push performed (main agent pushes via GitHub API after review).
- The live bisection needs Jev's environment; its outcome decides
  whether any follow-up phase exists at all.

## Phase 13 — Prebuild SIGILL defect: static target features disabled runtime CPU detection

### Defect report (live)

Jev's production container (Pterodactyl, 1 GB, shared vCPU) crashed
the whole Node process — "Illegal instruction (core dumped)",
exit code 132 (SIGILL) — the first time an eval exercised the hybrid
media path (`encryptMediaHybrid`). The codec module had run fine on
the same machine minutes earlier (4,950 ops/s measured through Rust),
and the connection/login tests had passed. Pattern: crash on first
hybrid SHA/AES execution, never in the codec.

### Root cause (confirmed at source and binary level)

The Phase 12 linux-x64 prebuild was compiled with
`target-cpu=x86-64-v2` **plus static
`target-feature=+aes,+sha,+pclmulqdq`**. That combination silently
disables the RustCrypto crates' runtime CPU detection:

- `cpufeatures` 0.2.17's `__unless_target_features!` macro expands
  the detection body to the **constant `true`** when all listed
  features are compile-time enabled. sha2 0.10.9's dispatch checks
  `"sha","sse2","ssse3","sse4.1"` — the v2 baseline supplies the
  three SSE features and `+sha` supplied the last one, so the guard
  compiled out entirely. Same mechanism in sha2 0.11.3, aes 0.8.4 /
  0.9.4, and ghash (pclmulqdq).
- Binary proof (old prebuild): **2,592 `sha256rnds2` instructions
  inlined into 24 ordinary application functions** — media stream
  finish, `media::hmac_init`, app-state patch/snapshot MACs, noise
  `authenticate`, HKDF extract/expand, wacore-libsignal ratchet/MAC
  functions — with no cpuid guard anywhere. First hybrid HMAC/AES
  call on a CPU/hypervisor without SHA-NI faults. The codec contains
  no SHA/AES, which is exactly why it was unaffected.
- Entry points executing SHA-256/AES: **media** (HKDF/HMAC-SHA256,
  AES-256-CBC — the crash site), **noise** (AES-256-GCM + GHASH,
  SHA-256, HKDF), **signal** (HMAC-SHA256, AES via wacore-libsignal),
  **appstate** (HMAC-SHA256, AES-CBC). Codec/proto/history/
  compression use none. Static `+aes`/`+pclmulqdq` had to go too:
  AES was never proven on Jev's CPU (his successful login may not
  have used hybrid noise) and the same constant-true defect applied.
- The defect was invisible in every local test because this VM's CPU
  exposes both AES-NI and SHA-NI (`/proc/cpuinfo`: aes, sha_ni
  present) — the unguarded instructions simply worked.

### Fix and new baseline ruling (SUPERSEDES Phase 12's static-feature choice)

Shipped prebuilds are now built with
`RUSTFLAGS="-C target-cpu=x86-64-v2"` **only** — no static extension
features, ever. The v2 baseline itself was already proven present on
Jev's CPU (the old prebuild's v2-baseline codec code ran there).
Hardware crypto becomes opportunistic: the aes/sha2 crates detect
AES-NI/SHA-NI at runtime and fall back to software backends where
absent. `native/build.sh` and the postinstall cargo tier are
unchanged in behaviour — they build with `target-cpu=native` on the
machine that runs the result, safe by construction; only a stale
comment in build.sh was corrected. The CI workflow
(`native-prebuilds.yml`) had the same dangerous flags on all three
x64 entries (linux/darwin/win32): aligned to `-C target-cpu=x86-64-v2`
with the ruling recorded in the header. The ARM64 entries carry no
static features (empty rustflags) and were not affected.

### Disassembly evidence (new prebuild)

- `sha256rnds2` count: 2,592 → **64**, confined to exactly two
  symbols (the two sha2 versions' backend functions
  `sha2::sha256::x86_sha::compress`, `sha2::sha256::x86::digest_blocks`).
- The dispatcher is visibly guarded: `call shani_cpuid::init_get::
  init_inner` → `test %al,%al` → soft path / SHA-NI backend;
  36 `cpuid` instructions present in the binary.
- AES instructions are confined to aes-crate backend symbols
  (`backends::x86_aes/x86_vaes256/x86_vaes512`, autodetect wrappers),
  reachable only through the runtime dispatchers.
- Guarantee argument: with no optional ISA feature enabled at
  compile time, LLVM cannot emit those instructions outside the
  crates' `#[target_feature]` backend functions, and those are only
  reachable behind a cpuid check that now actually executes.
- Binary: 2,288,528 B, max glibc symbol still 2.34.

### Bench (media, median-of-3 methodology, this VM; Rust one-shot decrypt)

| Build | 64 KB | 1 MB |
|---|---|---|
| `target-cpu=native` (local build) | 480.6 MB/s | 525.7 MB/s |
| Static portable (v2 +aes/+sha/+pclmulqdq) — WITHDRAWN | 484.5 MB/s | 513.8 MB/s |
| Plain generic (no baseline flags) | 405.8 MB/s | 457.9 MB/s |
| **New prebuild (v2 only, runtime detection)** | **515.5 MB/s** | **531.3 MB/s** |

The new build lands at/near the native line, not the generic line:
the plain-generic comparison build had no baseline flags at all,
while v2 + working runtime detection (this VM has AES-NI/SHA-NI)
closes the gap. Fresh confirmation run against the final binary in
this phase: 500.3 MB/s @64 KB, 533.4 MB/s @1 MB — consistent.
On a CPU without the extensions the same binary takes the software
backends instead of faulting (expected cost ≈ the generic line).

### Verification (fresh, phase gate; resumed after Jev's explicit go-ahead)

- All native harnesses against the new prebuild: smoke OK; codec
  parity 243/243; codec-routing OK; proto parity 620/620;
  proto-routing OK; noise-interop ALL ASSERTIONS PASSED;
  signal-interop 19/19 (run with `BAILEYS_HYBRID_SIGNAL=1`, as its
  header requires — a first flag-less run failed on that assertion,
  a runner error already recorded once before in this log);
  signal-state 4/4; media parity 10/10 groups; history parity 26/26;
  appstate parity 91/91; appstate-encode parity 77/77; compression
  parity 55/55.
- Standalone loader test: with `native/index.node` removed, the
  bridge resolved `native/prebuilds/linux-x64/index.node`, created a
  core, ping round-tripped, and the media encrypt/decrypt round-trip
  (the SIGILL crash site) passed through the prebuild. `index.node`
  restored afterwards (identical bytes to the prebuild).
- Jest full suite (official invocation,
  `node --experimental-vm-modules ./node_modules/.bin/jest
  --runInBand`): flags OFF **536/536, 38/38 suites**; flags ON (all
  modules) **536/536, 38/38 suites**, exit 0. (A bare `npx jest` run
  without `--experimental-vm-modules` fails 34 suites at load with
  require(esm) errors — runner error, not a regression; the suite
  counts also confirm the Phase 12/401-investigation total of 536.)
- `npm run build` exit 0. Workflow YAML re-validated after the edit.

### Honest limits

- We cannot execute on a SHA-NI-less CPU in this environment; the
  no-crash guarantee for such machines rests on the disassembly /
  dispatch evidence above plus the crates' documented detection
  behaviour, not on a live run. Jev's container is the first real
  test of the software-fallback path.
- The CI workflow remains unexecuted in CI (as before); only the
  committed linux-x64 prebuild is verified.

## Not done / next

- No push performed (main agent pushes via GitHub API after review).
- Jev to reinstall on the container and re-run the Phase-1 eval
  (media round-trip) that originally crashed.
