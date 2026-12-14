# Blockers

## Active

### B-2 LAN multicast test fails on GitHub-hosted macOS
- **What:** `rust-test (macos-15)` fails in `crates/meshcore/tests/lan.rs`
  (`joins_via_lan_beacons_without_addresses`: "B did not discover A over LAN multicast within 30 s").
  Ubuntu and Windows pass the same test.
- **Impact:** `ci` is red on `dev`; `interop` is skipped because it depends on `rust-test`.
- **Unknown:** whether this is a runner restriction (multicast on hosted macOS) or a real macOS
  socket bug (e.g. multicast loopback / port reuse). Must be diagnosed; do not skip or ignore the test.

### B-1 (partly resolved) Branch protection unverified
- Remote exists and CI runs (resolved part, see below).
- **Still open:** branch protection/rulesets for `main`/`dev` per
  `docs/operations/branch-protection.md` are not verified (the agent's token cannot read them).
- **Unblock:** owner applies or confirms the protections.

## Resolved

### B-1 No GitHub remote (resolved 2026-12-14)
- Repository `github.com/iamadi11/meshcore` created; `dev` pushed; GitHub Actions `ci` and
  `security` workflows executed for the first time on 9456485.
