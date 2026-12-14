#![allow(clippy::unwrap_used)] // tests: panics are failures
//! Property-based fuzzing of every decoder: arbitrary bytes never panic, and every value
//! that decodes re-encodes to exactly the same bytes (canonical uniqueness).
use meshcore_proto::cbor::{self, Value};
use meshcore_proto::{Beacon, IdentityProof, Message, SignedOp, Ticket};
use proptest::prelude::*;

fn arb_value() -> impl Strategy<Value = Value> {
    let leaf = prop_oneof![
        (-cbor::MAX_SAFE_INT..=cbor::MAX_SAFE_INT).prop_map(Value::Int),
        any::<bool>().prop_map(Value::Bool),
        Just(Value::Null),
        ".{0,12}".prop_map(Value::Text),
        prop::collection::vec(any::<u8>(), 0..24).prop_map(Value::Bytes),
    ];
    leaf.prop_recursive(6, 64, 8, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..6).prop_map(Value::Array),
            prop::collection::vec(("[a-z]{0,6}", inner), 0..6).prop_map(Value::map),
        ]
    })
}

proptest! {
    #[test]
    fn security_random_bytes_never_panic(bytes in prop::collection::vec(any::<u8>(), 0..512)) {
        if let Ok(v) = cbor::decode(&bytes) {
            prop_assert_eq!(cbor::encode(&v), bytes.clone());
        }
        let _ = Message::decode(&bytes);
        let _ = SignedOp::decode(&bytes);
        let _ = Beacon::decode(&bytes);
        let _ = IdentityProof::decode(&bytes);
    }

    #[test]
    fn value_roundtrip(v in arb_value()) {
        let e = cbor::encode_checked(&v).unwrap();
        let d = cbor::decode(&e).unwrap();
        prop_assert_eq!(cbor::encode(&d), e);
        prop_assert_eq!(d, v);
    }

    #[test]
    fn security_mutated_valid_encodings(v in arb_value(), idx in any::<prop::sample::Index>(), byte in any::<u8>()) {
        let mut e = cbor::encode(&v);
        if !e.is_empty() {
            let i = idx.index(e.len());
            e[i] = byte;
            if let Ok(d) = cbor::decode(&e) {
                prop_assert_eq!(cbor::encode(&d), e);
            }
        }
    }

    #[test]
    fn security_ticket_parser_total(s in ".{0,200}") {
        let _ = Ticket::decode(&s);
        let _ = Ticket::decode(&format!("mc1:{s}"));
    }
}
