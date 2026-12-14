# Benchmark baseline

Command: `make benchmark` (= `cargo run --release -p meshcore-cli -- bench`). Single run, so
treat numbers as ±15 %. Re-run on the same machine before comparing.

Environment: Linux cloud container, 4 vCPU, rustc 1.97.0, release profile, SQLite on the
container's disk (not a laptop SSD). Date: 2026-12-14, commit after `b962daa`.

| Benchmark | Result | What it measures |
|---|---|---|
| engine sign+ingest | 49 804 ops/s | build + sign + causal ingest, in memory |
| decode+verify+ingest | 23 463 ops/s | remote path: CBOR decode, Ed25519 strict verify, ingest |
| materialise from scratch | 2 386 065 ops/s | state rebuild after `invalidate_state` (20k puts) |
| sqlite append (batch 256) | 169 214 ops/s | transactional op-log append |
| sqlite load | 1 931 407 ops/s | read whole op log |
| node put (FULL sync) | 10 232 ops/s | public `Node::put`, on-disk store, `synchronous=FULL` (≈0.1 ms/op mean) |
| tcp sync to fresh peer | 20 712 ops/s | 20k ops, loopback TCP + Noise, fresh peer to convergence |

## Against the initial budgets (`docs/testing/performance-targets.md`)

- Local edit → durable < 5 ms p50: mean is ~0.1 ms here; p50 is not separately measured yet.
- Sync of 10k small ops to a fresh peer < 5 s: ~0.5 s extrapolated on loopback. Not measured
  on a real LAN.
- Materialisation ≥ 50k ops/s: met by a wide margin for puts; RGA text-heavy workloads are not
  yet benchmarked.
- Memory < 100 MB for 100k ops: **not measured**.

Not covered: browser/TypeScript performance, WebSocket transport, large blobs, real networks.
