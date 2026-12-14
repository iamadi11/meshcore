# MeshCore developer commands. Every target runs real checks; failures propagate.
SHELL := /usr/bin/env bash
.SHELLFLAGS := -euo pipefail -c
TS_SDK := sdks/typescript
DEMO := apps/demo-web

.PHONY: help doctor bootstrap build test test-rust test-ts test-kotlin test-interop lint fmt fmt-check verify security docs context resume status benchmark release-check fuzz clean

help: ## List targets
	@grep -E '^[a-z-]+:.*##' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-14s %s\n", $$1, $$2}'

doctor: ## Check prerequisites and repository configuration
	@scripts/doctor.sh

bootstrap: ## Fetch Rust crates and install JS dependencies (lockfile-exact)
	cargo fetch --locked
	@if [ -f $(TS_SDK)/package.json ]; then (cd $(TS_SDK) && npm ci); fi
	@if [ -f $(DEMO)/package.json ]; then (cd $(DEMO) && npm ci); fi

build: ## Build all Rust crates and JS packages
	cargo build --workspace --all-targets --locked
	@if [ -f $(TS_SDK)/package.json ]; then (cd $(TS_SDK) && npm run build); fi
	@if [ -f $(DEMO)/package.json ]; then (cd $(DEMO) && npm run build); fi

test: test-rust test-ts test-interop ## Run all test suites

test-rust: ## Rust unit + integration tests
	cargo test --workspace --locked

test-ts: ## TypeScript SDK tests (typecheck + unit + conformance vectors)
	@if [ -f $(TS_SDK)/package.json ]; then (cd $(TS_SDK) && npm run typecheck && npm test); else echo "TS SDK absent"; exit 1; fi

test-kotlin: ## Kotlin/JVM binding over the C ABI (needs JDK 21 + Gradle)
	cargo build --locked -p meshcore-ffi
	cd bindings/kotlin && gradle --no-daemon test

test-demo: ## Demo web app: typecheck, unit tests, build, e2e (real browser + native peer)
	cd $(DEMO) && npm ci && npm run typecheck && npm test && npm run build && npm run e2e

test-interop: ## Cross-language interoperability (Rust native peer <-> TS peer)
	@scripts/interop.sh

lint: ## Clippy (deny warnings) + TS typecheck
	cargo clippy --workspace --all-targets --locked -- -D warnings
	@if [ -f $(TS_SDK)/package.json ]; then (cd $(TS_SDK) && npm run typecheck); fi

fmt: ## Format Rust code
	cargo fmt --all

fmt-check: ## Check formatting
	cargo fmt --all -- --check

verify: fmt-check lint test-rust test-ts ## Pre-integration gate (fmt, lint, tests)
	@scripts/agent-check.sh

security: ## Dependency audit + secret scan + negative security tests
	@scripts/security.sh

docs: ## Build Rust API docs (warnings are errors) and check doc links
	RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --locked
	@scripts/check-docs.sh

context: ## Generate a bounded context pack: make context TASK="..." [PATHS="..."]
	@scripts/context-pack.sh "$(TASK)" $(PATHS)

resume: ## Reconstruct project state for a new agent session
	@scripts/resume.sh

status: ## Short git + state summary
	@git status -sb | head -20; echo; sed -n '1,25p' docs/agent-state/NEXT.md

benchmark: ## Run benchmarks (release build)
	cargo run --release --locked -p meshcore-cli --bin meshcore -- bench

fuzz: ## Property-based fuzzing of decoders (bounded, stable toolchain)
	PROPTEST_CASES=20000 cargo test --release --locked -p meshcore-proto --test fuzz_decode

release-check: ## Release-readiness assessment (does NOT release)
	@scripts/release-check.sh

clean:
	cargo clean
