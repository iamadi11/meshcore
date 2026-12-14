#![allow(clippy::unwrap_used)] // tests: panics are failures
//! Conformance: the Rust implementation must pass every committed vector in
//! `specifications/test-vectors/` (the TypeScript SDK runs the same checks independently).
use meshcore_engine::Workspace;
use meshcore_proto::cbor::{self, CborError, Value};
use meshcore_proto::crypto::{domain, hash, verify};
use meshcore_proto::{
    Beacon, Identity, IdentityProof, Message, PeerId, SignedOp, Ticket, WorkspaceId,
};
use serde_json::{json, Value as J};
use std::path::PathBuf;

fn load(name: &str) -> J {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../specifications/test-vectors")
        .join(name);
    serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap()
}
fn unhex(s: &J) -> Vec<u8> {
    hex::decode(s.as_str().unwrap()).unwrap()
}
fn arr<const N: usize>(s: &J) -> [u8; N] {
    unhex(s).try_into().unwrap()
}

fn typed(t: &J) -> Value {
    let (k, v) = t.as_object().unwrap().iter().next().unwrap();
    match k.as_str() {
        "int" => Value::Int(v.as_i64().unwrap()),
        "bytes" => Value::Bytes(unhex(v)),
        "text" => Value::Text(v.as_str().unwrap().to_owned()),
        "bool" => Value::Bool(v.as_bool().unwrap()),
        "null" => Value::Null,
        "array" => Value::Array(v.as_array().unwrap().iter().map(typed).collect()),
        "map" => Value::Map(
            v.as_array()
                .unwrap()
                .iter()
                .map(|e| (e[0].as_str().unwrap().to_owned(), typed(&e[1])))
                .collect(),
        ),
        other => panic!("unknown typed value {other}"),
    }
}

fn to_typed(v: &Value) -> J {
    match v {
        Value::Int(i) => json!({ "int": i }),
        Value::Bytes(b) => json!({ "bytes": hex::encode(b) }),
        Value::Text(s) => json!({ "text": s }),
        Value::Bool(b) => json!({ "bool": b }),
        Value::Null => json!({ "null": true }),
        Value::Array(a) => json!({ "array": a.iter().map(to_typed).collect::<Vec<_>>() }),
        Value::Map(m) => {
            json!({ "map": m.iter().map(|(k, v)| json!([k, to_typed(v)])).collect::<Vec<_>>() })
        }
    }
}

/// Canonical state JSON (semantics §8).
fn state_json(v: &Value) -> J {
    match v {
        Value::Int(i) => json!(i),
        Value::Bytes(b) => json!({ "$hex": hex::encode(b) }),
        Value::Text(s) => json!(s),
        Value::Array(a) => J::Array(a.iter().map(state_json).collect()),
        Value::Map(m) => J::Object(m.iter().map(|(k, v)| (k.clone(), state_json(v))).collect()),
        Value::Bool(b) => json!(b),
        Value::Null => J::Null,
    }
}

/// Reason names used in `cbor.json`.
fn reason(e: &CborError) -> &'static str {
    match e {
        CborError::Forbidden(..) => "forbidden",
        CborError::NonCanonicalLength => "non-shortest encoding",
        CborError::Trailing => "trailing bytes",
        CborError::Utf8 => "invalid utf-8",
        CborError::KeyOrder => "key order",
        CborError::KeyType => "key type",
        CborError::IntRange => "integer range",
        CborError::Eof | CborError::Length => "length",
        CborError::Depth => "depth",
        CborError::TooManyEntries => "too many entries",
    }
}

#[test]
fn every_vector_file_is_covered() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../specifications/test-vectors");
    let known = [
        "cbor.json",
        "crypto.json",
        "ops.json",
        "state.json",
        "messages.json",
    ];
    for e in std::fs::read_dir(dir).unwrap() {
        let name = e.unwrap().file_name().into_string().unwrap();
        if name.ends_with(".json") {
            assert!(
                known.contains(&name.as_str()),
                "uncovered vector file {name}"
            );
        }
    }
}

#[test]
fn cbor_vectors() {
    let v = load("cbor.json");
    for c in v["valid"].as_array().unwrap() {
        let val = typed(&c["value"]);
        assert_eq!(hex::encode(cbor::encode(&val)), c["hex"], "{}", c["name"]);
        assert_eq!(
            to_typed(&cbor::decode(&unhex(&c["hex"])).unwrap()),
            c["value"],
            "{}",
            c["name"]
        );
    }
    for c in v["invalid"].as_array().unwrap() {
        let e = cbor::decode(&unhex(&c["hex"])).expect_err(c["name"].as_str().unwrap());
        assert_eq!(reason(&e), c["error"], "{}: got {e}", c["name"]);
    }
}

#[test]
fn crypto_vectors() {
    let v = load("crypto.json");
    for i in v["identities"].as_array().unwrap() {
        assert_eq!(
            Identity::from_secret(&arr(&i["seed"])).peer_id().to_hex(),
            i["peer_id"]
        );
    }
    for s in v["signatures"].as_array().unwrap() {
        let id = Identity::from_secret(&arr(&s["seed"]));
        let d = s["domain"].as_str().unwrap().as_bytes();
        let msg = unhex(&s["msg"]);
        let sig = id.sign(d, &msg);
        assert_eq!(hex::encode(sig), s["sig"]);
        assert!(verify(&id.peer_id(), d, &msg, &sig));
        assert!(!verify(&id.peer_id(), &[d, b"x"].concat(), &msg, &sig));
    }
    let w = &v["workspace_id"];
    let owner = PeerId(arr(&w["owner"]));
    assert_eq!(
        WorkspaceId::derive(&owner, &arr(&w["nonce"])).to_hex(),
        w["ws"]
    );
    let ws = WorkspaceId(arr(&v["lan_tag"]["ws"]));
    assert_eq!(hex::encode(ws.lan_tag()), v["lan_tag"]["tag"]);
    assert_eq!(
        hex::encode(blake3::hash(&unhex(&v["blob_hash"]["data"])).as_bytes()),
        v["blob_hash"]["hash"]
    );
    let parts: Vec<Vec<u8>> = v["hash_concat_example"]["parts"]
        .as_array()
        .unwrap()
        .iter()
        .map(unhex)
        .collect();
    let refs: Vec<&[u8]> = parts.iter().map(Vec::as_slice).collect();
    assert_eq!(hex::encode(hash(&refs)), v["hash_concat_example"]["hash"]);
    assert_eq!(
        v["op_id_domain"].as_str().unwrap().as_bytes(),
        domain::OP_ID
    );
}

#[test]
fn op_vectors() {
    let v = load("ops.json");
    for c in v["valid"].as_array().unwrap() {
        let s = SignedOp::decode(&unhex(&c["signed_op"])).unwrap();
        assert_eq!(hex::encode(&s.op_bytes), c["op_bytes"]);
        assert_eq!(s.id.to_hex(), c["op_id"]);
        assert_eq!(s.op.author.to_hex(), c["author"]);
        assert_eq!(s.op.seq, c["seq"].as_u64().unwrap());
        assert_eq!(s.op.ts, c["ts"].as_u64().unwrap());
        assert_eq!(s.op.body.kind(), c["kind"]);
        assert_eq!(to_typed(&cbor::decode(&s.op_bytes).unwrap()), c["op_typed"]);
        assert_eq!(hex::encode(cbor::encode(&s.op.to_value())), c["op_bytes"]);
        assert_eq!(hex::encode(s.encode()), c["signed_op"]);
    }
    for c in v["invalid"].as_array().unwrap() {
        assert!(
            SignedOp::decode(&unhex(&c["signed_op"])).is_err(),
            "{} must fail",
            c["name"]
        );
    }
}

#[test]
fn state_vectors() {
    let v = load("state.json");
    for sc in v["scenarios"].as_array().unwrap() {
        let name = sc["name"].as_str().unwrap();
        let now = sc["now_ms"].as_u64().unwrap();
        let ops: Vec<SignedOp> = sc["ops"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| SignedOp::decode(&unhex(h)).unwrap())
            .collect();
        let ws = ops[0].op.ws;
        // Reverse order, re-offering transient refusals (semantics §2 rule 3).
        let mut w = Workspace::new(ws);
        let mut queue: Vec<SignedOp> = ops.iter().rev().cloned().collect();
        while !queue.is_empty() {
            let before = queue.len();
            queue.retain(|o| match w.ingest(o.clone(), now) {
                Ok(_) => false,
                Err(e) if e.is_transient() => true,
                Err(e) => panic!("{name}: valid op rejected: {e}"),
            });
            assert!(queue.len() < before, "{name}: no progress");
        }
        assert_eq!(w.len(), ops.len(), "{name}");
        assert_eq!(w.pending_len(), 0, "{name}");
        assert_eq!(
            state_json(&w.canonical_state()),
            sc["expected_state"],
            "{name}"
        );
        for r in sc["rejected_after"].as_array().unwrap() {
            let op = SignedOp::decode(&unhex(&r["signed_op"])).unwrap();
            let e = w.ingest(op, now).expect_err("must be rejected");
            assert_eq!(format!("{e:?}"), r["error"], "{name}");
        }
        assert_eq!(
            state_json(&w.canonical_state()),
            sc["expected_state"],
            "{name}: unchanged"
        );
        // Forward order with duplicates converges to the same state.
        let mut f = Workspace::new(ws);
        for o in ops.iter().chain(ops.iter()) {
            f.ingest(o.clone(), now).unwrap();
        }
        assert_eq!(
            state_json(&f.canonical_state()),
            sc["expected_state"],
            "{name}: forward"
        );
    }
}

#[test]
fn message_vectors() {
    let v = load("messages.json");
    for c in v["messages"].as_array().unwrap() {
        let bytes = unhex(&c["hex"]);
        assert_eq!(
            to_typed(&cbor::decode(&bytes).unwrap()),
            c["typed"],
            "{}",
            c["name"]
        );
        let m = Message::decode(&bytes).unwrap();
        assert!(!matches!(m, Message::Unknown { .. }), "{}", c["name"]);
        assert_eq!(hex::encode(m.encode()), c["hex"], "{}", c["name"]);
    }
    assert!(matches!(
        Message::decode(&unhex(&v["unknown_type"]["hex"])).unwrap(),
        Message::Unknown { .. }
    ));

    let ip = &v["identity_proof"];
    let id = Identity::from_secret(&arr(&ip["seed"]));
    let ns = unhex(&ip["noise_static"]);
    let p = IdentityProof::decode(&unhex(&ip["hex"])).unwrap();
    assert_eq!(p.id, id.peer_id());
    assert_eq!(hex::encode(p.encode()), ip["hex"]);
    assert!(verify(&p.id, domain::SIG_NOISE, &ns, &p.sig));
    let mut other = ns.clone();
    other[0] ^= 1;
    assert!(!verify(&p.id, domain::SIG_NOISE, &other, &p.sig));

    let t = &v["ticket"];
    let tk = Ticket::decode(t["text"].as_str().unwrap()).unwrap();
    assert_eq!(tk.ws.to_hex(), t["ws"]);
    assert_eq!(tk.peer.to_hex(), t["peer"]);
    assert_eq!(json!(tk.addrs), t["addrs"]);
    assert_eq!(tk.encode(), t["text"]);

    let b = Beacon::decode(&unhex(&v["beacon"]["hex"])).unwrap();
    assert_eq!(hex::encode(b.encode()), v["beacon"]["hex"]);
    assert_eq!(b.port, 7400);
    assert_eq!(b.tags.len(), 1);
}
