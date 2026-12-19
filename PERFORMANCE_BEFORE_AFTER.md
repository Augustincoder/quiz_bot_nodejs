# PERFORMANCE BEFORE / AFTER — `quiz_bot_nodejs`

**Baseline File:** [PERFORMANCE_BASELINE.json](file:///home/orvex/code/quiz_bot_nodejs/PERFORMANCE_BASELINE.json) (2026-12-19)  
**Validation Script:** [scripts/benchmark_phase12_validation.js](file:///home/orvex/code/quiz_bot_nodejs/scripts/benchmark_phase12_validation.js) (`node --expose-gc scripts/benchmark_phase12_validation.js`)  
**Environment:** Node.js `v22.23.5`, Linux x64, Rust `1.100.1`, NAPI-RS `napi8`

---

## 1. Side-by-Side Comparison

| Metric | Baseline (Phase 0) | Final Verified (Closure 2) | Delta | Target SLO | Status |
|---|---:|---:|---:|---:|---|
| Startup RSS | 44.02 MiB | **44.62 MiB** | +0.60 MiB | < 330 MiB | ✅ PASS |
| 300-Question Parse (`parsedCount: 300`, `invalid: 0`, `dup: 0`) | N/A | **14.66 ms** | Verified 300/300 | < 150 ms | ✅ PASS |
| 1,398-Group Rust File Index (`schedulesByClassId: 1398`, `totalClasses: 1903`) | 346.9 ms | **273.31 ms** | **-73.59 ms (-21.2%)** | < 500 ms | ✅ PASS |
| 1,398-Group Rust Gzip Index (`npm run test:rust`) | 331.1 ms | **280.4 ms** | **-50.7 ms (-15.3%)** | < 500 ms | ✅ PASS |
| Batch SHA-256 (1,398 Groups) | 152.2 ms | **118.5 ms** | **-33.7 ms (-22.1%)** | < 300 ms | ✅ PASS |
| 50x Rust Render (avg, 2250×1378 PNG) | 25.34 ms | **18.31 ms** | **-7.03 ms (-27.7%)** | < 60 ms | ✅ PASS |
| 50x Rust Render (p95) | N/A | **20.16 ms** | — | < 60 ms | ✅ PASS |
| 50x Rust Render (max) | 32.14 ms | **21.87 ms** | **-10.27 ms (-31.9%)** | < 60 ms | ✅ PASS |
| 50x Rust Render Stress RSS Delta (`test_rust_image_render.js`) | -1.2 MB | **-2.53 MB** | Flat / no leak | < +20 MB | ✅ PASS |
| Mixed Soak (1,000 iters) End RSS | N/A | **114.09 MiB** | **-12.76 MiB** vs start | < 330 MiB | ✅ PASS |
| Mixed Soak Peak RSS | N/A | **114.09 MiB** | 397.9 MiB headroom | < 420 MiB | ✅ PASS |
| Mixed Soak Heap Used Delta | N/A | **+0.17 MiB** (18.31 → 18.48) | Flat | No monotonic growth | ✅ PASS |
| Cache Bound Check (1,000 × 4 KiB into 512 KiB cap) | Unbounded | **128 entries / 524,288 B** | Strictly capped | `<= 524,288 B` | ✅ PASS |
| Event Loop Delay p50 | 20.25 ms *(res 20ms)* | **10.54 ms** *(res 10ms)* | Under active load | — | ✅ PASS |
| Event Loop Delay p95 | 20.28 ms *(res 20ms)* | **10.54 ms** *(res 10ms)* | Under active load | **< 50 ms** | ✅ PASS |
| Event Loop Delay p99 | 20.41 ms *(res 20ms)* | **10.54 ms** *(res 10ms)* | Under active load | **< 150 ms** | ✅ PASS |

## 2. Key Structural Optimizations

1. **Zero-alloc tuple sorting & inline hashes (Phase 6):** Removed temporary heap allocations per lesson in `rust-core/src/models.rs` and computed `schedule_hash` inline during indexing.
2. **Shared `Arc<str>` tables in Rust indexer (`RST-03`):** Eliminates repeated heap cloning of room, teacher, and subject strings across thousands of lessons.
3. **Periodic pressure-aware `malloc_trim` (`RST-06`):** Trims glibc arenas every 10 renders or on PNG > 1 MiB instead of every render — cut average render time to **18.31 ms (-27.7%)** and RSS delta to **-2.53 MB**.
4. **Group-indexed subscriber map (`PERF-006`):** `indexSubscribersByGroup()` prevents repeated O(N×M) scans during scheduler ticks.
5. **Byte-bounded LRU caches & O(1) Socket.IO index (Phases 5 & 9):** Hard byte caps and instant disconnect lookup.
