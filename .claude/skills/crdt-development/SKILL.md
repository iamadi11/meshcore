---
name: crdt-development
description: MeshCore CRDT rules — LWW records with remove-wins deletion, RGA text sequences, deterministic tie-breaking. Use when changing materialisation or adding a data type.
---
# CRDT development
- LWW order key: `(ts, author, opid)` compared lexicographically (bytes for author/opid).
- Record delete is remove-wins and permanent (tombstone); puts on deleted records are ignored.
- Text (RGA): each `text.ins` creates chars `(opid, i)`; siblings ordered by descending `(ts, author, opid)`; deletions are tombstones.
- New data types need: spec section, Rust + TS implementation, state vectors, property tests for commutativity/idempotence.
