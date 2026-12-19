# TEST BASELINE — `quiz_bot_nodejs`

**Date:** 2026-12-19  
**Commit:** `ee6ae0e` (`main`)

| Suite | Command | Status | Notes |
|---|---|---|---|
| Node.js unit/regression suite | `npm test` | ✅ PASS (exit 0) | 56 test scripts executed in 39s; 0 failures (note: PG connection refused warnings in sandbox where local PG on `:5433` is stopped; tests exercise graceful fallbacks) |
| Rust NAPI parity & render suite | `npm run test:rust` | ✅ PASS (exit 0) | `test_rust_indexer_parity.js` + `test_rust_image_render.js` both passed 100% |
| Rust Cargo unit tests | `cargo test --manifest-path rust-core/Cargo.toml` | ✅ PASS (exit 0) | 7 passed, 0 failed, 0 ignored (0.18s) |
| ESLint | `npm run lint` | ⚠️ FAIL (exit 1) | 150 problems: 29 errors, 121 warnings (pre-existing) |

## Pre-existing ESLint Error Summary (Samples)

- `scripts/benchmark_baseline.js`: `no-undef` for `performance` (7 errors)
- `scripts/cloudflare-worker-edupage.js`: `Parsing error: 'import' and 'export' may appear only with 'sourceType: module'`
- `scripts/test_audit_55_stage3.js`: `no-undef` for `URLSearchParams`
- Remaining errors/warnings are pre-existing across `scripts/` and `src/` (tracked for later cleanup phases; unrelated to Phase 1 runtime fixes).
