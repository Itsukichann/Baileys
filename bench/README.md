# Benchmark Harness — Hybrid TS+Rust (Task 0)

Purpose: produce a reproducible **pure-TypeScript baseline** for the hybrid
design (see `docs/superpowers/plans` in the design repo, Section "Task 0").
Every later phase compares against `bench/BASELINE.md`. No claim of
improvement is valid without re-running this harness the same way.

## Scope and honesty rules

- Measurements are at **codec / unit level** (`WABinary` encode/decode of
  constructed `BinaryNode` trees). They do **not** require — and do not use —
  a live WhatsApp connection.
- Anything that genuinely needs a live connection (end-to-end message
  latency through a real socket, real history-sync download/decrypt) is
  **not** measured here and is listed as such in `BASELINE.md`.
- Numbers are the **median of 3 runs** inside one process invocation.
  Re-run on the same machine class for comparable results.

## Workloads (`bench/codec-bench.mjs`)

All workloads are `BinaryNode` trees shaped like real stanzas:

| Workload | Shape |
|---|---|
| `ack` | Small `ack` stanza (id/class/to attrs), no content |
| `text-1to1` | `message` stanza with one `enc` child carrying a 208-byte payload (typical 1:1 encrypted text envelope size class) |
| `fanout-8` | `message` stanza with a `participants` node of 8 per-device `to`/`enc` children |
| `fanout-64` | Same as fanout-8 with 64 device children (group fan-out encode, the design's Review Focus case) |
| `appstate-patch` | `iq` stanza → `sync` → `collection` → `patch` with a 1 KiB opaque patch body |

For each workload the script reports:

- encode throughput (ops/s) and encoded size (bytes)
- decode throughput (ops/s) of the pre-encoded buffer
- process RSS at start and end of the run (`process.memoryUsage().rss`)

## Running

```bash
npm run build          # bench imports the compiled lib/WABinary
node bench/codec-bench.mjs            # human-readable table
node bench/codec-bench.mjs --json     # machine-readable, for BASELINE.md
```

Environment recorded in `BASELINE.md`: Node version, CPU model, OS.
