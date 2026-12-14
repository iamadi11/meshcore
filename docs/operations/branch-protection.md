# Branch protection and rulesets (to apply once the GitHub repository exists)

Not yet applied: no remote exists (BLOCKERS B-1). Do not assume these protections are active.

## `main`
- Require pull request; 1+ approving review from a human maintainer; dismiss stale approvals.
- Required status checks (strict): `rust-lint`, `rust-test (ubuntu-24.04)`, `rust-test (macos-15)`,
  `rust-test (windows-2025)`, `typescript`, `protocol-vectors-up-to-date`, `interop`, `ffi-c`, `docs`,
  `cargo-deny`, `secrets`.
- Block force pushes and deletions; require linear history off (merge commits allowed from `dev`).
- Restrict who can push: release managers only. Agents have no bypass.

## `dev`
- Require pull request with the same required checks; 1 approving review (independent reviewer:
  a human or a reviewer agent identity distinct from the author).
- Block force pushes and deletions. Auto-merge allowed once checks + review pass.

## Apply with gh (owner credentials required)
```bash
gh api -X PUT repos/OWNER/meshcore/branches/main/protection --input docs/operations/protection-main.json
gh api -X PUT repos/OWNER/meshcore/branches/dev/protection --input docs/operations/protection-dev.json
```
Then verify: `gh api repos/OWNER/meshcore/branches/main/protection | jq '.required_status_checks.contexts'`.
