# Lessons learned

Format: **topic** — symptom → root cause → fix. Only non-obvious, reusable lessons.

- **bash hooks** — guard hook blocked every command → regex literals containing `;&` inside `[[ =~ ]]` are a bash *syntax error*, and a syntax error exits 2, which Claude Code treats as "block". → Use `grep -E` with quoted patterns; keep `scripts/test-hooks.sh` as a regression test.
- **ed25519-dalek 3.0** — feature `std` no longer exists → use `features = ["alloc", "fast", "zeroize"]`.
- **snow 0.10** — `default-resolver` without crypto features fails to compile (non-exhaustive match) → enable `use-curve25519`, `use-chacha20poly1305`, `use-blake2`, `use-getrandom`.
