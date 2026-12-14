# MeshCore Protocol v1 — Wire Specification

Status: Draft 1 (2026-12-14). Normative keywords per RFC 2119. Companion documents:
[semantics.md](semantics.md) (replication, access control, CRDTs) and
[../schemas/meshcore.cddl](../schemas/meshcore.cddl) (machine-readable schema).
Conformance is defined by this text plus `specifications/test-vectors/`; no implementation is normative.

## 1. Encoding: MeshCore Deterministic CBOR (MDCBOR)

All protocol structures are CBOR (RFC 8949) restricted as follows. Encoders MUST produce, and
decoders MUST accept only, this subset; anything else is a decode error.

1. Allowed: major type 0 (unsigned int), 1 (negative int), 2 (byte string), 3 (text string),
   4 (array), 5 (map), and major type 7 simple values `false` (0xf4), `true` (0xf5), `null` (0xf6).
2. Forbidden: tags, floats, `undefined`, other simple values, indefinite-length items.
3. Integers MUST lie in the safe range `-(2^53-1) ..= 2^53-1` (interoperable with IEEE-754 hosts).
4. Every length/argument MUST use the shortest encoding (RFC 8949 §4.2.1 "preferred").
5. Map keys MUST be text strings, unique, and sorted by bytewise lexicographic order of their
   encoded form (RFC 8949 §4.2.1 core deterministic ordering).
6. Text strings MUST be valid UTF-8.
7. Nesting depth MUST NOT exceed 16, where depth counts enclosing arrays/maps (a scalar has
   depth 0, `[1]` depth 1, so 16 nested arrays are allowed and 17 are not); arrays/maps MUST NOT
   exceed 4096 entries; a decoded item MUST consume the whole input (no trailing bytes).

Consequence: every value has exactly one encoding, so hashes and signatures are reproducible
across languages.

## 2. Primitives and identifiers

| Name | Definition |
|---|---|
| `H(x)` | BLAKE3-256 of byte string `x` |
| `‖` | byte concatenation; domain strings are ASCII without terminator |
| PeerId | 32-byte Ed25519 public key (RFC 8032). Text form: 64 lowercase hex chars |
| WorkspaceId | `H("meshcore/ws/v1" ‖ owner_peer_id ‖ nonce16)` — self-certifying |
| OpId | `H("meshcore/op/v1" ‖ op_bytes)` where `op_bytes` is the MDCBOR encoding of the op |
| Op signature | Ed25519 over `"meshcore/sig/op/v1" ‖ op_bytes`; verifiers MUST use strict verification (reject non-canonical S, small-order keys) |
| Noise binding signature | Ed25519 over `"meshcore/sig/noise/v1" ‖ noise_static_public_key` |
| LAN tag | first 8 bytes of `H("meshcore/lan/v1" ‖ workspace_id)` |

Every signature and hash uses a distinct domain string so no signed or hashed message can be
reinterpreted in another context.

## 3. Operations

An operation (op) is the unit of replication. Workspaces are append-only sets of signed ops.

```
op = { "v": 1, "ws": WorkspaceId, "author": PeerId, "seq": uint, "deps": [* OpId],
       "ts": uint, "body": body }
signed_op = { "op": bstr (op_bytes), "sig": bstr .size 64 }
```

- `seq`: per-author sequence number, starting at 1, contiguous (see semantics §2).
- `deps`: OpIds of causal predecessors (normally the author's current heads). MUST be sorted
  ascending bytewise, unique, at most 32 entries. Empty only for the genesis op.
- `ts`: hybrid logical clock: `unix_millis * 1024 + counter` (`counter < 1024`); MUST be strictly
  greater than the `ts` of every dep. Used only for last-writer-wins tie-breaking.
- Unknown keys in `op`, `signed_op` and `body` MUST be rejected (signed data is strict).

### 3.1 Bodies

| `t` | Fields | Purpose |
|---|---|---|
| `genesis` | `name: tstr (1..=256 B)`, `nonce: bstr .size 16` | creates the workspace; author is owner |
| `member` | `peer: PeerId`, `role: "admin" / "writer" / "reader" / "none"` | set a member's role (`none` revokes) |
| `rec.put` | `coll`, `id`, `fields: { 1*128 fname => value }` | set record fields (LWW per field) |
| `rec.del` | `coll`, `id` | delete record (remove-wins, permanent) |
| `text.ins` | `coll`, `id`, `field`, `after: null / char_id`, `text: tstr (1..=16384 B)` | insert into a text field |
| `text.del` | `coll`, `id`, `field`, `ranges: [1*256 [OpId, start: uint, len: uint >= 1]]` | delete chars |

- `coll`: tstr 1..=64 bytes; `id`: tstr 1..=128 bytes; `field`/`fname`: tstr 1..=64 bytes not starting with `_`.
- `char_id = [OpId, idx]`: character `idx` (0-based, counted in Unicode scalar values) of the
  `text` of `text.ins` op `OpId`.
- `value = null / bool / int / tstr / bstr / [* value] / { * tstr => value }`, nesting ≤ 8
  (depth counted as in §1 rule 7).
- Encoded `signed_op` MUST NOT exceed 262144 bytes.

## 4. Transport and session

### 4.1 Transports
- **TCP:** each Noise message is preceded by its length as u16 big-endian.
- **WebSocket** (binary frames): exactly one Noise message per WebSocket message. Used by
  browsers, which cannot open raw TCP sockets or accept inbound connections.

### 4.2 Handshake
`Noise_XX_25519_ChaChaPoly_BLAKE2s` (Noise rev. 34), prologue `"meshcore/1"`. Each side uses a fresh
X25519 static key per process (or per connection). Payloads:

| Message | Payload |
|---|---|
| 1 (→) | empty |
| 2 (←) | responder `identity_proof` |
| 3 (→) | initiator `identity_proof` |

`identity_proof = { "id": PeerId, "sig": bstr .size 64 }`, `sig` = Noise binding signature over
the sender's Noise static key as received in the handshake. Each side MUST verify the proof
against the remote static key; if the initiator dialled a known PeerId it MUST abort on mismatch.
The handshake MUST complete within 10 s. Handshake messages MUST NOT exceed 1024 bytes.

### 4.3 Record stream
After the handshake both directions carry a stream of records: `u32 BE length ‖ MDCBOR message`,
`length ≤ 1048576`. The stream is split arbitrarily into Noise transport messages (≤ 65535 bytes
ciphertext). Oversized records MUST cause the connection to be closed.

### 4.4 Messages

All messages are maps with a `"t"` key. Receivers MUST ignore unknown keys and SHOULD ignore
messages with an unknown `"t"` (forward compatibility); they MUST reject malformed known messages.

| `t` | Fields | Meaning |
|---|---|---|
| `hello` | `versions: [+ uint]`, `agent: tstr (≤64 B)` | first message in each direction |
| `sync` | `ws`, `vv: [* [PeerId, uint]]` (sorted by PeerId, ≤ 4096) | "I want ws; here is what I have" |
| `ops` | `ws`, `ops: [1*256 bstr]` (each an encoded `signed_op`); the encoded message MUST fit one record (§4.3), so senders split batches by size as well as count (small batches, e.g. ≤ 32 KiB, are RECOMMENDED so progress survives unstable links) | ops in causal order |
| `synced` | `ws` | sender has sent its whole backlog for ws; further ops are live |
| `blob.get` | `ws`, `hash: bstr .size 32` | request blob |
| `blob.data` | `ws`, `hash`, `offset: uint`, `total: uint`, `data: bstr (≤ 262144 B)` | blob chunk |
| `blob.missing` | `ws`, `hash` | sender does not have the blob |
| `error` | `code: tstr (≤ 64 B)`, `ws?: WorkspaceId`, `msg: tstr (≤ 256 B)` | error report |
| `ping` / `pong` | `n: uint` | keepalive |

Error codes: `unsupported_version`, `not_member`, `unknown_workspace`, `bad_message`,
`invalid_op`, `too_large`, `rate_limited`, `internal`.

### 4.5 Session lifecycle
1. Connect; handshake (§4.2); exchange `hello`. Version = max common; none → `error
   unsupported_version` and close.
2. A side sends `sync{ws, vv}` only for workspaces in which it believes the remote is a member (or
   that it is joining via a ticket naming that remote), to avoid leaking workspace ids.
3. On `sync{ws, vv}`: if the receiver holds ws and the sender's current role (semantics §4) is at
   least `reader` (or owner), it sends every op the sender lacks per `vv` in local storage order
   (a topological order), in `ops` batches, then `synced{ws}`, then forwards new ops live. If it has
   not yet sent its own `sync` for ws it sends one. Non-members get `error not_member`; unknown ws
   gets `error unknown_workspace`. A side that is itself still joining ws (it lacks the genesis)
   does not serve; it sends its own `sync` if the remote is its inviter and MAY answer the
   remote's `sync` once it holds ws. A side SHOULD stream a large backlog with flow control and
   MAY ignore a `sync` for ws that arrives while a backlog for ws is still being sent on that
   session.
   Live forwarding goes only to sessions whose remote is currently at least `reader`; a remote
   whose role dropped below `reader` receives only `member` ops that target it (so it learns of
   its revocation) and nothing else for ws.
4. Received ops are validated and ingested (semantics §3); invalid ops produce `error invalid_op`
   and MAY lower the sender's reputation; the connection MAY be closed after repeated failures.
   Ops refused for a transient reason (missing dependencies not buffered, buffer full, deferred:
   semantics §2 rule 3) are not invalid: the receiver sends `sync{ws, vv}` again to that peer
   after a short delay (RECOMMENDED 1 s) so they are offered again. While such resyncs apply
   nothing, the delay MUST back off (RECOMMENDED doubling to 5 min) and the receiver SHOULD stop
   after a few rounds for that session (RECOMMENDED 5): ops that depend on an equivocating
   fork, or that stay deferred by clock skew, can otherwise cause endless re-transfer.
   A side receiving `ops` for ws on a session where it neither sent `sync` for ws nor
   subscribed the sender to ws replies `error bad_message` without verifying them.
5. Keepalive: `ping` every 20 s of silence; close after 60 s without any record.
6. Reconnection is a fresh session; idempotent ingest makes resumption via `sync` safe.

### 4.6 Blob transfer
Blobs are content-addressed (`hash = H(bytes)`, plain BLAKE3, no domain prefix, so the same file
has the same hash everywhere). A blob is served to a requester only if it is associated locally with
`ws` and the requester is at least `reader` of `ws`. The receiver MUST verify the hash of the
reassembled bytes before storing and MUST enforce its own maximum blob size (default 64 MiB).

## 5. Invitation tickets
`ticket = "mc1:" ‖ base64url_nopad(MDCBOR({ "ws": WorkspaceId, "peer": PeerId, "addrs": [* tstr] }))`
with addresses such as `tcp://192.0.2.1:7400` or `ws://127.0.0.1:7401`. Limits: the text after
`mc1:` ≤ 4096 characters, ≤ 16 addresses, each ≤ 256 bytes. A ticket is **not** a
credential: the invitee's PeerId must already have been granted a role by a `member` op. Tickets
reveal the workspace id and the inviter's addresses; share them over a trusted channel.

## 6. LAN discovery (optional)
UDP multicast group `239.255.42.99`, port `7499`. Beacon every 5 s:
`{ "t": "mc.beacon", "v": 1, "peer": PeerId, "port": uint, "tags": [* bstr .size 8] }` (≤ 1200 bytes).
Beacons are unauthenticated hints; peers dial matching tags and rely on the handshake for
authentication. Tags are stable per workspace and therefore linkable on the local network.

## 7. Versioning and compatibility
- `hello.versions` negotiates the session protocol. Op format changes require a new op `v` and a
  new session version; implementations MUST reject ops with unknown `v`.
- New message types may be added within a version (receivers ignore unknown `t`).
- Removed fields are never reused with a different meaning.
