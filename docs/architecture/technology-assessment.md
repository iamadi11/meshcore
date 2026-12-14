# Technology assessment (2026-12)

Evaluated against: serverless constraint, language-independent protocol, embeddability, dependency
footprint, maintenance, licence, cross-platform reach. Ecosystem facts are from crate/npm registries
and upstream repositories at evaluation time; versions pinned in lockfiles.

## Core language
| Option | + | − | Verdict |
|---|---|---|---|
| Rust | memory safety, no GC, C ABI, wasm/iOS/Android targets, mature crypto (dalek, RustCrypto) | build times, FFI work per language | **chosen** (ADR-0001) |
| Go | simple concurrency | GC + runtime in embedded hosts, weak wasm/mobile embedding | rejected |
| C++ | ubiquitous | memory safety | rejected |

## Networking
| Option | + | − | Verdict |
|---|---|---|---|
| libp2p (rust/js) | NAT tooling (relay, DCUtR), Kademlia, gossipsub, mDNS | heavy dependency tree, frequent breaking releases, protocol surface far larger than needed; hole punching still needs relays | deferred as optional adapter (ADR-0003) |
| Noise XX over TCP/WebSocket | small, standard (Noise spec), implementable in any language (snow, noise-c, @noble primitives), browser-compatible via WS | no NAT traversal | **chosen** |
| QUIC (quinn) | NAT-friendlier, multiplexed | TLS identity binding work, no browser server role | future |
| WebRTC | browser↔browser | signalling needed, large stack | future, manual signalling |
| mDNS / UDP beacons | LAN discovery | LAN only | UDP multicast beacons chosen (no dependency) |
| Kademlia DHT | global discovery | needs bootstrap nodes (de-facto infrastructure), Sybil-prone | rejected for v1 |
| Gossip | scalable fan-out | complexity | v1 uses flooding with dedup among connected peers |

## Replication
| Option | + | − | Verdict |
|---|---|---|---|
| Automerge | rich JSON CRDT, mature | its own binary format and sync protocol become the de-facto spec; ACL/revocation semantics not built in; large wasm in browser | rejected for core (ADR-0004) |
| Yjs / yrs | excellent text performance | JS-centric format, no authorization model | rejected for core |
| Own op-based engine (signed op DAG + LWW records + RGA text) | spec-first, minimal, authorization integrated into causal model | we own correctness → property tests + vectors | **chosen** |
CRDTs do not solve domain invariants (e.g. "task belongs to an existing project"); apps handle
dangling references at read time.

## Storage
| Option | Verdict |
|---|---|
| SQLite (rusqlite, bundled) | **native choice**: durable, transactional, ubiquitous (ADR-0008) |
| Append-only files | rejected: re-implements transactions/indexes |
| IndexedDB | **browser choice** for the TS SDK |
| OPFS (+ sqlite-wasm) | future: faster, but adds wasm SQLite; persistence still evictable unless `navigator.storage.persist()` granted |
Content-addressed blobs (BLAKE3) on disk / IndexedDB. Snapshots (state caches) are future work.

## Protocol encoding
CBOR with a deterministic subset (MDCBOR) + CDDL schema + JSON/hex test vectors (ADR-0005).
Protobuf rejected (non-canonical encoding complicates signatures); JSON rejected (no canonical
byte form without extra rules, binary-unfriendly).

## Cryptography
Ed25519 (`ed25519-dalek`, `@noble/curves`), BLAKE3 (`blake3`, `@noble/hashes`), Noise XX (`snow`;
TS implementation of the Noise state machine over `@noble/curves` X25519, `@noble/ciphers`
ChaCha20-Poly1305, `@noble/hashes` BLAKE2s). No custom primitives.

## SDKs
| Option | Verdict |
|---|---|
| C ABI (hand-written header, JSON call interface) | **chosen** as universal base (ADR-0010) |
| UniFFI | good for Swift/Kotlin generation; deferred until those toolchains are in CI |
| TypeScript: independent implementation | **chosen** — proves the protocol is language-independent (ADR-0009) |
| TypeScript via WASM of Rust core | rejected for now: SQLite/tokio don't target wasm32; would not provide a second implementation |
