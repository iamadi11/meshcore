---
name: release
description: Procedure for cutting a MeshCore release. Requires explicit human authorisation; never run autonomously.
---
# Release
**Stop unless a human has explicitly authorised this specific release in the current session.**
1. `release-readiness` must be all-pass.
2. Bump versions, update `CHANGELOG.md`, open PR `dev → main`.
3. Human merges; tag `vX.Y.Z` on the merge commit; CI builds artefacts.
Never force-push, never tag unreviewed commits.
