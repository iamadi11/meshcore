# 0008. SQLite (native) and IndexedDB (browser); the op log is authoritative
- **Status:** Accepted · **Date:** 2026-12-14
## Context
Every peer must persist and recover state independently.
## Options considered
SQLite; custom append-only log; sled/redb; IndexedDB/OPFS in browsers.
## Decision
Native: SQLite (bundled, WAL, synchronous=FULL), signed op bytes stored in topological order, blobs as content-addressed rows, snapshots as discardable caches. Browser: IndexedDB with the same logical schema.
## Consequences
Durable transactional ingest; schema migrations via `user_version`. No encryption at rest (documented).
