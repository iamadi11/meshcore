# MeshCore application API (shared across Rust CLI REPL, C ABI and TypeScript SDK)

All bindings expose the same methods with the same JSON argument/result shapes. Rust: `Node::call(method, json)`
plus typed methods; C: `mc_node_call`; TypeScript: `node.call(method, args)` plus camelCase methods; CLI REPL:
one JSON line `{"method": "...", "args": {...}}` per command.

## Value mapping
Protocol values ↔ JSON: int ↔ number (safe integers only; floats rejected), text ↔ string, bool, null,
array ↔ array, map ↔ object, bytes ↔ `{"$hex": "..."}`. Ids (peer, workspace, op, blob hash) are lowercase hex.

## Methods
| Method | Args | Result |
|---|---|---|
| `peer_id` | `{}` | `{"peer_id"}` |
| `create_workspace` | `{"name"}` | `{"ws"}` |
| `workspaces` | `{}` | `[{"ws","name","owner","role","ops"}]` |
| `members` | `{"ws"}` | `{"<peer>": "<role>"}` |
| `set_role` | `{"ws","peer","role"}` | `{"op"}` (role: admin/writer/reader/none) |
| `invite` | `{"ws","peer","role"}` | `{"ticket"}` — grants the role and returns a ticket with this node's addresses |
| `join` | `{"ticket"}` | `{"ws"}` — remembers the workspace and dials the ticket's addresses |
| `put` | `{"ws","coll","id","fields":{...}}` | `{"op"}` |
| `delete` | `{"ws","coll","id"}` | `{"op"}` |
| `get` | `{"ws","coll","id"}` | `{"fields":{...}}` or `null` |
| `list` | `{"ws","coll"}` | `[{"id","fields"}]` sorted by id |
| `text_insert` | `{"ws","coll","id","field","pos","text"}` | `{"op"}` (pos in Unicode scalar values) |
| `text_delete` | `{"ws","coll","id","field","pos","len"}` | `{"op"}` or `{"op":null}` |
| `text` | `{"ws","coll","id","field"}` | `{"text"}` (string or null) |
| `blob_put` | `{"ws","data_b64"}` | `{"hash","size"}` |
| `blob_get` | `{"ws","hash"}` | `{"data_b64"}` or `null` (local only) |
| `blob_fetch` | `{"ws","hash"}` | `{"hash","size"}` — fetch from connected members |
| `connect` | `{"addr","peer"?}` | `{"peer"}` — addr `tcp://host:port` or `ws://host:port` |
| `history` | `{"ws","limit"?}` | `[{"op","author","seq","ts","kind","coll"?,"id"?}]` newest first |
| `status` | `{}` | `{"peer_id","listen":[...],"connections":[{"peer","addr","dir","state","error"?}],"workspaces":[...]}` |

## Events (`subscribe` in TS/Rust, `mc_node_poll_event` in C)
`{"type":"op","ws","op","kind","author","local"}` · `{"type":"peer","peer","addr","state":"connected"|"disconnected","error"?}` ·
`{"type":"synced","ws","peer"}` · `{"type":"rejected","ws","peer","error"}`

## Errors
JSON `{"error": {"code", "message"}}` with codes `bad_args`, `unknown_workspace`, `not_authorized`,
`invalid_op`, `not_found`, `io`, `network`, `unknown_method`.
