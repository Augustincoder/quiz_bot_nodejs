# PERFORMANCE BEFORE / AFTER — `quiz_bot_nodejs`

**Baseline File:** [PERFORMANCE_BASELINE.json](file:///home/orvex/code/quiz_bot_nodejs/PERFORMANCE_BASELINE.json) (2026-12-19)  
**Validation Script:** [scripts/benchmark_phase12_validation.js](file:///home/orvex/code/quiz_bot_nodejs/scripts/benchmark_phase12_validation.js) (`node --expose-gc scripts/benchmark_phase12_validation.js`)  
**Environment:** Node.js `v22.23.5`, Linux x64, Rust `1.100.1`, NAPI-RS `napi8`

---

## 1. Side-by-Side Comparison

| Metric | Baseline (Phase 0) | Final Verified (Closure) | Delta | Target SLO | Status |
|---|---:|---:|---:|---:|---|
| Startup RSS | 44.02 MiB | **44.79 MiB** | +0.77 MiB | < 330 MiB | ✅ PASS |
| 300-Question Parse (`parsedCount: 300`, `invalid: 0`, `dup: 0`) | N/A | **14.41 ms** | Verified 300/300 | < 150 ms | ✅ PASS |
| 1,398-Group Rust File Index (`schedulesByClassId.size: 1398`, `totalClasses: 1903`) | 346.9 ms | **242.3 ms** | **-104.6 ms (-30.2%)** | < 500 ms | ✅ PASS |
| 1,398-Group Rust Gzip Index (`npm run test:rust`) | 331.1 ms | **273.1 ms** | **-58.0 ms (-17.5%)** | < 500 ms | ✅ PASS |
| Batch SHA-256 (1,398 Groups) | 152.2 ms | **122.7 ms** | **-29.5 ms (-19.4%)** | < 300 ms | ✅ PASS |
| 50x Rust Render (avg, 2250×1378 PNG) | 25.34 ms | **20.02 ms** | **-5.32 ms (-21.0%)** | < 60 ms | ✅ PASS |
| 50x Rust Render (p95) | N/A | **21.79 ms** | — | < 60 ms | ✅ PASS |
| 50x Rust Render (max) | 32.14 ms | **22.74 ms** | **-9.40 ms (-29.2%)** | < 60 ms | ✅ PASS |
| 50x Rust Render Stress RSS Delta (`test_rust_image_render.js`) | -1.2 MB | **-1.11 MB** | Flat / no leak | < +20 MB | ✅ PASS |
| Mixed Soak (1,000 iters) End RSS | N/A | **114.59 MiB** | **-12.61 MiB** vs start | < 330 MiB | ✅ PASS |
| Mixed Soak Peak RSS | N/A | **114.59 MiB** | 397.4 MiB headroom | < 420 MiB | ✅ PASS |
| Mixed Soak Heap Used Delta | N/A | **+0.17 MiB** (18.31 → 18.48) | Flat | No monotonic growth | ✅ PASS |
| Cache Bound Check (1,000 × 4 KiB into 512 KiB cap) | Unbounded | **128 entries / 524,288 B** | Strictly capped | `<= 524,288 B` | ✅ PASS |
| Event Loop Delay p50 | 20.25 ms *(res 20ms)* | **10.31 ms** *(res 10ms)* | Under active load | — | ✅ PASS |
| Event Loop Delay p95 | 20.28 ms *(res 20ms)* | **10.31 ms** *(res 10ms)* | Under active load | **< 50 ms** | ✅ PASS |
| Event Loop Delay p99 | 20.41 ms *(res 20ms)* | **10.31 ms** *(res 10ms)* | Under active load | **< 150 ms** | ✅ PASS |

## 2. Structural Optimizations Driving Gains

1. **Zero-alloc tuple sorting & inline hashes (Phase 6):** Removed temporary heap allocations per lesson in `rust-core/src/models.rs` and computed `schedule_hash` inline during indexing in `rust-core/src/indexer.rs`.
2. **Bounded Rayon thread pool (Phase 6):** Default `RUST_RAYON_THREADS=1` eliminates oversubscription and allocator thrashing on 0.2 vCPU containers.
3. **Byte-bounded LRU caches (Phase 5):** `ByteBoundedCache` caps `widgetPayloadStore` and `imageMemoryCache` by both entry count AND byte size.
4. **O(1) Socket.IO disconnect index (Phase 9):** Replaced full-room linear scan on disconnect with `socketIndex` reverse mapping in `roomManager.js`.
5. **Batched `UNNEST` PostgreSQL writes (Phase 9):** Replaced per-player N+1 leaderboard score updates with a single batched SQL upsert.
