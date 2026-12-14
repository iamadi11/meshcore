//! JSON method dispatch (docs/development/api.md).
use crate::json::{from_json, to_json};
use crate::{Error, Node};
use base64::Engine;
use meshcore_proto::{Body, PeerId, Role, Ticket, WorkspaceId};
use serde_json::{json, Value as J};
use std::time::Duration;

fn s<'a>(a: &'a J, k: &str) -> Result<&'a str, Error> {
    a.get(k)
        .and_then(J::as_str)
        .ok_or_else(|| Error::BadArgs(format!("missing string '{k}'")))
}
fn u(a: &J, k: &str) -> Result<usize, Error> {
    a.get(k)
        .and_then(J::as_u64)
        .map(|v| v as usize)
        .ok_or_else(|| Error::BadArgs(format!("missing integer '{k}'")))
}
fn ws(a: &J) -> Result<WorkspaceId, Error> {
    WorkspaceId::from_hex(s(a, "ws")?).ok_or_else(|| Error::BadArgs("bad ws".into()))
}
fn peer(a: &J, k: &str) -> Result<PeerId, Error> {
    PeerId::from_hex(s(a, k)?).ok_or_else(|| Error::BadArgs(format!("bad {k}")))
}
fn hash(a: &J) -> Result<[u8; 32], Error> {
    hex::decode(s(a, "hash")?)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or_else(|| Error::BadArgs("bad hash".into()))
}
fn role(a: &J) -> Result<Role, Error> {
    Role::parse_assignable(s(a, "role")?)
        .ok_or_else(|| Error::BadArgs("role must be admin, writer, reader or none".into()))
}
fn fields_json(f: &std::collections::BTreeMap<String, meshcore_proto::Value>) -> J {
    J::Object(f.iter().map(|(k, v)| (k.clone(), to_json(v))).collect())
}

pub(crate) async fn call(node: &Node, method: &str, a: J) -> Result<J, Error> {
    Ok(match method {
        "peer_id" => json!({ "peer_id": node.peer_id().to_hex() }),
        "create_workspace" => json!({ "ws": node.create_workspace(s(&a, "name")?)?.to_hex() }),
        "workspaces" => {
            let me = node.peer_id();
            let mut out = vec![];
            for w in node.workspaces() {
                let st = node.st();
                let r = &st.wss[&w];
                out.push(json!({ "ws": w.to_hex(), "name": r.name(), "owner": r.owner().map(|o| o.to_hex()), "role": r.role(&me).as_str(), "ops": r.len() }));
            }
            J::Array(out)
        }
        "members" => J::Object(
            node.members(&ws(&a)?)?
                .into_iter()
                .map(|(p, r)| (p.to_hex(), J::from(r.as_str())))
                .collect(),
        ),
        "set_role" => {
            json!({ "op": node.set_role(&ws(&a)?, peer(&a, "peer")?, role(&a)?)?.to_hex() })
        }
        "invite" => {
            json!({ "ticket": node.invite(&ws(&a)?, peer(&a, "peer")?, role(&a)?)?.encode() })
        }
        "join" => {
            let t = Ticket::decode(s(&a, "ticket")?)
                .map_err(|e| Error::BadArgs(format!("ticket: {e}")))?;
            node.join(&t)?;
            json!({ "ws": t.ws.to_hex() })
        }
        "put" => {
            let f = a
                .get("fields")
                .and_then(J::as_object)
                .ok_or_else(|| Error::BadArgs("missing object 'fields'".into()))?;
            let fields = f
                .iter()
                .map(|(k, v)| from_json(v, 0).map(|v| (k.clone(), v)))
                .collect::<Result<Vec<_>, _>>()
                .map_err(Error::BadArgs)?;
            json!({ "op": node.put(&ws(&a)?, s(&a, "coll")?, s(&a, "id")?, fields)?.to_hex() })
        }
        "delete" => json!({ "op": node.delete(&ws(&a)?, s(&a, "coll")?, s(&a, "id")?)?.to_hex() }),
        "get" => match node.get(&ws(&a)?, s(&a, "coll")?, s(&a, "id")?)? {
            Some(r) => json!({ "fields": fields_json(&r.fields) }),
            None => J::Null,
        },
        "list" => J::Array(
            node.list(&ws(&a)?, s(&a, "coll")?)?
                .into_iter()
                .map(|(id, r)| json!({ "id": id, "fields": fields_json(&r.fields) }))
                .collect(),
        ),
        "text_insert" => {
            json!({ "op": node.text_insert(&ws(&a)?, s(&a, "coll")?, s(&a, "id")?, s(&a, "field")?, u(&a, "pos")?, s(&a, "text")?)?.to_hex() })
        }
        "text_delete" => {
            let op = node.text_delete(
                &ws(&a)?,
                s(&a, "coll")?,
                s(&a, "id")?,
                s(&a, "field")?,
                u(&a, "pos")?,
                u(&a, "len")?,
            )?;
            json!({ "op": op.map(|o| o.to_hex()) })
        }
        "text" => {
            json!({ "text": node.text(&ws(&a)?, s(&a, "coll")?, s(&a, "id")?, s(&a, "field")?)? })
        }
        "blob_put" => {
            let data = base64::engine::general_purpose::STANDARD
                .decode(s(&a, "data_b64")?)
                .map_err(|_| Error::BadArgs("bad base64".into()))?;
            let h = node.blob_put(&ws(&a)?, &data)?;
            json!({ "hash": hex::encode(h), "size": data.len() })
        }
        "blob_get" => match node.blob_get(&ws(&a)?, &hash(&a)?)? {
            Some(d) => json!({ "data_b64": base64::engine::general_purpose::STANDARD.encode(d) }),
            None => J::Null,
        },
        "blob_fetch" => {
            let h = hash(&a)?;
            let n = node
                .blob_fetch(&ws(&a)?, &h, Duration::from_secs(30))
                .await?;
            json!({ "hash": hex::encode(h), "size": n })
        }
        "connect" => {
            let expected = match a.get("peer") {
                Some(J::String(p)) => {
                    Some(PeerId::from_hex(p).ok_or_else(|| Error::BadArgs("bad peer".into()))?)
                }
                _ => None,
            };
            json!({ "peer": node.connect(s(&a, "addr")?, expected, true).await?.to_hex() })
        }
        "history" => {
            let limit = a.get("limit").and_then(J::as_u64).unwrap_or(50).min(1000) as usize;
            J::Array(
                node.history(&ws(&a)?, limit)?
                    .iter()
                    .map(|o| {
                        let mut j = json!({ "op": o.id.to_hex(), "author": o.op.author.to_hex(), "seq": o.op.seq, "ts": o.op.ts, "kind": o.op.body.kind() });
                        if let Some((c, i)) = o.op.body.target() {
                            j["coll"] = J::from(c);
                            j["id"] = J::from(i);
                        }
                        if let Body::Member { peer, role } = &o.op.body {
                            j["peer"] = J::from(peer.to_hex());
                            j["role"] = J::from(role.as_str());
                        }
                        j
                    })
                    .collect(),
            )
        }
        "status" => {
            let conns: Vec<J> = node
                .connections()
                .into_iter()
                .map(|c| json!({ "peer": c.peer.to_hex(), "addr": c.addr, "dir": if c.outbound { "out" } else { "in" }, "state": "connected" }))
                .collect();
            let targets: Vec<J> = node
                .st()
                .targets
                .iter()
                .map(|t| json!({ "addr": t.addr, "peer": t.peer.map(|p| p.to_hex()), "last_error": t.last_error, "dialing": t.dialing }))
                .collect();
            json!({ "peer_id": node.peer_id().to_hex(), "listen": node.listen_addrs(), "connections": conns, "targets": targets,
                    "workspaces": node.workspaces().iter().map(|w| w.to_hex()).collect::<Vec<_>>() })
        }
        "state" => to_json(&node.canonical_state(&ws(&a)?)?),
        other => return Err(Error::UnknownMethod(other.to_owned())),
    })
}
