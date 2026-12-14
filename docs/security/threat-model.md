# Threat model (v1 draft)

Scope: MeshCore protocol v1, Rust core, TypeScript SDK, demo app. Not externally reviewed.

## Assets
Workspace content and attachments; membership/roles; device identity keys; local databases;
availability of sync; metadata (who collaborates with whom, when).

## Trust boundaries
1. **Network** — everything received from sockets/UDP is untrusted until the Noise handshake and
   identity proof verify, and still untrusted *in content* afterwards.
2. **Authenticated peer** — authenticated identity, but possibly malicious or compromised.
3. **Workspace member** — authorised per role in the causal past; may still misbehave within role.
4. **Local device** — the OS user account running the node; trusted. Other local users/processes are not.
5. **Browser origin** — the demo app runs in one origin; other origins/extensions are untrusted.

## Attacker capabilities considered
Network attacker (observe/modify/drop/replay/inject), malicious peer with a valid key, malicious
member (writer/admin), ex-member with a revoked key, attacker with a stolen device, malicious
dependency update, malicious attachment content, Sybil identities (keys are free).

## Threats and mitigations

| ID | Threat | Mitigation | Status / residual risk |
|---|---|---|---|
| T-1 | Eavesdropping / tampering in transit | Noise XX (X25519, ChaCha20-Poly1305, BLAKE2s) | Implemented. Metadata (IPs, timing, sizes) visible. |
| T-2 | Impersonation of a peer | Ed25519 identity proof bound to Noise static key; dialler checks expected PeerId | Implemented. First contact trusts the ticket's PeerId (TOFU via out-of-band ticket). |
| T-3 | Replay of handshake/session data | Fresh ephemeral keys per handshake; Noise nonces | Implemented. |
| T-4 | Replay / duplication of ops | Ops are content-addressed and idempotent; `(author, seq)` uniqueness | Implemented. |
| T-5 | Forged ops | Ed25519 strict verification over domain-separated bytes | Implemented. |
| T-6 | Malformed messages / parser bugs | Deterministic CBOR subset, depth/length/size limits, no trailing data, property-based fuzzing | Implemented; fuzzing is proptest-based, not coverage-guided. |
| T-7 | Resource exhaustion (DoS) | Bounded records (1 MiB), op size (256 KiB), batch sizes; pending ops buffered only for current writers with per-author (2 000 ops / 8 MiB) and total (10 000 ops / 64 MiB) quotas plus TTL eviction; backlog streamed with a ~2 MiB queue window and lazy per-batch encoding (one stream per workspace per session; memory per stream ≈ one handle per missing op + one batch); resyncs back off exponentially and stop after 5 idle rounds; unsolicited `ops` refused before signature verification; connection cap (64), unauthenticated-handshake cap (64 per listener), handshake/idle timeouts, blob size cap | Partially: no per-peer rate limiting of valid ops; a writer can still flood valid ops; one writer can exhaust its own pending quota; no per-peer connection cap (one reader may hold many of the 64 sessions, each streaming a backlog). |
| T-8 | Unauthorised writes | Authorization in causal past (semantics §3.7) | Implemented. |
| T-9 | Revoked member keeps writing (backdating) | Revocation-wins for concurrent data ops (semantics §5) | Implemented. Revoked members retain data they already have; no forward secrecy at rest. |
| T-10 | Key compromise / equivocation | Equivocation detected and rejected; owner/admin can revoke | Partial: owner key cannot be rotated (workspace bound to owner key); no device recovery. |
| T-11 | Sybil attacks | Workspaces are closed: only members can sync; discovery beacons are hints only (dials deduped per peer and rate-capped); in-progress handshakes capped per listener | Sybils can still occupy handshake slots for up to the 10 s timeout (a handshake flood delays honest peers); no per-IP limits. |
| T-12 | Non-members fetching workspace data | Sync and blob access require current role ≥ reader; sync offers only sent to believed members | Implemented. Workspace id knowledge alone is insufficient. |
| T-13 | Malicious attachments | Blobs hash-verified; size-capped; never executed by the core | Apps must treat blob content as untrusted (demo renders as download, sanitised names). |
| T-14 | Local data exposure | Identity key file mode 0600 (Unix); browser keys in IndexedDB | **No encryption at rest.** Rely on OS disk encryption. Browser storage is readable by same-origin scripts. |
| T-15 | Supply chain | Lockfiles, `--locked`, cargo-deny, npm audit, SHA-pinned CI actions, minimal deps | CI not yet running (no remote). |
| T-16 | Malicious updates | Out of scope until releases exist; plan: signed release artefacts | Not implemented. |
| T-17 | Metadata leakage | No central server sees traffic; LAN tags reveal shared-workspace linkage on LAN; tickets reveal addresses | Documented; no onion routing / padding. |
| T-18 | Browser boundary | Demo is a static origin; no `eval`; CSP in `index.html`; text rendered as text | Same-origin XSS would expose keys. |
| T-19 | Clock manipulation to win LWW | HLC must exceed deps; far-future ops deferred | A writer can still win concurrent LWW races by inflating ts. Accepted: writers are trusted to edit. |
| T-20 | Secrets in logs | No key material or op payloads logged; peer ids and message *types* only (protocol errors no longer embed message contents) | Enforced by review + hooks; not mechanically proven. |

## Explicit non-guarantees
No anonymity; no end-to-end encryption *at rest* or between members via untrusted relays (no relays
exist in v1); no forward secrecy for stored data; no protection against a malicious member reading
everything they were allowed to read; no Byzantine-fault-tolerant consensus (none is needed for CRDT
state, but invariants spanning records are not enforced).
