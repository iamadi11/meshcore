# Failure-mode analysis

| Failure | Detection | Behaviour | Recovery |
|---|---|---|---|
| Peer unreachable | dial error/timeout | status shows `dial_failed` with error | reconnect loop with exponential backoff (1 s → 60 s, jitter) |
| Connection reset mid-sync | read error | session dropped; partially received batches already ingested atomically per op | reconnect + `sync` resends only missing ops |
| Duplicate / reordered ops | OpId exists / deps missing | duplicates ignored; missing-dep ops buffered (bounded) | buffer drains when deps arrive |
| Process crash during ingest | SQLite transaction | batch either fully committed or absent | restart replays nothing; sync refills |
| Corrupt snapshot | decode/hash failure | snapshot discarded | state rebuilt from op log |
| Corrupt op row in DB | signature/decode failure on load | node refuses to open workspace, reports row | restore from backup or re-sync from peers into a fresh DB |
| Equivocating author | `(author, seq)` conflict | second op rejected, event emitted | owner revokes compromised key |
| Identity mismatch | proof check | connection aborted, `identity_mismatch` | user re-checks ticket |
| Revoked while offline | revocation arrives | concurrent ops become ineffective | user informed via event; data stays local |
| Disk full | SQLite error | local edit fails with explicit error; no partial op | free space; retry |
| Clock skew | far-future ts | op deferred (not invalid) | ingested when local clock catches up |
