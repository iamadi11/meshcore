# Performance targets

Targets are set only after baselines exist (see `benchmarks/BASELINE.md`). Initial *budgets*, to be
revised against measurements:
- Local edit → durable: < 5 ms p50 on a laptop SSD.
- LAN sync of 10k small ops to a fresh peer: < 5 s.
- Materialisation from scratch: ≥ 50k ops/s.
- Memory: < 100 MB for a 100k-op workspace.
