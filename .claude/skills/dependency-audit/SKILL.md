---
name: dependency-audit
description: Audit MeshCore's existing Rust and npm dependencies for advisories, licenses, duplicates and maintenance. Use periodically and before releases.
---
# Dependency audit
1. `make security` (cargo-deny advisories/licenses/bans if installed; npm audit for JS packages).
2. `cargo tree -d` for duplicate versions; justify or consolidate.
3. Check licenses are compatible with MIT OR Apache-2.0 (`deny.toml` allow-list).
4. Record results and any exceptions with expiry in `docs/security/dependency-review.md`.
