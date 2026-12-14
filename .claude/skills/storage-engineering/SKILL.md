---
name: storage-engineering
description: MeshCore persistence conventions — SQLite WAL, migrations, atomic batches, blob files, snapshots, recovery. Use when touching crates/meshcore-store or TS stores.
---
# Storage engineering
- SQLite in WAL mode, `synchronous=FULL`, foreign keys on. Every ingest batch is one transaction.
- Schema version in `PRAGMA user_version`; migrations are append-only functions with tests from each prior version.
- Blobs: content-addressed (BLAKE3), written to temp file + fsync + rename.
- Snapshots are caches: always reconstructible from the op log; a corrupt snapshot is discarded, never trusted.
- Tests: restart/reopen, interrupted batch (drop transaction), corrupt snapshot, duplicate ingest.
