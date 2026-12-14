//! Session messages (protocol spec §4.4), handshake identity proofs, LAN beacons, tickets.
use crate::cbor::{self, Value};
use crate::crypto::{OpId, PeerId, WorkspaceId};
use crate::field::Fields;
use crate::limits::*;
use crate::ProtoError;
use base64::Engine;

/// Version vector as sorted (author, max seq) pairs.
pub type VersionVector = Vec<(PeerId, u64)>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Message {
    Hello {
        versions: Vec<u64>,
        agent: String,
    },
    Sync {
        ws: WorkspaceId,
        vv: VersionVector,
    },
    Ops {
        ws: WorkspaceId,
        ops: Vec<Vec<u8>>,
    },
    Synced {
        ws: WorkspaceId,
    },
    BlobGet {
        ws: WorkspaceId,
        hash: [u8; 32],
    },
    BlobData {
        ws: WorkspaceId,
        hash: [u8; 32],
        offset: u64,
        total: u64,
        data: Vec<u8>,
    },
    BlobMissing {
        ws: WorkspaceId,
        hash: [u8; 32],
    },
    Error {
        code: String,
        ws: Option<WorkspaceId>,
        msg: String,
    },
    Ping {
        n: u64,
    },
    Pong {
        n: u64,
    },
    /// A message type this implementation does not know; ignored by receivers.
    Unknown {
        t: String,
    },
}

fn b(x: &[u8]) -> Value {
    Value::bytes(x.to_vec())
}

impl Message {
    pub fn error(code: &str, ws: Option<WorkspaceId>, msg: &str) -> Message {
        let mut m = msg.to_owned();
        if m.len() > MAX_ERROR_MSG_BYTES {
            let mut cut = MAX_ERROR_MSG_BYTES;
            while !m.is_char_boundary(cut) {
                cut -= 1;
            }
            m.truncate(cut);
        }
        Message::Error {
            code: code.to_owned(),
            ws,
            msg: m,
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        let t = |s: &str| ("t".to_owned(), Value::text(s));
        let v = match self {
            Message::Hello { versions, agent } => Value::map([
                t("hello"),
                (
                    "versions".into(),
                    Value::Array(versions.iter().map(|v| Value::Int(*v as i64)).collect()),
                ),
                ("agent".into(), Value::text(agent.clone())),
            ]),
            Message::Sync { ws, vv } => Value::map([
                t("sync"),
                ("ws".into(), b(&ws.0)),
                (
                    "vv".into(),
                    Value::Array(
                        vv.iter()
                            .map(|(p, s)| Value::Array(vec![b(&p.0), Value::Int(*s as i64)]))
                            .collect(),
                    ),
                ),
            ]),
            Message::Ops { ws, ops } => Value::map([
                t("ops"),
                ("ws".into(), b(&ws.0)),
                (
                    "ops".into(),
                    Value::Array(ops.iter().map(|o| b(o)).collect()),
                ),
            ]),
            Message::Synced { ws } => Value::map([t("synced"), ("ws".into(), b(&ws.0))]),
            Message::BlobGet { ws, hash } => Value::map([
                t("blob.get"),
                ("ws".into(), b(&ws.0)),
                ("hash".into(), b(hash)),
            ]),
            Message::BlobData {
                ws,
                hash,
                offset,
                total,
                data,
            } => Value::map([
                t("blob.data"),
                ("ws".into(), b(&ws.0)),
                ("hash".into(), b(hash)),
                ("offset".into(), Value::Int(*offset as i64)),
                ("total".into(), Value::Int(*total as i64)),
                ("data".into(), b(data)),
            ]),
            Message::BlobMissing { ws, hash } => Value::map([
                t("blob.missing"),
                ("ws".into(), b(&ws.0)),
                ("hash".into(), b(hash)),
            ]),
            Message::Error { code, ws, msg } => {
                let mut e = vec![
                    t("error"),
                    ("code".into(), Value::text(code.clone())),
                    ("msg".into(), Value::text(msg.clone())),
                ];
                if let Some(ws) = ws {
                    e.push(("ws".into(), b(&ws.0)));
                }
                Value::map(e)
            }
            Message::Ping { n } => Value::map([t("ping"), ("n".into(), Value::Int(*n as i64))]),
            Message::Pong { n } => Value::map([t("pong"), ("n".into(), Value::Int(*n as i64))]),
            Message::Unknown { t: ty } => Value::map([t(ty)]),
        };
        cbor::encode(&v)
    }

    pub fn decode(bytes: &[u8]) -> Result<Message, ProtoError> {
        if bytes.len() > MAX_RECORD_BYTES {
            return Err(ProtoError::TooLarge);
        }
        let v = cbor::decode(bytes)?;
        let mut f = Fields::lenient(&v, "message")?;
        let t = f.text("t")?;
        let ws = |f: &mut Fields| f.bytes_n::<32>("ws").map(WorkspaceId);
        Ok(match t.as_str() {
            "hello" => {
                let vs = f.take("versions")?;
                let a = vs.as_array().ok_or(ProtoError::Invalid("hello.versions"))?;
                if a.is_empty() || a.len() > 8 {
                    return Err(ProtoError::Invalid("hello.versions count"));
                }
                let versions = a
                    .iter()
                    .map(|x| {
                        x.as_int()
                            .filter(|i| *i >= 0)
                            .map(|i| i as u64)
                            .ok_or(ProtoError::Invalid("hello.versions"))
                    })
                    .collect::<Result<_, _>>()?;
                let agent = f.text("agent")?;
                if agent.len() > MAX_AGENT_BYTES {
                    return Err(ProtoError::Invalid("hello.agent"));
                }
                Message::Hello { versions, agent }
            }
            "sync" => {
                let ws = ws(&mut f)?;
                let vv_v = f.take("vv")?;
                let a = vv_v.as_array().ok_or(ProtoError::Invalid("sync.vv"))?;
                if a.len() > MAX_VV_ENTRIES {
                    return Err(ProtoError::Invalid("sync.vv count"));
                }
                let mut vv = Vec::with_capacity(a.len());
                for e in a {
                    let pair = e.as_array().ok_or(ProtoError::Invalid("sync.vv entry"))?;
                    let [p, s] = pair else {
                        return Err(ProtoError::Invalid("sync.vv entry"));
                    };
                    let p = p
                        .as_bytes()
                        .and_then(PeerId::from_slice)
                        .ok_or(ProtoError::Invalid("sync.vv peer"))?;
                    let s = s
                        .as_int()
                        .filter(|i| *i >= 0)
                        .ok_or(ProtoError::Invalid("sync.vv seq"))?
                        as u64;
                    vv.push((p, s));
                }
                if vv.windows(2).any(|w| w[0].0 >= w[1].0) {
                    return Err(ProtoError::Invalid("sync.vv not sorted/unique"));
                }
                Message::Sync { ws, vv }
            }
            "ops" => {
                let ws = ws(&mut f)?;
                let ov = f.take("ops")?;
                let a = ov.as_array().ok_or(ProtoError::Invalid("ops.ops"))?;
                if a.is_empty() || a.len() > MAX_OPS_PER_BATCH {
                    return Err(ProtoError::Invalid("ops.ops count"));
                }
                let ops = a
                    .iter()
                    .map(|o| {
                        o.as_bytes()
                            .map(<[u8]>::to_vec)
                            .ok_or(ProtoError::Invalid("ops entry"))
                    })
                    .collect::<Result<_, _>>()?;
                Message::Ops { ws, ops }
            }
            "synced" => Message::Synced { ws: ws(&mut f)? },
            "blob.get" => Message::BlobGet {
                ws: ws(&mut f)?,
                hash: f.bytes_n::<32>("hash")?,
            },
            "blob.missing" => Message::BlobMissing {
                ws: ws(&mut f)?,
                hash: f.bytes_n::<32>("hash")?,
            },
            "blob.data" => {
                let m = Message::BlobData {
                    ws: ws(&mut f)?,
                    hash: f.bytes_n::<32>("hash")?,
                    offset: f.uint("offset")?,
                    total: f.uint("total")?,
                    data: f.bytes("data")?,
                };
                if let Message::BlobData { data, .. } = &m {
                    if data.len() > MAX_BLOB_CHUNK {
                        return Err(ProtoError::TooLarge);
                    }
                }
                m
            }
            "error" => {
                let code = f.text("code")?;
                let msg = f.text("msg")?;
                let ws = match f.opt("ws") {
                    Some(Value::Bytes(b)) => {
                        Some(WorkspaceId::from_slice(&b).ok_or(ProtoError::Invalid("error.ws"))?)
                    }
                    Some(_) => return Err(ProtoError::Invalid("error.ws")),
                    None => None,
                };
                if msg.len() > MAX_ERROR_MSG_BYTES || code.len() > MAX_NAME_BYTES {
                    return Err(ProtoError::Invalid("error fields"));
                }
                Message::Error { code, ws, msg }
            }
            "ping" => Message::Ping { n: f.uint("n")? },
            "pong" => Message::Pong { n: f.uint("n")? },
            _ => Message::Unknown { t },
        })
    }
}

/// Handshake identity proof payload (spec §4.2).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IdentityProof {
    pub id: PeerId,
    pub sig: [u8; 64],
}

impl IdentityProof {
    pub fn encode(&self) -> Vec<u8> {
        cbor::encode(&Value::map([("id", b(&self.id.0)), ("sig", b(&self.sig))]))
    }
    pub fn decode(bytes: &[u8]) -> Result<Self, ProtoError> {
        let v = cbor::decode(bytes)?;
        let mut f = Fields::strict(&v, "identity_proof")?;
        let p = IdentityProof {
            id: PeerId(f.bytes_n::<32>("id")?),
            sig: f.bytes_n::<64>("sig")?,
        };
        f.finish()?;
        Ok(p)
    }
}

/// LAN discovery beacon (spec §6).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Beacon {
    pub peer: PeerId,
    pub port: u16,
    pub tags: Vec<[u8; 8]>,
}

impl Beacon {
    pub fn encode(&self) -> Vec<u8> {
        cbor::encode(&Value::map([
            ("t", Value::text("mc.beacon")),
            ("v", Value::Int(1)),
            ("peer", b(&self.peer.0)),
            ("port", Value::Int(self.port as i64)),
            (
                "tags",
                Value::Array(self.tags.iter().take(64).map(|t| b(t)).collect()),
            ),
        ]))
    }
    pub fn decode(bytes: &[u8]) -> Result<Self, ProtoError> {
        if bytes.len() > MAX_BEACON_BYTES {
            return Err(ProtoError::TooLarge);
        }
        let v = cbor::decode(bytes)?;
        let mut f = Fields::strict(&v, "beacon")?;
        if f.text("t")? != "mc.beacon" || f.int("v")? != 1 {
            return Err(ProtoError::Invalid("beacon"));
        }
        let peer = PeerId(f.bytes_n::<32>("peer")?);
        let port = u16::try_from(f.uint("port")?)
            .ok()
            .filter(|p| *p != 0)
            .ok_or(ProtoError::Invalid("beacon.port"))?;
        let tv = f.take("tags")?;
        let ta = tv.as_array().ok_or(ProtoError::Invalid("beacon.tags"))?;
        if ta.len() > 64 {
            return Err(ProtoError::Invalid("beacon.tags count"));
        }
        let tags = ta
            .iter()
            .map(|t| {
                t.as_bytes()
                    .and_then(|x| <[u8; 8]>::try_from(x).ok())
                    .ok_or(ProtoError::Invalid("beacon.tag"))
            })
            .collect::<Result<_, _>>()?;
        f.finish()?;
        Ok(Beacon { peer, port, tags })
    }
}

/// Invitation ticket (spec §5). Not a credential.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ticket {
    pub ws: WorkspaceId,
    pub peer: PeerId,
    pub addrs: Vec<String>,
}

impl Ticket {
    pub fn encode(&self) -> String {
        let v = Value::map([
            ("ws", b(&self.ws.0)),
            ("peer", b(&self.peer.0)),
            (
                "addrs",
                Value::Array(
                    self.addrs
                        .iter()
                        .take(16)
                        .map(|a| Value::text(a.clone()))
                        .collect(),
                ),
            ),
        ]);
        format!(
            "mc1:{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(cbor::encode(&v))
        )
    }
    pub fn decode(s: &str) -> Result<Self, ProtoError> {
        let body = s
            .trim()
            .strip_prefix("mc1:")
            .ok_or(ProtoError::Invalid("ticket prefix"))?;
        if body.len() > 4096 {
            return Err(ProtoError::TooLarge);
        }
        let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(body)
            .map_err(|_| ProtoError::Invalid("ticket base64"))?;
        let v = cbor::decode(&raw)?;
        let mut f = Fields::strict(&v, "ticket")?;
        let ws = WorkspaceId(f.bytes_n::<32>("ws")?);
        let peer = PeerId(f.bytes_n::<32>("peer")?);
        let av = f.take("addrs")?;
        let a = av.as_array().ok_or(ProtoError::Invalid("ticket.addrs"))?;
        if a.len() > 16 {
            return Err(ProtoError::Invalid("ticket.addrs count"));
        }
        let addrs = a
            .iter()
            .map(|x| {
                x.as_text()
                    .filter(|s| s.len() <= 256)
                    .map(str::to_owned)
                    .ok_or(ProtoError::Invalid("ticket.addr"))
            })
            .collect::<Result<_, _>>()?;
        f.finish()?;
        Ok(Ticket { ws, peer, addrs })
    }
}

/// Convenience: an OpId list as CBOR (used by vectors/tests).
pub fn op_ids_value(ids: &[OpId]) -> Value {
    Value::Array(ids.iter().map(|i| b(&i.0)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_roundtrip() {
        let ws = WorkspaceId([1; 32]);
        let msgs = vec![
            Message::Hello {
                versions: vec![1],
                agent: "test".into(),
            },
            Message::Sync {
                ws,
                vv: vec![(PeerId([1; 32]), 3), (PeerId([2; 32]), 9)],
            },
            Message::Ops {
                ws,
                ops: vec![vec![1, 2, 3]],
            },
            Message::Synced { ws },
            Message::BlobGet { ws, hash: [3; 32] },
            Message::BlobData {
                ws,
                hash: [3; 32],
                offset: 0,
                total: 3,
                data: vec![1, 2, 3],
            },
            Message::BlobMissing { ws, hash: [3; 32] },
            Message::error("not_member", Some(ws), "no"),
            Message::error("internal", None, "x"),
            Message::Ping { n: 5 },
            Message::Pong { n: 5 },
        ];
        for m in msgs {
            assert_eq!(Message::decode(&m.encode()).expect("decode"), m);
        }
    }

    #[test]
    fn unknown_message_and_keys_tolerated() {
        let v = Value::map([("t", Value::text("future.thing")), ("x", Value::Int(1))]);
        assert_eq!(
            Message::decode(&cbor::encode(&v)).expect("ok"),
            Message::Unknown {
                t: "future.thing".into()
            }
        );
        let v = Value::map([
            ("t", Value::text("ping")),
            ("n", Value::Int(1)),
            ("extra", Value::Null),
        ]);
        assert_eq!(
            Message::decode(&cbor::encode(&v)).expect("ok"),
            Message::Ping { n: 1 }
        );
    }

    #[test]
    fn security_bad_messages_rejected() {
        let ws = WorkspaceId([1; 32]);
        let bad_vv = Message::Sync {
            ws,
            vv: vec![(PeerId([2; 32]), 1), (PeerId([1; 32]), 1)],
        };
        assert!(Message::decode(&bad_vv.encode()).is_err());
        let empty_ops = Value::map([
            ("t", Value::text("ops")),
            ("ws", b(&ws.0)),
            ("ops", Value::Array(vec![])),
        ]);
        assert!(Message::decode(&cbor::encode(&empty_ops)).is_err());
        let big = Message::BlobData {
            ws,
            hash: [0; 32],
            offset: 0,
            total: 1,
            data: vec![0; MAX_BLOB_CHUNK + 1],
        };
        assert!(Message::decode(&big.encode()).is_err());
    }

    #[test]
    fn ticket_and_beacon_roundtrip() {
        let t = Ticket {
            ws: WorkspaceId([4; 32]),
            peer: PeerId([5; 32]),
            addrs: vec!["tcp://127.0.0.1:7400".into()],
        };
        assert_eq!(Ticket::decode(&t.encode()).expect("ticket"), t);
        assert!(Ticket::decode("mc1:!!!").is_err());
        let bcn = Beacon {
            peer: PeerId([6; 32]),
            port: 7400,
            tags: vec![[1; 8]],
        };
        assert_eq!(Beacon::decode(&bcn.encode()).expect("beacon"), bcn);
    }
}
