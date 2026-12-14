# @meshcore/sdk (TypeScript)

An independent TypeScript implementation of the MeshCore protocol v1 for browsers and
Node 22+. It is written from `specifications/protocol/` and checked against
`specifications/test-vectors/`; it shares no code with the Rust crates.

Runtime dependencies: `@noble/curves`, `@noble/hashes`, `@noble/ciphers` (audited, pure JS).

## Commands

```sh
npm ci
npm run typecheck   # tsc --noEmit (strict, erasable syntax only)
npm test            # node --experimental-strip-types --test test/*.test.ts
npm run build       # esbuild bundle → dist/meshcore.js (ESM, browser)
```

Tests run the `.ts` sources directly (no transpile step), so the code uses only erasable
TypeScript syntax: no enums, namespaces or parameter properties; relative imports end in `.ts`.

## Modules

| File | Contents |
|---|---|
| `src/cbor.ts` | MDCBOR codec (spec §1). Values: `number` (safe ints), `Uint8Array`, `string`, `boolean`, `null`, `Value[]`, `Map<string, Value>`. The decoder yields maps in canonical order; the encoder sorts keys canonically. |
| `src/crypto.ts` | Ed25519 identities, domain-separated signatures, **strict** verification (canonical A/R, S < L, A and R not small-order, cofactorless equation, like ed25519-dalek `verify_strict`), BLAKE3 ids, LAN tags. |
| `src/proto.ts` | Ops/bodies/signed ops (strict: unknown keys rejected), session messages (lenient), identity proofs, tickets, beacons. |
| `src/engine.ts`, `src/state.ts` | Causal ingest with all validity rules, membership, revocation-wins, LWW records, RGA text, canonical state (semantics §3–§9). |
| `src/noise.ts` | `Noise_XX_25519_ChaChaPoly_BLAKE2s` handshake and cipher states (checked against the cacophony and snow vectors in `test/vectors/`). |
| `src/session.ts` | `SecureSession` (handshake + identity proofs + record stream + keepalive) and `PeerConnection` (hello/sync/ops/synced/blobs). |
| `src/pipe.ts` | `MessagePipe` abstraction (one Noise message per pipe message = WebSocket framing), WebSocket and in-memory pipes. |
| `src/store.ts` | `Store` interface, `MemoryStore`, `IndexedDBStore` (browser). |
| `src/node.ts` | `MeshNode` facade implementing `docs/development/api.md`. |

## Usage

```ts
import { MeshNode, IndexedDBStore } from '@meshcore/sdk';

const node = await MeshNode.create({ store: await IndexedDBStore.open('meshcore') });
node.on((ev) => console.log(ev));                     // {"type":"op"|"peer"|"synced"|"rejected", ...}
const { ws } = await node.call('create_workspace', { name: 'Team' }) as { ws: string };
await node.put(ws, 'tasks', 't1', { title: 'Write spec', blob: { $hex: '00ff' } });
await node.connect('ws://127.0.0.1:7401');            // dial a peer (browsers are always clients)
await node.join('mc1:...');                            // remember the workspace, dial + auto-reconnect
```

- `call(method, args)` takes/returns JSON per api.md and throws `MeshError` (`.code`,
  `.toJSON()` → `{"error":{code,message}}`); `callJson` returns the error object instead.
- camelCase methods (`createWorkspace`, `setRole`, `textInsert`, ...) return the same JSON
  shapes; `blobPut`/`blobGet` take/return `Uint8Array` instead of base64.
- The identity seed is stored in the store's kv under `identity`.
- This node cannot listen. `invite` puts the `advertiseAddrs` option into tickets (default
  none); `connect` supports `ws://`/`wss://` only (no raw TCP in browsers).
- `connectPipe(pipe)` / `accept(pipe)` run sessions over any custom `MessagePipe`.

## Limits and policies

All peer input is size-bounded (spec limits, `src/proto.ts` `LIMITS`); the pending-op buffer
holds at most 10 000 ops; blobs default to a 64 MiB maximum and are hash-verified; `ops`
batches are split by count (≤ 256) and by size so records stay ≤ 1 MiB. Handshake
timeout 10 s, ping after 20 s of silence, close after 60 s without records.
