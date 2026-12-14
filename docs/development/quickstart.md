# Quickstart

Two peers on one machine, using the `meshcore` CLI. Every step below was run as written
(Linux x86_64); there is no server involved at any point.

## 1. Build

```bash
cargo build --release -p meshcore-cli
```

The binary is `target/release/meshcore` (`meshcore --help` lists options).

## 2. Create identities and a workspace

Each data directory holds one identity (`identity.key`, mode 0600) and a SQLite database.

```bash
target/release/meshcore --data ./alice call create_workspace '{"name":"Team"}'
```

```bash
target/release/meshcore --data ./bob id
```

The first prints `{"ws":"<workspace id>"}`; the second prints Bob's peer id.

## 3. Run Alice and invite Bob

```bash
target/release/meshcore --data ./alice --listen 127.0.0.1:7400 run
```

`run` prints a `{"ready":...}` line, then reads one JSON request per line on stdin and prints
results and events as JSON lines. Type (replace the ids):

```json
{"id":1,"method":"put","args":{"ws":"<ws>","coll":"tasks","id":"t1","fields":{"title":"Write docs"}}}
{"id":2,"method":"invite","args":{"ws":"<ws>","peer":"<bob peer id>","role":"writer"}}
```

The second returns `{"id":2,"result":{"ticket":"mc1:..."}}`. Send the ticket to Bob over any
channel you trust (it reveals the workspace id and Alice's address, but grants nothing by itself:
the `invite` already recorded Bob's role as a signed op).

## 4. Run Bob and join

```bash
target/release/meshcore --data ./bob run
```

```json
{"id":1,"method":"join","args":{"ticket":"mc1:..."}}
{"id":2,"method":"list","args":{"ws":"<ws>","coll":"tasks"}}
```

After a moment `list` returns Alice's task. Both sides now edit offline and converge whenever they
are connected; stop and restart either process and they reconnect (backoff 1 s → 60 s).

## 5. Next steps

- Full method list and JSON shapes: [api.md](api.md).
- Browser peers: the TypeScript SDK (`sdks/typescript`) dials a native peer started with
  `--ws-listen 127.0.0.1:7401`. See `tests/interop/rust-ts.test.ts` for a complete example.
- Same LAN without addresses: start both with `--lan` (UDP multicast discovery).
- Other languages: the C ABI (`crates/meshcore-ffi/include/meshcore.h`) and the Kotlin/JVM
  binding (`bindings/kotlin`).
- What does *not* work (NAT traversal, browser↔browser, relays): [limitations](../architecture/limitations.md).
