# Dependency policy

1. Prefer the standard library and existing dependencies.
2. Every new runtime dependency needs a `dependency-evaluation` (skill) answer in the PR.
3. Licenses: MIT, Apache-2.0, BSD-2/3-Clause, ISC, Zlib, Unicode-3.0, CC0-1.0 (see `deny.toml`). Copyleft runtime dependencies are not accepted.
4. Cryptography only from established, maintained libraries (RustCrypto/dalek ecosystem, `snow`, `blake3`; `@noble/*` in TypeScript). No custom primitives.
5. Lockfiles (`Cargo.lock`, `package-lock.json`) are committed; CI uses `--locked` / `npm ci`.
6. Developer tooling (Claude Code, Cursor, MCP servers) is never a runtime dependency.
7. Audits: `make security` (cargo-deny + npm audit) in CI; findings tracked in `docs/security/dependency-review.md`.
