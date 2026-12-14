# AGENTS.md — MeshCore engineering contract

Shared contract for every AI agent (Claude Code, Cursor, others) and human working on MeshCore.
Keep this file short. Detailed knowledge lives in the files referenced under **Map**.

## What MeshCore is

An embeddable, open-source, peer-to-peer infrastructure engine: identity, secure sessions,
discovery, signed operation logs, causal replication, CRDT state, access control, blobs.
No MeshCore-operated server, no central database, no source of truth other than peers.
The demo app (`apps/demo-web`) consumes only the public SDK.

## Rules

1. **Start with state, not the repo.** Run `make resume` (or `scripts/resume.sh`). Read
   `docs/agent-state/NEXT.md`. Use `make context TASK="..." PATHS="..."` for bounded context.
   Never read the whole repository.
2. **Search before inventing.** Check `docs/agent-state/DECISIONS.md`, `docs/decisions/`,
   and `docs/engineering/lessons.md` before new architecture or retrying a failed approach.
3. **The protocol is the contract.** `specifications/protocol/` + `specifications/test-vectors/`
   define the wire format, not Rust structs. Wire changes need an ADR, spec update, regenerated
   vectors and passing conformance tests in *both* implementations (Rust, TypeScript).
4. **Verify, never claim.** Run the relevant tests after each change; run `make verify` before
   integrating. Report exact commands and results. Never report unexecuted tests as passing.
5. **Never weaken gates.** No disabling tests, lints, type checks, CI jobs or security limits to
   get green. Fix root causes. Max three attempts at the same approach, then record and change tack.
6. **Security defaults.** Validate all peer input with bounded sizes; no `unsafe` outside
   `crates/meshcore-ffi`; no secret material in code, logs, docs, prompts or handoffs; no custom
   cryptographic primitives; signatures are domain-separated.
7. **Ownership.** One owner per module per task. Parallel implementation uses git worktrees
   (`scripts/worktree.sh`). Never edit files owned by another in-flight task.
8. **Git.** Branch from `dev` (`feature/*`, `fix/*`, `docs/*`, `security/*`). No force-push,
   no history rewrite, no merge to `main` (human release authorisation only). Merge to `dev`
   only after `make verify` and an independent review.
9. **Independent review.** The implementer cannot approve their own work. Reviewers read the
   actual diff (`git diff dev...HEAD`) and re-run the tests.
10. **Honest claims.** Do not claim universal connectivity, perfect privacy, or platform support
    without a passing build/test for that platform. See `docs/architecture/limitations.md`.
11. **Dependencies.** Follow `docs/engineering/dependency-policy.md`. Developer tooling (Claude,
    Cursor, MCP) must never become a runtime dependency.
12. **Update knowledge.** After a meaningful task: update `docs/agent-state/` (CURRENT, NEXT —
    exactly one task, PHASES, BLOCKERS, SESSION_LOG one-line entry, LEDGER row) and add a lesson
    to `docs/engineering/lessons.md` if something non-obvious was learned.

## Map

| Need | Location |
|---|---|
| Current state / next task | `docs/agent-state/CURRENT.md`, `NEXT.md` |
| Architecture overview | `docs/architecture/overview.md` |
| Wire protocol | `specifications/protocol/meshcore-protocol.md`, `specifications/schemas/meshcore.cddl` |
| Threat model | `docs/security/threat-model.md` |
| Decisions | `docs/decisions/NNNN-*.md` (index: `docs/agent-state/DECISIONS.md`) |
| Engineering workflow | `docs/engineering/workflow.md` (lifecycle, task template, worktrees) |
| Lessons learned | `docs/engineering/lessons.md` |
| Testing strategy | `docs/testing/strategy.md` |
| Execution ledger | `docs/agent-state/LEDGER.md` |
| Commands | `make help` |

## Code layout

- `crates/meshcore-proto` canonical CBOR, message types, signatures, validation (no I/O)
- `crates/meshcore-store` SQLite op log, blobs, snapshots
- `crates/meshcore-engine` causal ingest, access control, CRDT materialisation (no I/O)
- `crates/meshcore-net` Noise sessions over TCP/WebSocket, sync protocol, LAN discovery
- `crates/meshcore` public Rust API (`Node`)
- `crates/meshcore-ffi` C ABI · `crates/meshcore-cli` `meshcore` binary
- `sdks/typescript` independent TS implementation (browser + Node)
- `apps/demo-web` Jira/Confluence-style demo on the TS SDK

## Verification quick reference

`cargo test -p <crate>` for a crate · `make test-ts` · `make test-interop` · `make verify` before merge.
