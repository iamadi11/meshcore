# Blockers

## Active

### B-1 No GitHub remote / invalid GitHub credentials
- **What:** `gh auth status` reports the `GH_TOKEN` is invalid; no MeshCore repository exists in the accessible GitHub account.
- **Impact:** no push, no remote CI runs, no branch protection/rulesets. All CI results in this repo are *local* runs of the same commands; GitHub Actions workflows are written but have **never executed**.
- **Why not autonomous:** creating a public repository and configuring protections requires the owner's credentials and authorisation.
- **Unblock:** create the repository, then `git remote add origin <url> && git push -u origin main dev`; apply `docs/operations/branch-protection.md`.

## Resolved
