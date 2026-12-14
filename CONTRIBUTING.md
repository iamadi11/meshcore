# Contributing to MeshCore

## Quick start

```bash
make doctor     # check prerequisites
make bootstrap  # install JS dependencies, fetch Rust crates
make verify     # fmt + lint + tests (what CI runs)
```

## Workflow

- Branches: `main` (release-ready, human-authorised merges only), `dev` (integration),
  `feature/*`, `fix/*`, `docs/*`, `security/*`.
- Open PRs against `dev`. Every PR needs passing checks and an independent review.
- Protocol changes (`specifications/`) require an ADR and updated test vectors in the
  same PR. See `docs/engineering/protocol-change.md`.
- Never weaken tests or CI gates to make a change pass.
- Keep dependencies minimal; new dependencies follow `docs/engineering/dependency-policy.md`.

## Code standards

- Rust: `cargo fmt`, `cargo clippy -- -D warnings`, no `unsafe` outside `crates/meshcore-ffi`.
- TypeScript: strict mode, `tsc --noEmit` clean, Node built-in test runner.
- Every behaviour change ships with tests. Security-relevant code ships with negative tests.

## Commit messages

Imperative subject line ≤ 72 chars, body explaining *why*. Reference ADRs where relevant.
