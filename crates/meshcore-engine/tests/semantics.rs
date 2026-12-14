#![allow(clippy::unwrap_used)] // tests: panics are failures
//! Semantics tests (specifications/protocol/semantics.md) including convergence properties.
use meshcore_engine::{IngestError, Ingested, Workspace};
use meshcore_proto::cbor;
use meshcore_proto::{Body, Identity, Op, OpId, PeerId, Role, SignedOp, Value, WorkspaceId};
use proptest::prelude::*;
use std::sync::Arc;

const NOW: u64 = 1_700_000_000_000;

struct Peer {
    id: Identity,
    ws: Workspace,
    clock: u64,
}

impl Peer {
    fn new(seed: u8, ws: WorkspaceId) -> Self {
        Peer {
            id: Identity::from_secret(&[seed; 32]),
            ws: Workspace::new(ws),
            clock: NOW,
        }
    }
    fn pid(&self) -> PeerId {
        self.id.peer_id()
    }
    fn act(&mut self, body: Body) -> Result<Arc<SignedOp>, IngestError> {
        self.clock += 1;
        let op = self.ws.prepare(self.pid(), body, self.clock);
        let s = SignedOp::sign(&self.id, op).expect("sign");
        match self.ws.ingest(s, self.clock)? {
            Ingested::Applied(v) => Ok(v[0].clone()),
            other => panic!("local op not applied: {other:?}"),
        }
    }
    fn recv_all(&mut self, from: &Peer) {
        for o in from.ws.ops_missing_from(&self.ws.version_vector()) {
            let _ = self.ws.ingest((*o).clone(), NOW + 10_000);
        }
    }
    fn put(
        &mut self,
        coll: &str,
        id: &str,
        k: &str,
        v: Value,
    ) -> Result<Arc<SignedOp>, IngestError> {
        self.act(Body::RecPut {
            coll: coll.into(),
            id: id.into(),
            fields: vec![(k.into(), v)],
        })
    }
    fn member(&mut self, peer: PeerId, role: Role) -> Result<Arc<SignedOp>, IngestError> {
        self.act(Body::Member { peer, role })
    }
}

fn genesis_peer(seed: u8) -> Peer {
    let id = Identity::from_secret(&[seed; 32]);
    let nonce = [seed; 16];
    let ws = WorkspaceId::derive(&id.peer_id(), &nonce);
    let mut p = Peer {
        id,
        ws: Workspace::new(ws),
        clock: NOW,
    };
    let g = Op {
        ws,
        author: p.pid(),
        seq: 1,
        deps: vec![],
        ts: NOW * 1024,
        body: Body::Genesis {
            name: "test".into(),
            nonce,
        },
    };
    let s = SignedOp::sign(&p.id, g).expect("genesis");
    p.ws.ingest(s, NOW).expect("ingest genesis");
    p
}

fn state_bytes(ws: &mut Workspace) -> Vec<u8> {
    cbor::encode(&ws.canonical_state())
}

#[test]
fn lww_and_membership() {
    let mut o = genesis_peer(1);
    let mut w = Peer::new(2, o.ws.id());
    o.member(w.pid(), Role::Writer).unwrap();
    w.recv_all(&o);
    assert_eq!(w.ws.role(&w.pid()), Role::Writer);
    o.put("tasks", "t1", "title", Value::text("from owner"))
        .unwrap();
    w.put("tasks", "t1", "title", Value::text("from writer"))
        .unwrap();
    o.recv_all(&w);
    w.recv_all(&o);
    assert_eq!(state_bytes(&mut o.ws), state_bytes(&mut w.ws));
    // Writer's op has higher HLC (it saw nothing of owner's put but clock advanced equally);
    // whichever wins, both agree.
    let a = o.ws.state().get("tasks", "t1").unwrap();
    let b = w.ws.state().get("tasks", "t1").unwrap();
    assert_eq!(a, b);
}

#[test]
fn security_unauthorized_ops_rejected() {
    let mut o = genesis_peer(1);
    let mut stranger = Peer::new(9, o.ws.id());
    stranger.recv_all(&o);
    assert_eq!(
        stranger.put("c", "r", "f", Value::Int(1)).unwrap_err(),
        IngestError::Unauthorized
    );
    let mut r = Peer::new(3, o.ws.id());
    o.member(r.pid(), Role::Reader).unwrap();
    r.recv_all(&o);
    assert_eq!(
        r.put("c", "r", "f", Value::Int(1)).unwrap_err(),
        IngestError::Unauthorized
    );
    let mut w = Peer::new(4, o.ws.id());
    o.member(w.pid(), Role::Writer).unwrap();
    w.recv_all(&o);
    assert_eq!(
        w.member(r.pid(), Role::Writer).unwrap_err(),
        IngestError::Unauthorized
    );
    let mut a = Peer::new(5, o.ws.id());
    let a2 = Peer::new(6, o.ws.id());
    o.member(a.pid(), Role::Admin).unwrap();
    o.member(a2.pid(), Role::Admin).unwrap();
    a.recv_all(&o);
    assert_eq!(
        a.member(r.pid(), Role::Admin).unwrap_err(),
        IngestError::Unauthorized,
        "admin cannot grant admin"
    );
    assert_eq!(
        a.member(a2.pid(), Role::None).unwrap_err(),
        IngestError::Unauthorized,
        "admin cannot demote admin"
    );
    assert_eq!(
        a.member(o.pid(), Role::None).unwrap_err(),
        IngestError::Unauthorized,
        "nobody targets owner"
    );
    a.member(r.pid(), Role::Writer).unwrap();
    assert_eq!(a.ws.role(&r.pid()), Role::Writer);
}

#[test]
fn security_revocation_wins_over_concurrent_writes() {
    let mut o = genesis_peer(1);
    let mut w = Peer::new(2, o.ws.id());
    o.member(w.pid(), Role::Writer).unwrap();
    w.recv_all(&o);
    w.put("doc", "a", "v", Value::text("before")).unwrap();
    o.recv_all(&w);
    // Concurrently: owner revokes; writer (offline) keeps writing.
    o.member(w.pid(), Role::None).unwrap();
    w.put("doc", "b", "v", Value::text("concurrent")).unwrap();
    o.recv_all(&w);
    w.recv_all(&o);
    let wp = w.pid();
    for ws in [&mut o.ws, &mut w.ws] {
        assert!(
            ws.state().get("doc", "a").is_some(),
            "ops before revocation stay effective"
        );
        assert!(
            ws.state().get("doc", "b").is_none(),
            "concurrent ops of revoked writer are ineffective"
        );
        assert_eq!(ws.role(&wp), Role::None);
    }
    assert_eq!(state_bytes(&mut o.ws), state_bytes(&mut w.ws));
    // After seeing the revocation, further writes are rejected outright.
    assert_eq!(
        w.put("doc", "c", "v", Value::Int(1)).unwrap_err(),
        IngestError::Unauthorized
    );
}

#[test]
fn concurrent_member_changes_most_restrictive_wins() {
    let mut o = genesis_peer(1);
    let mut a = Peer::new(2, o.ws.id());
    let target = Identity::from_secret(&[7; 32]).peer_id();
    o.member(a.pid(), Role::Admin).unwrap();
    a.recv_all(&o);
    o.member(target, Role::Writer).unwrap();
    a.member(target, Role::Reader).unwrap();
    o.recv_all(&a);
    a.recv_all(&o);
    assert_eq!(o.ws.role(&target), Role::Reader);
    assert_eq!(a.ws.role(&target), Role::Reader);
}

#[test]
fn security_equivocation_and_chain_rules() {
    let mut o = genesis_peer(1);
    let g = o.ws.ops().next().unwrap().clone();
    let a = o.put("c", "r", "f", Value::Int(1)).unwrap();
    // Same seq, different content.
    let forged = Op {
        ts: a.op.ts + 5,
        ..a.op.clone()
    };
    let forged = SignedOp::sign(
        &o.id,
        Op {
            body: Body::RecDel {
                coll: "c".into(),
                id: "r".into(),
            },
            ..forged
        },
    )
    .unwrap();
    assert_eq!(
        o.ws.ingest(forged, NOW).unwrap_err(),
        IngestError::Equivocation
    );
    // Seq gap.
    let gap = Op {
        seq: 5,
        deps: vec![a.id],
        ts: a.op.ts + 10,
        ..a.op.clone()
    };
    assert_eq!(
        o.ws.ingest(SignedOp::sign(&o.id, gap).unwrap(), NOW)
            .unwrap_err(),
        IngestError::ChainBroken
    );
    // ts not after deps.
    let back = Op {
        seq: 3,
        deps: vec![a.id],
        ts: a.op.ts,
        ..a.op.clone()
    };
    assert_eq!(
        o.ws.ingest(SignedOp::sign(&o.id, back).unwrap(), NOW)
            .unwrap_err(),
        IngestError::TsNotMonotonic
    );
    // Second genesis for same ws impossible; duplicate is a no-op.
    assert_eq!(o.ws.ingest((*g).clone(), NOW).unwrap(), Ingested::Duplicate);
    // Far future deferred.
    let fut = Op {
        seq: 3,
        deps: vec![a.id],
        ts: (NOW + 2 * 86_400_000) * 1024,
        ..a.op.clone()
    };
    assert_eq!(
        o.ws.ingest(SignedOp::sign(&o.id, fut).unwrap(), NOW)
            .unwrap_err(),
        IngestError::Deferred
    );
}

/// An op with a dependency that does not exist, signed by `id` (its deps can never arrive).
fn orphan(id: &Identity, ws: WorkspaceId, seq: u64, salt: u64) -> SignedOp {
    let mut dep = [0xEE; 32];
    dep[..8].copy_from_slice(&salt.to_be_bytes());
    let op = Op {
        ws,
        author: id.peer_id(),
        seq,
        deps: vec![OpId(dep)],
        ts: (NOW + 5) * 1024,
        body: Body::RecPut {
            coll: "x".into(),
            id: "y".into(),
            fields: vec![("k".into(), Value::Int(1))],
        },
    };
    SignedOp::sign(id, op).unwrap()
}

#[test]
fn security_pending_buffer_cannot_be_flooded() {
    let mut a = genesis_peer(1);
    let ws = a.ws.id();
    let w = Identity::from_secret(&[9; 32]);
    a.member(w.peer_id(), Role::Writer).unwrap();
    let mut b = Peer::new(2, ws);
    b.recv_all(&a);
    // 1. Throwaway identities (not members) with fabricated deps are never buffered.
    for i in 0..3_000u64 {
        let junk = Identity::from_secret(&{
            let mut k = [7u8; 32];
            k[..8].copy_from_slice(&i.to_be_bytes());
            k
        });
        assert_eq!(
            b.ws.ingest(orphan(&junk, ws, 1, i), NOW),
            Err(IngestError::NotPendable)
        );
    }
    assert_eq!(b.ws.pending_len(), 0);
    // 2. A misbehaving writer is capped by its own per-author quota ...
    let mut capped = false;
    for i in 0..(meshcore_engine::MAX_PENDING_PER_AUTHOR as u64 + 10) {
        match b.ws.ingest(orphan(&w, ws, 2 + i, i), NOW) {
            Ok(Ingested::Pending) => {}
            Err(IngestError::PendingFull) => capped = true,
            other => panic!("unexpected {other:?}"),
        }
    }
    assert!(capped);
    assert_eq!(b.ws.pending_len(), meshcore_engine::MAX_PENDING_PER_AUTHOR);
    // 3. ... so honest out-of-order ops from other members are still buffered and applied.
    let p1 = a.put("t", "1", "v", Value::Int(1)).unwrap();
    let p2 = a.put("t", "1", "v", Value::Int(2)).unwrap();
    assert_eq!(b.ws.ingest((*p2).clone(), NOW + 10), Ok(Ingested::Pending));
    match b.ws.ingest((*p1).clone(), NOW + 10).unwrap() {
        Ingested::Applied(v) => assert_eq!(v.len(), 2),
        other => panic!("expected both applied, got {other:?}"),
    }
    // 4. Orphans whose deps never arrive expire under pressure after the TTL.
    let later = NOW + meshcore_engine::PENDING_TTL_MS + 1;
    assert!(matches!(
        b.ws.ingest(orphan(&w, ws, 5_000, 1), later),
        Ok(Ingested::Pending)
    ));
    assert_eq!(
        b.ws.pending_len(),
        1,
        "expired orphans evicted, new one buffered"
    );
}

#[test]
fn security_one_writer_cannot_starve_pending_bytes() {
    let mut a = genesis_peer(1);
    let ws = a.ws.id();
    let w = Identity::from_secret(&[9; 32]);
    a.member(w.peer_id(), Role::Writer).unwrap();
    let mut b = Peer::new(2, ws);
    b.recv_all(&a);
    // Near-maximum-size orphans from one writer hit its byte quota (1/8 of the budget) ...
    let big = |seq: u64| {
        let mut dep = [0xEE; 32];
        dep[..8].copy_from_slice(&seq.to_be_bytes());
        let op = Op {
            ws,
            author: w.peer_id(),
            seq,
            deps: vec![OpId(dep)],
            ts: (NOW + 5) * 1024,
            body: Body::RecPut {
                coll: "x".into(),
                id: "y".into(),
                fields: vec![("k".into(), Value::Bytes(vec![7; 200_000]))],
            },
        };
        SignedOp::sign(&w, op).unwrap()
    };
    let mut refused = 0;
    for seq in 2..200 {
        if b.ws.ingest(big(seq), NOW) == Err(IngestError::PendingFull) {
            refused += 1;
        }
    }
    assert!(
        refused > 100,
        "byte quota must cap a single writer (refused {refused})"
    );
    assert!(b.ws.pending_len() * 200_000 <= meshcore_engine::MAX_PENDING_BYTES_PER_AUTHOR);
    // ... and the owner's honest out-of-order op is still buffered.
    let p1 = a.put("t", "1", "v", Value::Int(1)).unwrap();
    let p2 = a.put("t", "1", "v", Value::Int(2)).unwrap();
    assert_eq!(b.ws.ingest((*p2).clone(), NOW + 10), Ok(Ingested::Pending));
    assert!(
        matches!(b.ws.ingest((*p1).clone(), NOW + 10), Ok(Ingested::Applied(v)) if v.len() == 2)
    );
}

#[test]
fn remove_wins_delete() {
    let mut o = genesis_peer(1);
    let mut w = Peer::new(2, o.ws.id());
    o.member(w.pid(), Role::Writer).unwrap();
    o.put("c", "r", "f", Value::Int(1)).unwrap();
    w.recv_all(&o);
    o.act(Body::RecDel {
        coll: "c".into(),
        id: "r".into(),
    })
    .unwrap();
    w.put("c", "r", "f", Value::Int(2)).unwrap(); // concurrent, later ts
    o.recv_all(&w);
    w.recv_all(&o);
    assert!(o.ws.state().get("c", "r").is_none());
    assert!(w.ws.state().get("c", "r").is_none());
}

#[test]
fn text_concurrent_edits_converge() {
    let mut o = genesis_peer(1);
    let mut w = Peer::new(2, o.ws.id());
    o.member(w.pid(), Role::Writer).unwrap();
    let b = o.ws.text_insert_body("doc", "d", "body", 0, "Hello world");
    o.act(b).unwrap();
    w.recv_all(&o);
    let b1 = o.ws.text_insert_body("doc", "d", "body", 5, ", dear");
    o.act(b1).unwrap();
    let b2 = w.ws.text_insert_body("doc", "d", "body", 11, "!");
    w.act(b2).unwrap();
    let d = w.ws.text_delete_body("doc", "d", "body", 0, 1).unwrap();
    w.act(d).unwrap();
    o.recv_all(&w);
    w.recv_all(&o);
    let t1 = o.ws.state().text("doc", "d", "body").unwrap();
    let t2 = w.ws.state().text("doc", "d", "body").unwrap();
    assert_eq!(t1, t2);
    assert_eq!(t1, "ello, dear world!");
    // Unicode scalar indexing.
    let e = o.ws.text_insert_body("doc", "d", "body", 0, "é😀");
    o.act(e).unwrap();
    assert_eq!(
        o.ws.state().text("doc", "d", "body").unwrap(),
        "é😀ello, dear world!"
    );
    let del = o.ws.text_delete_body("doc", "d", "body", 1, 1).unwrap();
    o.act(del).unwrap();
    assert_eq!(
        o.ws.state().text("doc", "d", "body").unwrap(),
        "éello, dear world!"
    );
}

#[test]
fn security_bad_text_refs_rejected() {
    let mut o = genesis_peer(1);
    let ins = o
        .act(Body::TextIns {
            coll: "d".into(),
            id: "x".into(),
            field: "b".into(),
            after: None,
            text: "abc".into(),
        })
        .unwrap();
    let bad = Body::TextDel {
        coll: "d".into(),
        id: "x".into(),
        field: "other".into(),
        ranges: vec![meshcore_proto::DelRange {
            op: ins.id,
            start: 0,
            len: 1,
        }],
    };
    assert_eq!(o.act(bad).unwrap_err(), IngestError::BadTextRef);
    let oob = Body::TextDel {
        coll: "d".into(),
        id: "x".into(),
        field: "b".into(),
        ranges: vec![meshcore_proto::DelRange {
            op: ins.id,
            start: 2,
            len: 2,
        }],
    };
    assert_eq!(o.act(oob).unwrap_err(), IngestError::BadTextRef);
}

// ---------- convergence property ----------

#[derive(Clone, Debug)]
enum Action {
    Put {
        peer: usize,
        rec: u8,
        field: u8,
        val: i64,
    },
    Del {
        peer: usize,
        rec: u8,
    },
    Ins {
        peer: usize,
        pos: usize,
        text: String,
    },
    TDel {
        peer: usize,
        pos: usize,
        len: usize,
    },
    Role {
        peer: usize,
        target: usize,
        role: u8,
    },
    Sync {
        a: usize,
        b: usize,
    },
}

fn arb_action() -> impl Strategy<Value = Action> {
    prop_oneof![
        4 => (0..4usize, 0..4u8, 0..3u8, -5..5i64).prop_map(|(peer, rec, field, val)| Action::Put { peer, rec, field, val }),
        1 => (0..4usize, 0..4u8).prop_map(|(peer, rec)| Action::Del { peer, rec }),
        4 => (0..4usize, 0..20usize, "[a-z]{1,4}").prop_map(|(peer, pos, text)| Action::Ins { peer, pos, text }),
        2 => (0..4usize, 0..20usize, 1..4usize).prop_map(|(peer, pos, len)| Action::TDel { peer, pos, len }),
        1 => (0..4usize, 1..4usize, 0..4u8).prop_map(|(peer, target, role)| Action::Role { peer, target, role }),
        3 => (0..4usize, 0..4usize).prop_map(|(a, b)| Action::Sync { a, b }),
    ]
}

fn run_history(actions: &[Action]) -> (Vec<Arc<SignedOp>>, Vec<u8>, WorkspaceId) {
    let mut o = genesis_peer(1);
    let ws = o.ws.id();
    let mut peers = vec![];
    for i in 2..5u8 {
        let p = Peer::new(i, ws);
        o.member(p.pid(), if i == 4 { Role::Admin } else { Role::Writer })
            .unwrap();
        peers.push(p);
    }
    for p in peers.iter_mut() {
        p.recv_all(&o);
    }
    peers.insert(0, o);
    for a in actions {
        let _ = match a {
            Action::Put {
                peer,
                rec,
                field,
                val,
            } => peers[*peer]
                .put(
                    "c",
                    &format!("r{rec}"),
                    &format!("f{field}"),
                    Value::Int(*val),
                )
                .map(|_| ()),
            Action::Del { peer, rec } => peers[*peer]
                .act(Body::RecDel {
                    coll: "c".into(),
                    id: format!("r{rec}"),
                })
                .map(|_| ()),
            Action::Ins { peer, pos, text } => {
                let b = peers[*peer]
                    .ws
                    .text_insert_body("d", "doc", "body", *pos, text);
                peers[*peer].act(b).map(|_| ())
            }
            Action::TDel { peer, pos, len } => match peers[*peer]
                .ws
                .text_delete_body("d", "doc", "body", *pos, *len)
            {
                Some(b) => peers[*peer].act(b).map(|_| ()),
                None => Ok(()),
            },
            Action::Role { peer, target, role } => {
                let r = [Role::None, Role::Reader, Role::Writer, Role::Admin][*role as usize];
                let t = peers[*target].pid();
                peers[*peer].member(t, r).map(|_| ())
            }
            Action::Sync { a, b } => {
                if a != b {
                    let (x, y) = if a < b {
                        let (l, r) = peers.split_at_mut(*b);
                        (&mut l[*a], &r[0])
                    } else {
                        let (l, r) = peers.split_at_mut(*a);
                        (&mut r[0], &l[*b])
                    };
                    x.recv_all(y);
                }
                Ok(())
            }
        };
    }
    // Full mesh exchange, then everyone must agree.
    for _ in 0..2 {
        for i in 0..peers.len() {
            for j in 0..peers.len() {
                if i != j {
                    let (x, y) = if i < j {
                        let (l, r) = peers.split_at_mut(j);
                        (&mut l[i], &r[0])
                    } else {
                        let (l, r) = peers.split_at_mut(i);
                        (&mut r[0], &l[j])
                    };
                    x.recv_all(y);
                }
            }
        }
    }
    let reference = state_bytes(&mut peers[0].ws);
    for p in peers.iter_mut() {
        assert_eq!(
            state_bytes(&mut p.ws),
            reference,
            "replicas diverged after full exchange"
        );
    }
    (peers[0].ws.ops().cloned().collect(), reference, ws)
}

proptest! {
    #[test]
    fn convergence_under_any_delivery_order(actions in prop::collection::vec(arb_action(), 0..40), seed in any::<u64>()) {
        let (ops, reference, ws) = run_history(&actions);
        // Deliver the same op set to a fresh replica in a shuffled order with duplicates.
        let mut order: Vec<Arc<SignedOp>> = ops.iter().cloned().chain(ops.iter().take(5).cloned()).collect();
        let mut x = seed | 1;
        for i in (1..order.len()).rev() {
            x ^= x << 13; x ^= x >> 7; x ^= x << 17;
            order.swap(i, (x % (i as u64 + 1)) as usize);
        }
        // Ops refused with a transient error (e.g. missing deps from a not-yet-known writer) are
        // re-offered in later rounds, as the next sync would; anything else is a failure.
        let mut fresh = Workspace::new(ws);
        let mut round = 0;
        while !order.is_empty() {
            round += 1;
            prop_assert!(round <= ops.len() + 2, "no progress re-offering refused ops");
            let mut refused = vec![];
            for o in order {
                match fresh.ingest((*o).clone(), NOW + 10_000) {
                    Ok(_) => {}
                    Err(e) if e.is_transient() => refused.push(o),
                    Err(e) => prop_assert!(false, "unexpected rejection: {e}"),
                }
            }
            order = refused;
        }
        prop_assert_eq!(fresh.pending_len(), 0);
        prop_assert_eq!(fresh.len(), ops.len());
        prop_assert_eq!(state_bytes(&mut fresh), reference);
    }
}
