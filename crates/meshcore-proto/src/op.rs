//! Operations: construction, canonical encoding, signing and stateless validation
//! (protocol spec §3).

use crate::cbor::{self, Value};
use crate::crypto::{self, domain, Identity, OpId, PeerId, WorkspaceId};
use crate::limits::*;
use crate::{field, ProtoError};

/// Member roles. Ordering is meaningful: `None < Reader < Writer < Admin < Owner`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Role {
    None,
    Reader,
    Writer,
    Admin,
    Owner,
}

impl Role {
    pub fn as_str(&self) -> &'static str {
        match self {
            Role::None => "none",
            Role::Reader => "reader",
            Role::Writer => "writer",
            Role::Admin => "admin",
            Role::Owner => "owner",
        }
    }
    /// Parse a role that may appear in a `member` op (never "owner").
    pub fn parse_assignable(s: &str) -> Option<Role> {
        Some(match s {
            "none" => Role::None,
            "reader" => Role::Reader,
            "writer" => Role::Writer,
            "admin" => Role::Admin,
            _ => return None,
        })
    }
}

/// A character id inside a text field: (inserting op, index in scalar values).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CharId {
    pub op: OpId,
    pub idx: u64,
}

/// A deleted range of characters inserted by one op.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DelRange {
    pub op: OpId,
    pub start: u64,
    pub len: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Body {
    Genesis {
        name: String,
        nonce: [u8; 16],
    },
    Member {
        peer: PeerId,
        role: Role,
    },
    RecPut {
        coll: String,
        id: String,
        fields: Vec<(String, Value)>,
    },
    RecDel {
        coll: String,
        id: String,
    },
    TextIns {
        coll: String,
        id: String,
        field: String,
        after: Option<CharId>,
        text: String,
    },
    TextDel {
        coll: String,
        id: String,
        field: String,
        ranges: Vec<DelRange>,
    },
}

impl Body {
    pub fn kind(&self) -> &'static str {
        match self {
            Body::Genesis { .. } => "genesis",
            Body::Member { .. } => "member",
            Body::RecPut { .. } => "rec.put",
            Body::RecDel { .. } => "rec.del",
            Body::TextIns { .. } => "text.ins",
            Body::TextDel { .. } => "text.del",
        }
    }
    /// True for record/text ops (subject to revocation-wins, semantics §5).
    pub fn is_data(&self) -> bool {
        !matches!(self, Body::Genesis { .. } | Body::Member { .. })
    }
    /// The (coll, id) a data op targets.
    pub fn target(&self) -> Option<(&str, &str)> {
        match self {
            Body::RecPut { coll, id, .. }
            | Body::RecDel { coll, id }
            | Body::TextIns { coll, id, .. }
            | Body::TextDel { coll, id, .. } => Some((coll, id)),
            _ => None,
        }
    }
}

/// An unsigned operation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Op {
    pub ws: WorkspaceId,
    pub author: PeerId,
    pub seq: u64,
    pub deps: Vec<OpId>,
    pub ts: u64,
    pub body: Body,
}

fn char_id_value(c: &CharId) -> Value {
    Value::Array(vec![
        Value::bytes(c.op.0.to_vec()),
        Value::Int(c.idx as i64),
    ])
}

impl Body {
    fn to_value(&self) -> Value {
        let t = |s: &str| ("t", Value::text(s));
        match self {
            Body::Genesis { name, nonce } => Value::map([
                t("genesis"),
                ("name", Value::text(name.clone())),
                ("nonce", Value::bytes(nonce.to_vec())),
            ]),
            Body::Member { peer, role } => Value::map([
                t("member"),
                ("peer", Value::bytes(peer.0.to_vec())),
                ("role", Value::text(role.as_str())),
            ]),
            Body::RecPut { coll, id, fields } => Value::map([
                t("rec.put"),
                ("coll", Value::text(coll.clone())),
                ("id", Value::text(id.clone())),
                (
                    "fields",
                    Value::map(fields.iter().map(|(k, v)| (k.clone(), v.clone()))),
                ),
            ]),
            Body::RecDel { coll, id } => Value::map([
                t("rec.del"),
                ("coll", Value::text(coll.clone())),
                ("id", Value::text(id.clone())),
            ]),
            Body::TextIns {
                coll,
                id,
                field,
                after,
                text,
            } => Value::map([
                t("text.ins"),
                ("coll", Value::text(coll.clone())),
                ("id", Value::text(id.clone())),
                ("field", Value::text(field.clone())),
                (
                    "after",
                    after.as_ref().map(char_id_value).unwrap_or(Value::Null),
                ),
                ("text", Value::text(text.clone())),
            ]),
            Body::TextDel {
                coll,
                id,
                field,
                ranges,
            } => Value::map([
                t("text.del"),
                ("coll", Value::text(coll.clone())),
                ("id", Value::text(id.clone())),
                ("field", Value::text(field.clone())),
                (
                    "ranges",
                    Value::Array(
                        ranges
                            .iter()
                            .map(|r| {
                                Value::Array(vec![
                                    Value::bytes(r.op.0.to_vec()),
                                    Value::Int(r.start as i64),
                                    Value::Int(r.len as i64),
                                ])
                            })
                            .collect(),
                    ),
                ),
            ]),
        }
    }

    fn from_value(v: &Value) -> Result<Body, ProtoError> {
        let mut f = field::Fields::strict(v, "body")?;
        let t = f.text("t")?;
        let body = match t.as_str() {
            "genesis" => {
                let name = f.text("name")?;
                check_len(&name, 1, MAX_WS_NAME_BYTES, "genesis.name")?;
                let nonce = f.bytes_n::<16>("nonce")?;
                Body::Genesis { name, nonce }
            }
            "member" => {
                let peer = PeerId(f.bytes_n::<32>("peer")?);
                let r = f.text("role")?;
                let role = Role::parse_assignable(&r).ok_or(ProtoError::Invalid("member.role"))?;
                Body::Member { peer, role }
            }
            "rec.put" => {
                let (coll, id) = (name(&mut f, "coll")?, rec_id(&mut f)?);
                let fv = f.take("fields")?;
                let entries = fv.as_map().ok_or(ProtoError::Invalid("rec.put.fields"))?;
                if entries.is_empty() || entries.len() > MAX_FIELDS {
                    return Err(ProtoError::Invalid("rec.put.fields count"));
                }
                for (k, val) in entries {
                    check_field_name(k)?;
                    if val.depth() > MAX_VALUE_DEPTH {
                        return Err(ProtoError::Invalid("rec.put value depth"));
                    }
                }
                Body::RecPut {
                    coll,
                    id,
                    fields: entries.to_vec(),
                }
            }
            "rec.del" => Body::RecDel {
                coll: name(&mut f, "coll")?,
                id: rec_id(&mut f)?,
            },
            "text.ins" => {
                let (coll, id) = (name(&mut f, "coll")?, rec_id(&mut f)?);
                let field = f.text("field")?;
                check_field_name(&field)?;
                let after = match f.take("after")? {
                    Value::Null => None,
                    a => Some(parse_char_id(&a)?),
                };
                let text = f.text("text")?;
                check_len(&text, 1, MAX_TEXT_BYTES, "text.ins.text")?;
                Body::TextIns {
                    coll,
                    id,
                    field,
                    after,
                    text,
                }
            }
            "text.del" => {
                let (coll, id) = (name(&mut f, "coll")?, rec_id(&mut f)?);
                let field = f.text("field")?;
                check_field_name(&field)?;
                let rv = f.take("ranges")?;
                let arr = rv
                    .as_array()
                    .ok_or(ProtoError::Invalid("text.del.ranges"))?;
                if arr.is_empty() || arr.len() > MAX_DEL_RANGES {
                    return Err(ProtoError::Invalid("text.del.ranges count"));
                }
                let mut ranges = Vec::with_capacity(arr.len());
                for r in arr {
                    let a = r.as_array().ok_or(ProtoError::Invalid("text.del range"))?;
                    let [o, s, l] = a else {
                        return Err(ProtoError::Invalid("text.del range"));
                    };
                    let op = OpId(bytes32(o)?);
                    let start = uint(s)?;
                    let len = uint(l)?;
                    if len == 0 {
                        return Err(ProtoError::Invalid("text.del range len"));
                    }
                    ranges.push(DelRange { op, start, len });
                }
                Body::TextDel {
                    coll,
                    id,
                    field,
                    ranges,
                }
            }
            _ => return Err(ProtoError::Invalid("body.t")),
        };
        f.finish()?;
        Ok(body)
    }
}

fn parse_char_id(v: &Value) -> Result<CharId, ProtoError> {
    let a = v.as_array().ok_or(ProtoError::Invalid("char_id"))?;
    let [o, i] = a else {
        return Err(ProtoError::Invalid("char_id"));
    };
    Ok(CharId {
        op: OpId(bytes32(o)?),
        idx: uint(i)?,
    })
}
fn bytes32(v: &Value) -> Result<[u8; 32], ProtoError> {
    v.as_bytes()
        .and_then(|b| <[u8; 32]>::try_from(b).ok())
        .ok_or(ProtoError::Invalid("expected 32 bytes"))
}
fn uint(v: &Value) -> Result<u64, ProtoError> {
    match v.as_int() {
        Some(i) if i >= 0 => Ok(i as u64),
        _ => Err(ProtoError::Invalid("expected uint")),
    }
}
fn check_len(s: &str, min: usize, max: usize, what: &'static str) -> Result<(), ProtoError> {
    if s.len() < min || s.len() > max {
        return Err(ProtoError::Invalid(what));
    }
    Ok(())
}
fn check_field_name(k: &str) -> Result<(), ProtoError> {
    check_len(k, 1, MAX_NAME_BYTES, "field name")?;
    if k.starts_with('_') {
        return Err(ProtoError::Invalid("field name reserved prefix"));
    }
    Ok(())
}
fn name(f: &mut field::Fields, key: &'static str) -> Result<String, ProtoError> {
    let s = f.text(key)?;
    check_len(&s, 1, MAX_NAME_BYTES, key)?;
    Ok(s)
}
fn rec_id(f: &mut field::Fields) -> Result<String, ProtoError> {
    let s = f.text("id")?;
    check_len(&s, 1, MAX_ID_BYTES, "id")?;
    Ok(s)
}

impl Op {
    pub fn to_value(&self) -> Value {
        Value::map([
            ("v", Value::Int(PROTOCOL_VERSION)),
            ("ws", Value::bytes(self.ws.0.to_vec())),
            ("author", Value::bytes(self.author.0.to_vec())),
            ("seq", Value::Int(self.seq as i64)),
            (
                "deps",
                Value::Array(
                    self.deps
                        .iter()
                        .map(|d| Value::bytes(d.0.to_vec()))
                        .collect(),
                ),
            ),
            ("ts", Value::Int(self.ts as i64)),
            ("body", self.body.to_value()),
        ])
    }

    pub fn from_value(v: &Value) -> Result<Op, ProtoError> {
        let mut f = field::Fields::strict(v, "op")?;
        if f.int("v")? != PROTOCOL_VERSION {
            return Err(ProtoError::Invalid("op.v"));
        }
        let ws = WorkspaceId(f.bytes_n::<32>("ws")?);
        let author = PeerId(f.bytes_n::<32>("author")?);
        let seq = f.uint("seq")?;
        let dv = f.take("deps")?;
        let da = dv.as_array().ok_or(ProtoError::Invalid("op.deps"))?;
        if da.len() > MAX_DEPS {
            return Err(ProtoError::Invalid("op.deps count"));
        }
        let deps = da
            .iter()
            .map(|d| bytes32(d).map(OpId))
            .collect::<Result<Vec<_>, _>>()?;
        if deps.windows(2).any(|w| w[0] >= w[1]) {
            return Err(ProtoError::Invalid("op.deps not sorted/unique"));
        }
        let ts = f.uint("ts")?;
        let body = Body::from_value(&f.take("body")?)?;
        f.finish()?;
        let op = Op {
            ws,
            author,
            seq,
            deps,
            ts,
            body,
        };
        op.check_stateless()?;
        Ok(op)
    }

    /// Stateless structural rules (spec §3, semantics §3.6 genesis shape).
    pub fn check_stateless(&self) -> Result<(), ProtoError> {
        if self.seq == 0 {
            return Err(ProtoError::Invalid("op.seq must be >= 1"));
        }
        match &self.body {
            Body::Genesis { nonce, .. } => {
                if self.seq != 1 || !self.deps.is_empty() {
                    return Err(ProtoError::Invalid("genesis must have seq 1 and no deps"));
                }
                if WorkspaceId::derive(&self.author, nonce) != self.ws {
                    return Err(ProtoError::Invalid("genesis ws id mismatch"));
                }
            }
            _ => {
                if self.deps.is_empty() {
                    return Err(ProtoError::Invalid("non-genesis op needs deps"));
                }
            }
        }
        Ok(())
    }
}

/// A signed, validated operation with its canonical bytes and id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedOp {
    pub op: Op,
    pub op_bytes: Vec<u8>,
    pub sig: [u8; 64],
    pub id: OpId,
}

impl SignedOp {
    /// Encode, sign and wrap an op authored by `identity`.
    pub fn sign(identity: &Identity, mut op: Op) -> Result<SignedOp, ProtoError> {
        op.author = identity.peer_id();
        op.deps.sort();
        op.deps.dedup();
        op.check_stateless()?;
        let op_bytes = cbor::encode_checked(&op.to_value())?;
        let sig = identity.sign(domain::SIG_OP, &op_bytes);
        let id = OpId(crypto::hash(&[domain::OP_ID, &op_bytes]));
        let s = SignedOp {
            op,
            op_bytes,
            sig,
            id,
        };
        if s.encode().len() > MAX_SIGNED_OP_BYTES {
            return Err(ProtoError::TooLarge);
        }
        // Round-trip through the strict parser so locally created ops obey every rule.
        Op::from_value(&cbor::decode(&s.op_bytes)?)?;
        Ok(s)
    }

    pub fn encode(&self) -> Vec<u8> {
        cbor::encode(&Value::map([
            ("op", Value::bytes(self.op_bytes.clone())),
            ("sig", Value::bytes(self.sig.to_vec())),
        ]))
    }

    /// Decode and fully check (structure, limits, signature) a `signed_op`.
    pub fn decode(bytes: &[u8]) -> Result<SignedOp, ProtoError> {
        if bytes.len() > MAX_SIGNED_OP_BYTES {
            return Err(ProtoError::TooLarge);
        }
        let v = cbor::decode(bytes)?;
        let mut f = field::Fields::strict(&v, "signed_op")?;
        let op_bytes = f.bytes("op")?;
        let sig = f.bytes_n::<64>("sig")?;
        f.finish()?;
        let op = Op::from_value(&cbor::decode(&op_bytes)?)?;
        if !crypto::verify(&op.author, domain::SIG_OP, &op_bytes, &sig) {
            return Err(ProtoError::BadSignature);
        }
        let id = OpId(crypto::hash(&[domain::OP_ID, &op_bytes]));
        Ok(SignedOp {
            op,
            op_bytes,
            sig,
            id,
        })
    }
}

/// Number of Unicode scalar values (the unit of text indices).
pub fn char_len(s: &str) -> u64 {
    s.chars().count() as u64
}

/// Hybrid logical clock: `ms * 1024 + counter`.
pub fn hlc_next(now_ms: u64, last: u64) -> u64 {
    (now_ms * 1024).max(last + 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn genesis(id: &Identity) -> SignedOp {
        let nonce = [7u8; 16];
        let ws = WorkspaceId::derive(&id.peer_id(), &nonce);
        let op = Op {
            ws,
            author: id.peer_id(),
            seq: 1,
            deps: vec![],
            ts: 1024,
            body: Body::Genesis {
                name: "w".into(),
                nonce,
            },
        };
        SignedOp::sign(id, op).expect("sign")
    }

    #[test]
    fn sign_decode_roundtrip() {
        let id = Identity::generate();
        let g = genesis(&id);
        let d = SignedOp::decode(&g.encode()).expect("decode");
        assert_eq!(d, g);
    }

    #[test]
    fn security_tampered_op_rejected() {
        let id = Identity::generate();
        let g = genesis(&id);
        let mut enc = g.encode();
        // flip a byte inside the op name ("w" -> "x")
        let pos = enc.iter().rposition(|b| *b == b'w').expect("name byte");
        enc[pos] = b'x';
        assert!(matches!(
            SignedOp::decode(&enc),
            Err(ProtoError::BadSignature) | Err(ProtoError::Invalid(_))
        ));
    }

    #[test]
    fn security_unknown_key_rejected() {
        let id = Identity::generate();
        let g = genesis(&id);
        let mut v = g.op.to_value();
        if let Value::Map(m) = &mut v {
            m.push(("zzz".into(), Value::Null));
        }
        assert!(Op::from_value(&v).is_err());
    }

    #[test]
    fn security_forged_genesis_rejected() {
        let id = Identity::generate();
        let other = Identity::generate();
        let g = genesis(&id);
        let mut op = g.op.clone();
        op.author = other.peer_id();
        assert!(
            SignedOp::sign(&other, op).is_err(),
            "ws id must bind the owner key"
        );
    }

    #[test]
    fn security_field_rules() {
        let id = Identity::generate();
        let g = genesis(&id);
        let mk = |fields: Vec<(String, Value)>| {
            SignedOp::sign(
                &id,
                Op {
                    ws: g.op.ws,
                    author: id.peer_id(),
                    seq: 2,
                    deps: vec![g.id],
                    ts: 2048,
                    body: Body::RecPut {
                        coll: "c".into(),
                        id: "r".into(),
                        fields,
                    },
                },
            )
        };
        assert!(mk(vec![("ok".into(), Value::Int(1))]).is_ok());
        assert!(mk(vec![("_x".into(), Value::Int(1))]).is_err());
        assert!(mk(vec![]).is_err());
        let mut deep = Value::Null;
        for _ in 0..9 {
            deep = Value::Array(vec![deep]);
        }
        assert!(mk(vec![("d".into(), deep)]).is_err());
    }
}
