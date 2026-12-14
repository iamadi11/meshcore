# 0001. Rust for the core implementation
- **Status:** Accepted · **Date:** 2026-12-14
## Context
The core must be embeddable in native apps on desktop/mobile, memory-safe on untrusted input, and have a C ABI.
## Options considered
Rust; Go; C++; TypeScript-only.
## Decision
Rust (stable, pinned via `rust-toolchain.toml`). `unsafe` is denied workspace-wide except in `meshcore-ffi`.
## Consequences
C ABI and per-language bindings are required. Browser support comes from an independent TS implementation (ADR-0009).
