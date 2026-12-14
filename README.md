# MeshCore

**An embeddable, open-source, peer-to-peer infrastructure engine.** MeshCore gives applications
peer identity, encrypted authenticated sessions, peer discovery, signed operation logs, causal
replication, conflict-free data types, access control and file transfer — with **no
MeshCore-operated server, no central database and no mandatory cloud account**.

> Status: pre-release (0.1.0-dev). Not externally audited. See [limitations](docs/architecture/limitations.md).

## Repository map

| Path | What |
|---|---|
| `crates/` | Rust core: protocol, storage, replication engine, networking, `Node` API, C ABI, CLI |
| `sdks/typescript` | Independent TypeScript implementation (browser + Node) |
| `apps/demo-web` | Jira/Confluence-style demo built only on the TS SDK |
| `specifications/` | Language-independent protocol spec, CDDL schema, test vectors |
| `docs/` | Architecture, ADRs, security, testing, engineering workflow, agent state |

## Quick start

```bash
make doctor && make bootstrap
make verify          # fmt, clippy, tests
```

See [docs/development/quickstart.md](docs/development/quickstart.md) for running two peers.

## License

Dual-licensed under MIT or Apache-2.0, at your option.
