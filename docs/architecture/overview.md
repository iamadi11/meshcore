# Architecture overview

## Constraints
No mandatory MeshCore-operated service · no central database or source of truth · local-first
storage on every peer · direct peer exchange · language-independent protocol · native and browser
support · embeddable · open source. Optional connectivity helpers must never become authoritative.

## Layers

```
 Application (demo-web, your app)
      │ public API (Rust Node / C ABI / TypeScript SDK)
 ┌────▼──────────────────────────────────────────────────────────┐
 │ meshcore (Node): lifecycle, workspaces, local edits, events,  │
 │ sync state machine (conn.rs), reconnect, LAN dial policy      │
 ├──────────────┬──────────────────────┬─────────────────────────┤
 │ engine       │ store                │ net                     │
 │ ingest rules │ SQLite op log        │ Noise XX over TCP / WS  │
 │ ACL, CRDTs   │ blobs, peers, kv     │ framing, LAN beacons    │
 ├──────────────┴──────────────────────┴─────────────────────────┤
 │ proto: MDCBOR codec, op/message types, signatures, limits     │
 └───────────────────────────────────────────────────────────────┘
```

- **proto** and **engine** are pure (no I/O, no async) → portable to wasm/mobile and easy to test.
- **store** persists signed op bytes in topological order; state is derived, never authoritative.
- **net** establishes sessions and moves typed messages; it never interprets workspace data. The
  sync protocol (what to send to whom, backlog streaming, resync, live forwarding, access checks
  on serve) lives in `crates/meshcore/src/conn.rs`, next to the state it needs.
- The **TypeScript SDK** is an independent implementation of proto+engine plus a browser
  WebSocket client transport and IndexedDB store, validated by shared test vectors.

## Data flow (local edit)
`Node::put` → build op (deps = heads, seq+1, HLC ts) → sign → engine ingest (same rules as remote)
→ store append (one transaction) → update materialised view → broadcast to live sessions.

## Data flow (sync)
connect → Noise XX + identity proofs → `hello` → `sync{ws, vv}` both ways (only to members) →
missing ops in topological order, streamed with flow control → `synced` → live forwarding
(flooding with OpId dedup) to peers that are currently at least `reader`. Ops that cannot be
applied yet are buffered (bounded, writers only) or re-requested later with backoff.

See [networking.md](networking.md), [limitations.md](limitations.md),
[failure-modes.md](failure-modes.md), [compatibility.md](compatibility.md),
[technology-assessment.md](technology-assessment.md), and the protocol under `specifications/`.
