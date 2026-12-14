# Lessons learned

Format: **topic** — symptom → root cause → fix. Only non-obvious, reusable lessons.

- **bash hooks** — guard hook blocked every command → regex literals containing `;&` inside `[[ =~ ]]` are a bash *syntax error*, and a syntax error exits 2, which Claude Code treats as "block". → Use `grep -E` with quoted patterns; keep `scripts/test-hooks.sh` as a regression test.
- **ed25519-dalek 3.0** — feature `std` no longer exists → use `features = ["alloc", "fast", "zeroize"]`.
- **snow 0.10** — `default-resolver` without crypto features fails to compile (non-exhaustive match) → enable `use-curve25519`, `use-chacha20poly1305`, `use-blake2`, `use-getrandom`.
- **gate commands in pipelines** — `scripts/agent-check.sh | tail -2 && git merge` merged despite a FAIL → without `pipefail` a pipeline's status is the last command's. → Never pipe a gate into `head`/`tail` before `&&`; run gates bare or with `set -o pipefail`.
- **secret-scanner fixtures** — tests for secret detection tripped the scanner itself → build fake secrets at runtime by string concatenation so no tracked file contains a literal match.
