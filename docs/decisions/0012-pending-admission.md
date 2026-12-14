# 0012. Pending-op admission, transient refusals and resync

- **Status:** Accepted
- **Date:** 2026-12-14

## Context
Ops whose dependencies are unknown cannot be applied yet. The first implementation buffered any
such op up to a global cap of 10 000. Independent review reproduced a denial of service: any
peer allowed to send `ops` (even a reader) could fill the buffer with validly signed ops from
throwaway keys referencing fabricated deps, after which honest out-of-order ops were refused until
restart. A second review showed that a per-author *count* quota alone still let one writer
consume the whole *byte* budget, and that "re-request on missing deps" without backoff loops
forever when deps can never arrive (equivocation forks, clock-skew deferral).

## Options considered
1. Bigger global cap: postpones the attack, does not stop it.
2. Per-connection buffers: an attacker opens more connections; ops legitimately arrive via
   different peers than their deps.
3. Admission by authorship + per-author quotas + TTL, with refusals treated as transient and
   recovered by re-sync (chosen).
4. Reject all out-of-order ops and rely on sync order only: breaks multi-peer live forwarding.

## Decision
- Buffer only ops whose author is a writer (or higher) in the receiver's current state.
- Quotas: per author 2 000 ops and 8 MiB; total 10 000 ops and 64 MiB; TTL 10 min under pressure.
- `NotPendable`, `PendingFull` and `Deferred` are *transient*: not verdicts on the op, not
  reported as `invalid_op`. The receiver re-sends `sync` to that peer after 1 s, doubling to
  5 min while nothing is applied, and stops after 5 idle rounds for that session.
- Conformance replays re-offer transiently refused ops until no progress (semantics §2 rule 3);
  the wire format and test vectors are unchanged.
- Rust and TypeScript implement the same policy.

## Consequences
- Throwaway identities cannot consume buffer space; one misbehaving writer is limited to 1/8 of
  the byte budget and 1/5 of the count budget.
- Ops from a writer whose grant has not arrived yet are refused and fetched again by resync
  (a little extra latency/bandwidth in rare orderings).
- Ops depending on an equivocation fork the peer never saw are never applied there; resync
  gives up per session (documented in limitations).
