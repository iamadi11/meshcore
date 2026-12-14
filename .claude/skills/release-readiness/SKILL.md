---
name: release-readiness
description: Assess whether MeshCore meets release criteria without releasing. Use when asked about release status.
---
# Release readiness
Run `make release-check` and review `docs/operations/release-checklist.md` item by item.
Output a table: criterion / evidence / pass|fail|not-run. Any fail or not-run blocks release.
Release itself requires explicit human authorisation (see `release` skill).
