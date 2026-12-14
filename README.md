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
| `bindings/kotlin` | Kotlin/JVM binding over the C ABI (JNA) |
| `tests/interop` | Rust native peer ↔ TypeScript peer over WebSocket + Noise |
| `apps/demo-web` | Jira/Confluence-style demo built only on the TS SDK |
| `specifications/` | Language-independent protocol spec, CDDL schema, test vectors |
| `docs/` | Architecture, ADRs, security, testing, engineering workflow, agent state |

## Quick start

```bash
make doctor && make bootstrap
make verify          # fmt, clippy, tests
```

Two peers syncing in five minutes: [docs/development/quickstart.md](docs/development/quickstart.md).
Architecture: [docs/architecture/overview.md](docs/architecture/overview.md) ·
platform support: [compatibility](docs/architecture/compatibility.md) ·
security model: [threat model](docs/security/threat-model.md).

## License

Dual-licensed under MIT or Apache-2.0, at your option.
