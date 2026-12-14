# Lessons learned

Format: **topic** — symptom → root cause → fix. Only non-obvious, reusable lessons.

- **bash hooks** — guard hook blocked every command → regex literals containing `;&` inside `[[ =~ ]]` are a bash *syntax error*, and a syntax error exits 2, which Claude Code treats as "block". → Use `grep -E` with quoted patterns; keep `scripts/test-hooks.sh` as a regression test.
- **ed25519-dalek 3.0** — feature `std` no longer exists → use `features = ["alloc", "fast", "zeroize"]`.
- **snow 0.10** — `default-resolver` without crypto features fails to compile (non-exhaustive match) → enable `use-curve25519`, `use-chacha20poly1305`, `use-blake2`, `use-getrandom`.
- **gate commands in pipelines** — `scripts/agent-check.sh | tail -2 && git merge` merged despite a FAIL → without `pipefail` a pipeline's status is the last command's. → Never pipe a gate into `head`/`tail` before `&&`; run gates bare or with `set -o pipefail`.
- **secret-scanner fixtures** — tests for secret detection tripped the scanner itself → build fake secrets at runtime by string concatenation so no tracked file contains a literal match.
- **commit gating** — a commit with a test compile error landed because `cmd | grep | head; git commit` ignores the check's status, and rustfmt had re-wrapped the line a `sed` fix targeted. → Gate with `cmd && git commit`, run checks bare, re-run after `cargo fmt`.
- **revocation delivery** — revoked peer never learned of its revocation because forwarding filtered on current role → forward to de-authorised peers only the `member` ops that target them.

## Sync batches must be small relative to link stability (2026-12-14)

The chaos test (TCP proxy resetting connections after 2–62 KB) never let a new member join:
each `ops` record carried up to 256 ops (~40 KB+), and a record is only usable once fully
received, so a link that resets before one record completes makes **zero** progress forever.
Fix: cap `ops` records at ~32 KiB (`conn::batches`), so every reconnect ingests something and
the per-author version vector advances. Lesson: progress-per-session must be bounded below
by the smallest realistic connection lifetime, not by message-count limits.

## A bounded buffer is not a mitigation if anyone can fill it (2026-12-14)

Independent review reproduced that a mere reader could fill the 10 000-op pending buffer with
validly signed ops from throwaway keys referencing fake deps, after which every honest
out-of-order op was refused until restart. Caps must be paired with *admission* (only current
writers), *partitioning* (per-author quota) and *expiry* (TTL), and refusals must be transient
with a recovery path (re-`sync`). Same review: queuing a whole backlog with `try_send` turns a
large history into a permanent reconnect loop; stream with a flow-control window instead.

## Conformance vectors must be read back by every implementation (2026-12-14)

Only the TS suite read `specifications/test-vectors/`; Rust only regenerated them. A semantics
change (pending admission) broke the generator's own reverse-order replay and the TS conformance
test, but nothing in Rust. `crates/meshcore-engine/tests/vectors.rs` now reads all files back.

## A PR's author can never approve it (2026-12-14)
Agent sessions push and open PRs with the owner's GitHub account, so the owner could not approve
them. Fix: agents only push `claude/**` branches; the `bot-pr` workflow opens the PR as the separate
`strikebotclaude` account. Agents then edit that PR's description and mark it ready, and never open
PRs themselves. The bot's token must be a classic `repo`-scope token: fine-grained tokens can't
target a repository owned by another user.
