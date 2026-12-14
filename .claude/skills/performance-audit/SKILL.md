---
name: performance-audit
description: Measure MeshCore performance (ingest, sync, materialisation, storage) and detect regressions. Use before optimising or releasing.
---
# Performance audit
1. `make benchmark` (release build). Record machine (CPU, RAM, OS) and commit in `benchmarks/BASELINE.md`.
2. Compare with the previous baseline; >15% regression needs explanation.
3. Profile before optimising (`perf`, `cargo flamegraph` if available). Optimise only measured hot paths.
