//! Generates `specifications/test-vectors/*.json`, the cross-language conformance suite.
//! Deterministic: fixed seeds, fixed timestamps. Run:
//!   cargo run -p meshcore-engine --example gen_vectors
#![allow(clippy::unwrap_used, clippy::expect_used)]
use meshcore_engine::{Ingested, Workspace};
use meshcore_proto::cbor::{self, Value};
use meshcore_proto::crypto::{self, domain};
use meshcore_proto::{
    Beacon, Body, DelRange, Identity, Message, Op, PeerId, Role, SignedOp, Ticket, WorkspaceId,
};
use serde_json::{json, Value as J};
use std::path::PathBuf;
use std::sync::Arc;

const NOW: u64 = 1_765_000_000_000; // fixed "wall clock" for vectors

fn hx(b: &[u8]) -> String {
    hex::encode(b)
}

/// Typed JSON form of an MDCBOR value (for cbor.json).
fn typed(v: &Value) -> J {
    match v {
        Value::Int(i) => json!({ "int": i }),
        Value::Bytes(b) => json!({ "bytes": hx(b) }),
        Value::Text(s) => json!({ "text": s }),
        Value::Array(a) => json!({ "array": a.iter().map(typed).collect::<Vec<_>>() }),
        Value::Map(m) => {
            json!({ "map": m.iter().map(|(k, v)| json!([k, typed(v)])).collect::<Vec<_>>() })
        }
        Value::Bool(b) => json!({ "bool": b }),
        Value::Null => json!({ "null": true }),
    }
}

/// Canonical state JSON (semantics §8): bytes as {"$hex"}; serde_json sorts object keys.
fn state_json(v: &Value) -> J {
    match v {
        Value::Int(i) => json!(i),
        Value::Bytes(b) => json!({ "$hex": hx(b) }),
        Value::Text(s) => json!(s),
        Value::Array(a) => J::Array(a.iter().map(state_json).collect()),
        Value::Map(m) => J::Object(m.iter().map(|(k, v)| (k.clone(), state_json(v))).collect()),
        Value::Bool(b) => json!(b),
        Value::Null => J::Null,
    }
}

fn ident(seed: u8) -> Identity {
    Identity::from_secret(&[seed; 32])
}

struct P {
    id: Identity,
    ws: Workspace,
    clock: u64,
}
impl P {
    fn genesis(seed: u8) -> P {
        let id = ident(seed);
        let nonce = [seed; 16];
        let wsid = WorkspaceId::derive(&id.peer_id(), &nonce);
        let mut p = P {
            id,
            ws: Workspace::new(wsid),
            clock: NOW,
        };
        let op = Op {
            ws: wsid,
            author: p.id.peer_id(),
            seq: 1,
            deps: vec![],
            ts: NOW * 1024,
            body: Body::Genesis {
                name: "vectors".into(),
                nonce,
            },
        };
        p.ws.ingest(SignedOp::sign(&p.id, op).unwrap(), NOW)
            .unwrap();
        p
    }
    fn join(seed: u8, ws: WorkspaceId) -> P {
        P {
            id: ident(seed),
            ws: Workspace::new(ws),
            clock: NOW,
        }
    }
    fn act(&mut self, body: Body) -> Arc<SignedOp> {
        self.clock += 1;
        let op = self.ws.prepare(self.id.peer_id(), body, self.clock);
        match self
            .ws
            .ingest(SignedOp::sign(&self.id, op).unwrap(), self.clock)
            .unwrap()
        {
            Ingested::Applied(v) => v[0].clone(),
            o => panic!("{o:?}"),
        }
    }
    fn sync_from(&mut self, other: &P) {
        for o in other.ws.ops_missing_from(&self.ws.version_vector()) {
            self.ws.ingest((*o).clone(), NOW + 1_000_000).unwrap();
        }
    }
    fn put(&mut self, coll: &str, id: &str, fields: Vec<(&str, Value)>) -> Arc<SignedOp> {
        self.act(Body::RecPut {
            coll: coll.into(),
            id: id.into(),
            fields: fields.into_iter().map(|(k, v)| (k.into(), v)).collect(),
        })
    }
}

fn scenario(
    name: &str,
    desc: &str,
    ops: Vec<Arc<SignedOp>>,
    ws: WorkspaceId,
    rejected: Vec<(SignedOp, &str)>,
) -> J {
    // Reverse delivery order to exercise pending buffering in consumers; transiently refused
    // ops are re-offered until no progress (semantics §2 rule 3).
    let mut fresh = Workspace::new(ws);
    let mut queue: Vec<Arc<SignedOp>> = ops.iter().rev().cloned().collect();
    while !queue.is_empty() {
        let before = queue.len();
        queue.retain(|o| match fresh.ingest((**o).clone(), NOW + 1_000_000) {
            Ok(_) => false,
            Err(e) if e.is_transient() => true,
            Err(e) => panic!("valid scenario op rejected: {e}"),
        });
        assert!(queue.len() < before, "no progress replaying scenario");
    }
    assert_eq!(fresh.pending_len(), 0);
    let st = state_json(&fresh.canonical_state());
    let mut rej = vec![];
    for (op, why) in rejected {
        let err = fresh
            .ingest(op.clone(), NOW + 1_000_000)
            .expect_err("must reject");
        assert_eq!(format!("{err:?}"), why);
        rej.push(json!({ "signed_op": hx(&op.encode()), "error": why }));
    }
    json!({
        "name": name, "description": desc, "now_ms": NOW + 1_000_000,
        "ops": ops.iter().map(|o| hx(&o.encode())).collect::<Vec<_>>(),
        "expected_state": st,
        "rejected_after": rej,
    })
}

fn main() {
    let out = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../specifications/test-vectors");
    std::fs::create_dir_all(&out).unwrap();
    let write = |name: &str, j: J| {
        let mut s = serde_json::to_string_pretty(&j).unwrap();
        s.push('\n');
        std::fs::write(out.join(name), s).unwrap();
        println!("wrote {name}");
    };

    // ---- cbor.json ----
    let valid: Vec<(&str, Value)> = vec![
        ("zero", Value::Int(0)),
        ("int23", Value::Int(23)),
        ("int24", Value::Int(24)),
        ("int255", Value::Int(255)),
        ("int256", Value::Int(256)),
        ("int65536", Value::Int(65536)),
        ("int2^32", Value::Int(1 << 32)),
        ("max_safe", Value::Int(cbor::MAX_SAFE_INT)),
        ("neg1", Value::Int(-1)),
        ("neg25", Value::Int(-25)),
        ("min_safe", Value::Int(-cbor::MAX_SAFE_INT)),
        ("empty_text", Value::text("")),
        ("unicode_text", Value::text("héllo 😀")),
        ("bytes", Value::bytes(vec![0, 1, 2, 255])),
        (
            "bool_null",
            Value::Array(vec![Value::Bool(false), Value::Bool(true), Value::Null]),
        ),
        (
            "map_key_order",
            Value::map([
                ("b", Value::Int(1)),
                ("aa", Value::Int(2)),
                ("a", Value::Int(3)),
                ("ab", Value::Int(4)),
            ]),
        ),
        (
            "nested",
            Value::map([(
                "x",
                Value::Array(vec![Value::map([("y", Value::bytes(vec![]))])]),
            )]),
        ),
    ];
    let invalid: Vec<(&str, &str, &str)> = vec![
        ("noncanonical_int", "1805", "non-shortest encoding"),
        ("noncanonical_len16", "190005", "non-shortest encoding"),
        ("float_half", "f90000", "forbidden"),
        ("tag", "c000", "forbidden"),
        ("indefinite_array", "9fff", "forbidden"),
        ("undefined", "f7", "forbidden"),
        ("trailing", "0000", "trailing bytes"),
        ("bad_utf8", "62fffe", "invalid utf-8"),
        ("unsorted_keys", "a2626161016162 02".trim(), "key order"),
        ("duplicate_keys", "a2616101616102", "key order"),
        ("int_key", "a10102", "key type"),
        ("int_2^53", "1b0020000000000000", "integer range"),
        ("neg_2^53", "3b001fffffffffffff", "integer range"),
        ("truncated", "62ff", "length"),
        ("huge_bytes_len", "5b0000000100000000", "length"),
        (
            "depth_17",
            "81818181818181818181818181818181818100",
            "depth",
        ),
    ];
    write(
        "cbor.json",
        json!({
            "description": "MDCBOR (protocol §1). valid: encode(value)==hex and decode(hex)==value. invalid: decode(hex) must fail.",
            "valid": valid.iter().map(|(n, v)| json!({ "name": n, "value": typed(v), "hex": hx(&cbor::encode(v)) })).collect::<Vec<_>>(),
            "invalid": invalid.iter().map(|(n, h, e)| json!({ "name": n, "hex": h.replace(' ', ""), "error": e })).collect::<Vec<_>>(),
        }),
    );
    for (_, h, _) in &invalid {
        assert!(
            cbor::decode(&hex::decode(h.replace(' ', "")).unwrap()).is_err(),
            "{h}"
        );
    }

    // ---- crypto.json ----
    let id = ident(1);
    let nonce = [1u8; 16];
    let ws = WorkspaceId::derive(&id.peer_id(), &nonce);
    let msg = b"meshcore test message";
    write(
        "crypto.json",
        json!({
            "description": "Identities from 32-byte seeds; domain-separated signatures (Ed25519, deterministic); BLAKE3 derivations.",
            "identities": ([1u8, 2, 3, 4, 5].iter().map(|s| json!({ "seed": hx(&[*s; 32]), "peer_id": ident(*s).peer_id().to_hex() })).collect::<Vec<_>>()),
            "workspace_id": { "owner": id.peer_id().to_hex(), "nonce": hx(&nonce), "ws": ws.to_hex() },
            "lan_tag": { "ws": ws.to_hex(), "tag": hx(&ws.lan_tag()) },
            "blob_hash": { "data": hx(b"hello blob"), "hash": hx(blake3::hash(b"hello blob").as_bytes()) },
            "signatures": [
                { "seed": hx(&[1; 32]), "domain": "meshcore/sig/op/v1", "msg": hx(msg), "sig": hx(&id.sign(domain::SIG_OP, msg)) },
                { "seed": hx(&[1; 32]), "domain": "meshcore/sig/noise/v1", "msg": hx(&[9; 32]), "sig": hx(&id.sign(domain::SIG_NOISE, &[9; 32])) }
            ],
            "op_id_domain": "meshcore/op/v1",
            "hash_concat_example": { "parts": [hx(b"meshcore/op/v1"), hx(b"abc")], "hash": hx(&crypto::hash(&[b"meshcore/op/v1", b"abc"])) }
        }),
    );

    // ---- ops.json + state scenarios ----
    let mut o = P::genesis(1);
    let wsid = o.ws.id();
    let mut w = P::join(2, wsid);
    let r = P::join(3, wsid);
    let m1 = o.act(Body::Member {
        peer: w.id.peer_id(),
        role: Role::Writer,
    });
    let m2 = o.act(Body::Member {
        peer: r.id.peer_id(),
        role: Role::Reader,
    });
    let p1 = o.put(
        "tasks",
        "t1",
        vec![
            ("title", Value::text("Write spec")),
            ("points", Value::Int(3)),
            ("tags", Value::Array(vec![Value::text("p1")])),
            (
                "blob",
                Value::map([
                    ("hash", Value::bytes(vec![7; 32])),
                    ("size", Value::Int(10)),
                ]),
            ),
        ],
    );
    w.sync_from(&o);
    let p2 = w.put(
        "tasks",
        "t1",
        vec![("title", Value::text("Write the spec"))],
    );
    let p3 = o.put(
        "tasks",
        "t1",
        vec![
            ("points", Value::Int(5)),
            ("done", Value::Bool(false)),
            ("note", Value::Null),
        ],
    );
    o.sync_from(&w);
    let t1 = o.act(Body::TextIns {
        coll: "pages".into(),
        id: "home".into(),
        field: "body".into(),
        after: None,
        text: "Hello world".into(),
    });
    w.sync_from(&o);
    let b1 = o.ws.text_insert_body("pages", "home", "body", 5, ", dear");
    let t2 = o.act(b1);
    let b2 = w.ws.text_insert_body("pages", "home", "body", 11, "!");
    let t3 = w.act(b2);
    let d1 =
        w.ws.text_delete_body("pages", "home", "body", 0, 1)
            .unwrap();
    let t4 = w.act(d1);
    o.sync_from(&w);
    w.sync_from(&o);
    let del = o.act(Body::RecDel {
        coll: "tasks".into(),
        id: "gone".into(),
    });
    let all: Vec<Arc<SignedOp>> = o.ws.ops().cloned().collect();
    let genesis = all[0].clone();

    let desc = |s: &Arc<SignedOp>| -> J {
        json!({ "signed_op": hx(&s.encode()), "op_bytes": hx(&s.op_bytes), "op_id": s.id.to_hex(), "author": s.op.author.to_hex(),
                "seq": s.op.seq, "ts": s.op.ts, "kind": s.op.body.kind(), "op_typed": typed(&cbor::decode(&s.op_bytes).unwrap()) })
    };
    // Must-reject signed ops (stateless).
    let mut bad_sig = (*p1).clone();
    bad_sig.sig[0] ^= 1;
    let unknown_key = {
        let mut v = p1.op.to_value();
        if let Value::Map(m) = &mut v {
            m.push(("extra".into(), Value::Null));
        }
        let ob = cbor::encode(&v);
        cbor::encode(&Value::map([
            ("op", Value::bytes(ob.clone())),
            ("sig", Value::bytes(id.sign(domain::SIG_OP, &ob).to_vec())),
        ]))
    };
    let raw_signed = |op: &Op| {
        let ob = cbor::encode(&op.to_value());
        cbor::encode(&Value::map([
            ("op", Value::bytes(ob.clone())),
            ("sig", Value::bytes(id.sign(domain::SIG_OP, &ob).to_vec())),
        ]))
    };
    let unsorted_deps = raw_signed(&Op {
        deps: vec![p1.id, genesis.id]
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect(),
        ..p3.op.clone()
    });
    let mut two = vec![p1.id, genesis.id];
    two.sort();
    two.reverse();
    let unsorted_deps2 = raw_signed(&Op {
        deps: two,
        ..p3.op.clone()
    });
    let _ = unsorted_deps;
    let reserved_field = raw_signed(&Op {
        body: Body::RecPut {
            coll: "c".into(),
            id: "x".into(),
            fields: vec![("_x".into(), Value::Int(1))],
        },
        ..p3.op.clone()
    });
    let zero_seq = raw_signed(&Op {
        seq: 0,
        ..p3.op.clone()
    });
    let forged_genesis = raw_signed(&Op {
        ws: WorkspaceId([0; 32]),
        ..genesis.op.clone()
    });
    let no_deps = raw_signed(&Op {
        deps: vec![],
        ..p3.op.clone()
    });
    let bad_role = {
        let mut v = m1.op.to_value();
        if let Value::Map(m) = &mut v {
            for (k, b) in m.iter_mut() {
                if k == "body" {
                    *b = Value::map([
                        ("t", Value::text("member")),
                        ("peer", Value::bytes(vec![2; 32])),
                        ("role", Value::text("owner")),
                    ]);
                }
            }
        }
        let ob = cbor::encode(&v);
        cbor::encode(&Value::map([
            ("op", Value::bytes(ob.clone())),
            ("sig", Value::bytes(id.sign(domain::SIG_OP, &ob).to_vec())),
        ]))
    };
    let invalid_ops = vec![
        ("bad_signature", bad_sig.encode()),
        ("unknown_op_key", unknown_key),
        ("unsorted_deps", unsorted_deps2),
        ("reserved_field_name", reserved_field),
        ("zero_seq", zero_seq),
        ("genesis_ws_mismatch", forged_genesis),
        ("non_genesis_without_deps", no_deps),
        ("member_role_owner", bad_role),
    ];
    for (n, b) in &invalid_ops {
        assert!(SignedOp::decode(b).is_err(), "{n} must be rejected");
    }
    write(
        "ops.json",
        json!({
            "description": "Signed ops (protocol §3). valid: decode(signed_op) succeeds, op_id = H(domain||op_bytes), re-encode is identical. invalid: decode must fail.",
            "valid": all.iter().map(desc).collect::<Vec<_>>(),
            "invalid": invalid_ops.iter().map(|(n, b)| json!({ "name": n, "signed_op": hx(b) })).collect::<Vec<_>>(),
        }),
    );

    // ---- state scenarios ----
    let mut scenarios = vec![];
    // Rejections against the final state of scenario 1.
    let stranger = ident(9);
    let st_op = SignedOp::sign(
        &stranger,
        Op {
            ws: wsid,
            author: stranger.peer_id(),
            seq: 1,
            deps: vec![genesis.id],
            ts: genesis.op.ts + 5,
            body: Body::RecPut {
                coll: "x".into(),
                id: "y".into(),
                fields: vec![("a".into(), Value::Int(1))],
            },
        },
    )
    .unwrap();
    let rd_op = SignedOp::sign(
        &r.id,
        Op {
            ws: wsid,
            author: r.id.peer_id(),
            seq: 1,
            deps: vec![m2.id],
            ts: m2.op.ts + 5,
            body: Body::RecPut {
                coll: "x".into(),
                id: "y".into(),
                fields: vec![("a".into(), Value::Int(1))],
            },
        },
    )
    .unwrap();
    let eq_op = SignedOp::sign(
        &o.id,
        Op {
            ts: p1.op.ts + 1,
            body: Body::RecDel {
                coll: "z".into(),
                id: "z".into(),
            },
            ..p1.op.clone()
        },
    )
    .unwrap();
    let gap_op = SignedOp::sign(
        &o.id,
        Op {
            seq: 99,
            deps: vec![del.id],
            ts: del.op.ts + 1,
            ..del.op.clone()
        },
    )
    .unwrap();
    let ts_op = SignedOp::sign(
        &w.id,
        Op {
            ws: wsid,
            author: w.id.peer_id(),
            seq: t4.op.seq + 1,
            deps: vec![t4.id],
            ts: t4.op.ts,
            body: Body::RecDel {
                coll: "a".into(),
                id: "b".into(),
            },
        },
    )
    .unwrap();
    let badref = SignedOp::sign(
        &w.id,
        Op {
            ws: wsid,
            author: w.id.peer_id(),
            seq: t4.op.seq + 1,
            deps: vec![t4.id],
            ts: t4.op.ts + 1,
            body: Body::TextDel {
                coll: "pages".into(),
                id: "home".into(),
                field: "body".into(),
                ranges: vec![DelRange {
                    op: t1.id,
                    start: 10,
                    len: 5,
                }],
            },
        },
    )
    .unwrap();
    let wgrant = SignedOp::sign(
        &w.id,
        Op {
            ws: wsid,
            author: w.id.peer_id(),
            seq: t4.op.seq + 1,
            deps: vec![t4.id],
            ts: t4.op.ts + 1,
            body: Body::Member {
                peer: stranger.peer_id(),
                role: Role::Writer,
            },
        },
    )
    .unwrap();
    let _ = (&p2, &p3, &t2, &t3);
    scenarios.push(scenario(
        "records_text_membership",
        "Owner adds writer+reader; concurrent LWW record edits; concurrent RGA text edits incl. unicode-free delete; a delete of a never-created record.",
        all.clone(),
        wsid,
        vec![(st_op, "Unauthorized"), (rd_op, "Unauthorized"), (eq_op, "Equivocation"), (gap_op, "ChainBroken"), (ts_op, "TsNotMonotonic"), (badref, "BadTextRef"), (wgrant, "Unauthorized")],
    ));

    // Scenario 2: revocation wins.
    let mut o = P::genesis(4);
    let ws2 = o.ws.id();
    let mut w = P::join(5, ws2);
    o.act(Body::Member {
        peer: w.id.peer_id(),
        role: Role::Writer,
    });
    w.sync_from(&o);
    w.put("doc", "before", vec![("v", Value::text("kept"))]);
    o.sync_from(&w);
    o.act(Body::Member {
        peer: w.id.peer_id(),
        role: Role::None,
    });
    w.put("doc", "concurrent", vec![("v", Value::text("discarded"))]);
    w.act(Body::TextIns {
        coll: "doc".into(),
        id: "before".into(),
        field: "body".into(),
        after: None,
        text: "ghost".into(),
    });
    o.sync_from(&w);
    o.put("doc", "after", vec![("v", Value::text("owner"))]);
    scenarios.push(scenario(
        "revocation_wins",
        "Writer's ops concurrent with its revocation are ineffective; earlier ops remain.",
        o.ws.ops().cloned().collect(),
        ws2,
        vec![],
    ));

    // Scenario 3: remove-wins + concurrent membership (most restrictive) + admin grants + unicode text.
    let mut o = P::genesis(6);
    let ws3 = o.ws.id();
    let mut a = P::join(7, ws3);
    let tgt = ident(8).peer_id();
    o.act(Body::Member {
        peer: a.id.peer_id(),
        role: Role::Admin,
    });
    a.sync_from(&o);
    o.act(Body::Member {
        peer: tgt,
        role: Role::Writer,
    });
    a.act(Body::Member {
        peer: tgt,
        role: Role::Reader,
    });
    a.put("c", "r", vec![("f", Value::Int(1))]);
    o.sync_from(&a);
    a.sync_from(&o);
    o.act(Body::RecDel {
        coll: "c".into(),
        id: "r".into(),
    });
    a.put("c", "r", vec![("f", Value::Int(2))]);
    let b = a.ws.text_insert_body("c", "u", "t", 0, "é😀x");
    a.act(b);
    let d = a.ws.text_delete_body("c", "u", "t", 1, 1).unwrap();
    a.act(d);
    o.sync_from(&a);
    let _ = PeerId([0; 32]);
    scenarios.push(scenario("remove_wins_and_roles", "Remove-wins delete vs concurrent put; concurrent grants resolve to most restrictive; unicode scalar indexing.", o.ws.ops().cloned().collect(), ws3, vec![]));
    write(
        "state.json",
        json!({ "description": "Replay ops (any order) into a fresh replica of the genesis workspace; canonical state (semantics §8) must equal expected_state; rejected_after ops must then be rejected with the given error.", "scenarios": scenarios }),
    );

    // ---- messages.json ----
    let msgs = vec![
        (
            "hello",
            Message::Hello {
                versions: vec![1],
                agent: "meshcore-rs/0.1".into(),
            },
        ),
        (
            "sync",
            Message::Sync {
                ws: wsid,
                vv: vec![(ident(1).peer_id(), 7), (ident(2).peer_id(), 3)]
                    .into_iter()
                    .collect::<std::collections::BTreeMap<_, _>>()
                    .into_iter()
                    .collect(),
            },
        ),
        (
            "ops",
            Message::Ops {
                ws: wsid,
                ops: vec![genesis.encode()],
            },
        ),
        ("synced", Message::Synced { ws: wsid }),
        (
            "blob_get",
            Message::BlobGet {
                ws: wsid,
                hash: [7; 32],
            },
        ),
        (
            "blob_data",
            Message::BlobData {
                ws: wsid,
                hash: [7; 32],
                offset: 0,
                total: 3,
                data: vec![1, 2, 3],
            },
        ),
        (
            "blob_missing",
            Message::BlobMissing {
                ws: wsid,
                hash: [7; 32],
            },
        ),
        (
            "error",
            Message::error("not_member", Some(wsid), "peer is not a member"),
        ),
        ("ping", Message::Ping { n: 42 }),
        ("pong", Message::Pong { n: 42 }),
    ];
    let proof_sig = ident(1).sign(domain::SIG_NOISE, &[9; 32]);
    let ticket = Ticket {
        ws: wsid,
        peer: ident(1).peer_id(),
        addrs: vec!["tcp://127.0.0.1:7400".into(), "ws://127.0.0.1:7401".into()],
    };
    let beacon = Beacon {
        peer: ident(1).peer_id(),
        port: 7400,
        tags: vec![wsid.lan_tag()],
    };
    write(
        "messages.json",
        json!({
            "description": "Session messages (protocol §4.4), identity proof (§4.2), ticket (§5), beacon (§6).",
            "messages": msgs.iter().map(|(n, m)| json!({ "name": n, "hex": hx(&m.encode()), "typed": typed(&cbor::decode(&m.encode()).unwrap()) })).collect::<Vec<_>>(),
            "unknown_type": { "hex": hx(&cbor::encode(&Value::map([("t", Value::text("future.msg")), ("x", Value::Int(1))]))), "note": "must be ignored, not rejected" },
            "identity_proof": { "noise_static": hx(&[9; 32]), "seed": hx(&[1; 32]), "hex": hx(&meshcore_proto::IdentityProof { id: ident(1).peer_id(), sig: proof_sig }.encode()) },
            "ticket": { "text": ticket.encode(), "ws": wsid.to_hex(), "peer": ident(1).peer_id().to_hex(), "addrs": ticket.addrs },
            "beacon": { "hex": hx(&beacon.encode()) },
        }),
    );
}
