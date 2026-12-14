# MeshCore Protocol v1 — Replication, Access Control and Data Semantics

Normative companion to [meshcore-protocol.md](meshcore-protocol.md). Design principle:
**the materialised state of a workspace is a pure function of the set of valid ops it contains**
— independent of arrival order, duplication, or which peer computes it.

## 1. Definitions
- Ops form a DAG via `deps`. `a ≤ b` ("a is in the causal past of b") iff a = b or a is reachable
  from b through `deps`. `a ∥ b` (concurrent) iff neither `a ≤ b` nor `b ≤ a`.
- Version vector `vv(x)`: map author → highest `seq` of that author among ops `≤ x`. Because author
  chains are linear (§2), `a ≤ b ⇔ vv(b)[a.author] ≥ a.seq`.
- `past(x)` = ops `< x`; `vv_past(x)` = pointwise max of `vv(d)` over `d ∈ deps(x)`.
- Order key `k(x) = (ts, author bytes, OpId bytes)` compared lexicographically. Total order.
- Owner = author of the genesis op. Role order: `none < reader < writer < admin < owner`.

## 2. Author chains
For op `x` by author `A`: `vv_past(x)[A]` MUST equal `x.seq - 1` (0 if absent). Thus each author's ops
form a single chain. A second, different op with an existing `(A, seq)` is an **equivocation**:
it is rejected and reported (`invalid_op`); the first-seen op is kept. (Equivocation implies key
compromise or a restored device; see threat model T-10.)

## 3. Validity (ingest)
An op is **valid** iff all of the following hold. Validity depends only on the op and its causal
past, so every honest peer reaches the same verdict.

1. Structure, sizes and encoding per the wire spec; signature verifies under `author`.
2. `ws` equals the workspace being ingested.
3. All `deps` are known valid ops (otherwise the op is *pending*, not invalid). Pending ops are
   a local resource, so buffering is a local policy with these requirements:
   - Buffer only ops whose author is a writer (or higher) in the receiver's current state.
     Others are refused with the transient error `NotPendable`.
   - Bound the buffer per author (count *and* bytes) and in total (count and bytes); when full,
     refuse with the transient error `PendingFull`. Entries may expire after a TTL under
     pressure. (Reference values: 2 000 ops and 8 MiB per author; 10 000 ops and 64 MiB in
     total; TTL 10 min.)
   - Transient refusals (`NotPendable`, `PendingFull`, `Deferred`) are not verdicts on the op:
     the receiver re-requests `sync` from the sender, and a later sync offers the op again.
   Conformance: replaying an op set in any order and re-offering transiently refused ops until
   no further progress yields the same state (`specifications/test-vectors/state.json`).
4. Author chain rule (§2) and uniqueness of `(author, seq)` (duplicates of the same OpId are no-ops).
5. `ts > ts(d)` for every `d ∈ deps`.
6. Genesis: body `genesis` ⇔ `seq = 1`, `deps = []`, and `ws = H("meshcore/ws/v1" ‖ author ‖ nonce)`.
   Every non-genesis op MUST have the genesis op in its causal past.
7. Authorization in the causal past: let `r = role(author, past(x))` (§4).
   - `rec.put`, `rec.del`, `text.ins`, `text.del` require `r ≥ writer`.
   - `member` by `owner`: any target except the owner; any role.
   - `member` by `admin`: target's role in `past(x)` must be `≤ writer`; new role ∈ {writer, reader, none}.
   - `member` targeting the owner is always invalid. Readers and writers cannot issue `member`.
8. Text references: for `text.ins.after = [o, i]` and each `text.del` range `[o, s, n]`, op `o` MUST be a
   `text.ins` on the same `(coll, id, field)` with `o ≤ x`, and `i < len(o)` / `s + n ≤ len(o)`
   where `len` counts Unicode scalar values.

Implementations MAY additionally refuse ops whose physical `ts` part is more than 24 h in their local
future (local policy; such ops are retried later and not marked invalid).

## 4. Membership state
For a downward-closed set of ops `C` and peer `P`:
- If `P` is the owner, `role(P, C) = owner`.
- Otherwise let `M` = valid `member` ops in `C` targeting `P`, and `Max(M)` its causally maximal
  elements. `role(P, C) = none` if `M` is empty, else the **minimum** role among `Max(M)`
  (concurrent changes resolve to the most restrictive).
The *current* membership of a peer is `role(P, all known valid ops)`; it governs sync access (wire §4.5).
Revocation is not transitive: grants made by an admin remain after that admin is revoked.

## 5. Effectiveness of data ops (revocation wins)
A valid data op `x` (`rec.*`, `text.*`) by author `A` is **effective** unless there exists a valid
`member` op `R` with `R.peer = A`, `R.role < writer`, and `R ∥ x`.
Rationale: a revoked peer can keep producing ops that pretend not to have seen its revocation;
treating concurrent ops as ineffective prevents that. The cost: honest offline edits made by a
writer concurrently with their revocation are discarded. Ops causally before the revocation
remain effective. Effectiveness can change only when new `member` ops arrive.

## 6. Records (LWW map with remove-wins deletion)
- Record `(coll, id)` exists iff some effective `rec.put` targets it and no effective `rec.del` does.
- Deletion is permanent: once any effective `rec.del` exists, the record is deleted regardless of
  later puts. Applications use fresh ids instead of resurrecting.
- Field value = value from the effective `rec.put` with the greatest order key among those setting
  that field. Setting a field to `null` stores `null` (it does not remove the field).

## 7. Text (RGA sequence)
For each `(coll, id, field)`:
- Each valid `text.ins` op `o` with text of `n` scalar values creates characters `(o, 0..n-1)`.
  The parent of `(o, 0)` is `after` (or the virtual root when null); the parent of `(o, i)` for `i>0` is `(o, i-1)`.
- Children of a node are ordered by **descending** order key of their inserting op.
- The document is the pre-order traversal (node, then its children in order) excluding the root.
- A character is visible iff its inserting op is effective and no effective `text.del` covers it.
  Characters of ineffective inserts remain in the tree (as anchors) but are invisible.
- Field text is the concatenation of visible characters. Text fields of deleted records are not exposed.

## 8. Canonical state document (for conformance)
State vectors express the expected state as JSON:
```json
{ "members": { "<peer hex>": "owner|admin|writer|reader" },
  "records": { "<coll>": { "<id>": { "<field>": <value> } } },
  "texts":   { "<coll>": { "<id>": { "<field>": "<string>" } } } }
```
Members with role `none` are omitted. Byte strings render as `{"$hex": "<hex>"}`. Records and texts of
deleted records are omitted; a text field appears only if at least one valid `text.ins` exists for it
(possibly with empty visible text); a record appears only if it exists per §6. JSON object keys are
sorted when serialised.

## 9. Sync selection
Given remote vector `rv`, the sender sends every op `x` with `x.seq > rv[x.author]`, in an order in
which every op follows its deps (local storage order satisfies this). Equivocating histories are not
detected by vectors alone; they are detected at ingest (§2).
