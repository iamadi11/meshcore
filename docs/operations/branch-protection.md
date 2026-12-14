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

## Bot-authored PRs (`bot-pr` workflow)
GitHub never lets a PR's author approve it. Claude sessions push under the owner's account, so
`.github/workflows/bot-pr.yml` opens a draft PR into `dev` as the separate `strikebotclaude` account
whenever a `claude/**` branch is pushed (one PR per branch; later pushes update it). The session then
fills in the description and marks it ready; the owner reviews and approves.

Owner setup (once):
1. Settings → Collaborators: invite `strikebotclaude` with **Write** access (never admin); accept as the bot.
2. As the bot, create a **classic** personal access token with only the `repo` scope and an expiry, and
   save it as the repository secret `BOT_PR_TOKEN`. (A fine-grained token can only target repositories
   owned by the bot or its organizations, not this one. The classic token reaches every repository the
   bot can access; move this repository into an organization or use a GitHub App to narrow that.)
3. Keep "Require approval of the most recent reviewable push" **off** on `dev`: commits are still
   pushed by the owner's account, so that rule would block the owner's approval again.

Without the secret the workflow logs a warning and does nothing.
