# Baseline — Pure TypeScript (Task 0)

Measured on the unmodified v7.0.2 tree (commit `161a8bf`, branch
`hybrid/ts-rust-v1` before any hybrid code) with `bench/codec-bench.mjs`.
Later phases must re-run the same harness and compare against this file.

## Environment

- Node: v24.22.1, linux-x64
- CPU: AMD EPYC 9D64 88-Core Processor (4 vCPUs visible)
- Kernel: Linux 7.0.0-44-generic
- Build: `npm run build` (tsc + tsc-esm-fix), bench imports `lib/WABinary`

## Pre-change test baseline (pristine tree)

`npm test` (jest): **505 tests — 503 passed, 2 failed**; 36 suites —
35 passed, 1 failed. The 2 failures are pre-existing on the unmodified
tree, both in `src/__tests__/Utils/link-preview.test.ts`
(`getUrlInfo request handling › only sends credentials to a thumbnail on
the page origin` and `… › does not send credentials to a thumbnail on the
origin a redirect ended on`). They concern DNS/fetch behaviour of the
sandbox environment, not the codec or hybrid work; the post-change suite
must be judged against this same 503/505 baseline.

## Codec baseline (median of 3 runs, codec/unit level)

| Workload | Encoded bytes | Encode ops/s | Decode ops/s |
|---|---:|---:|---:|
| ack | 29 | 180,915 | 426,411 |
| text-1to1 | 245 | 89,096 | 350,628 |
| fanout-8 | 1,999 | 11,360 | 54,928 |
| fanout-64 | 15,719 | 1,017 | 7,929 |
| appstate-patch | 1,102 | 33,670 | 269,575 |

Process RSS during the bench process: 86.5 MB at start → 164.0 MB at end
(single Node process running all workloads back-to-back; this is a harness
footprint figure, **not** a per-account RSS figure).

## Explicitly NOT measured here

- **Per-account RSS (1/10/50 accounts, idle/active)** and end-to-end
  message latency: these require live WhatsApp connections (pairing real
  accounts) and are out of scope for this offline harness. No numbers are
  claimed for them.
- **History-sync wall time / peak RAM**: requires a real history-sync
  payload from a paired account; the `appstate-patch` workload above is a
  codec-level proxy only, not a history-sync measurement.
- **Event-loop lag p50/p99 under load**: requires a running socket under
  traffic; not measurable offline. Not claimed.

Reproduce: `npm run build && node bench/codec-bench.mjs --json`
(machine: same class as above for comparable numbers).
