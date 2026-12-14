# Release checklist

Agents may *assess* readiness (`make release-check`); they never release. A release needs a named
human maintainer's explicit authorisation, recorded in the release PR.

1. `make release-check` passes on the release commit (it fails while blockers exist, CI has not
   run, or the CHANGELOG lacks a section for the version).
2. A green GitHub Actions run exists for that exact commit on all required jobs
   (see `docs/operations/branch-protection.md`); record its URL in the PR.
3. `docs/architecture/compatibility.md` lists only platforms with passing evidence for this commit.
4. `docs/security/threat-model.md` residual risks reviewed; open security issues triaged.
5. CHANGELOG `## [x.y.z] - YYYY-MM-DD` written; version bumped in `Cargo.toml` and
   `sdks/typescript/package.json` (protocol version unchanged unless an ADR says otherwise).
6. Independent review of the release diff (`dev...release-branch`).
7. Human maintainer merges `dev` → `main`, tags `vx.y.z`, and publishes artifacts. Package
   registry publishing (crates.io, npm) is intentionally not automated yet (`publish = false`).
