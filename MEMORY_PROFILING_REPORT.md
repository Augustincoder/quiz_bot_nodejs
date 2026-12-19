# MEMORY PROFILING REPORT — `quiz_bot_nodejs`

**Target Limit:** 512 MiB container memory limit  
**Measurement Date:** 2026-12-19  
**Validation Tool:** [scripts/benchmark_phase12_validation.js](file:///home/orvex/code/quiz_bot_nodejs/scripts/benchmark_phase12_validation.js)

---

## 1. Mixed Workload Soak Profile (1,000 Iterations)

Simulated workload combining `ByteBoundedCache` churn (1,000 × 4 KiB buffers = 4 MiB total throughput into a 512 KiB cap), `QuizStateMachine` revision/pause/resume cycles, and `roomManager` room create/join/delete cycles:

| Metric | Measured Value | Budget / SLO | Status |
|---|---:|---:|---|
| Start RSS (post-init) | 128.05 MiB | — | — |
| End RSS (post-GC) | **114.80 MiB** | < 330 MiB | ✅ PASS |
| Peak RSS | **114.80 MiB** | < 420 MiB | ✅ PASS |
| Net RSS Growth | **-13.25 MiB** | No monotonic growth | ✅ PASS |
| Start Heap Used | 18.31 MiB | — | — |
| End Heap Used | **18.48 MiB** | Stable | ✅ PASS |
| Cache Cap Enforcement | 128 entries / **524,288 B** | <= 524,288 B | ✅ PASS |

## 2. Native Rust 2D Renderer Memory Stability

From `node --expose-gc scripts/test_rust_image_render.js` (50 consecutive 2250×1378 PNG renders):
- **RSS before:** 87.02 MB
- **RSS after:** 85.91 MB
- **RSS delta:** **-1.11 MB** (well below +20 MB ceiling)
- `cosmic-text` shape-run cache is trimmed every 50 renders (unit tested via `renderer::tests::test_shape_run_cache_trim_every_50_renders`).

## 3. Key Memory Fixes Implemented

1. **External / ArrayBuffer double-counting fix (`watchdogService.js`, Phase 5):** Stopped adding `arrayBuffers` on top of `external` (in Node.js `external` already includes `arrayBuffers`).
2. **Linux cgroup v1/v2 awareness (`watchdogService.js`, Phase 5):** Reads container memory usage from cgroup files when available, with hysteresis thresholds to prevent oscillation.
3. **`ByteBoundedCache` (`src/infrastructure/resource-budget/ByteBoundedCache.js`, Phase 5):** Dual eviction by `maxEntries` and `maxSizeBytes` plus per-entry max byte limit and TTL expiry.
4. **`ResourceController` (`src/infrastructure/resource-budget/ResourceController.js`, Phase 5):** Centralized memory-pressure GC trigger replacing scattered ad-hoc `global.gc()` calls.
5. **Bounded gzip decompression (`rust-core/src/indexer.rs`, Phase 6):** Rejects payloads expanding past 64 MiB (`MAX_DECOMPRESSED_BYTES`).
6. **Bounded widget & history structures (Phases 5 & 10):** `cardQueue` and `historyStack` capped in `flashcardWidget.html`; `deck.history` capped at 50 entries in `cramReviewHandler.js`.
7. **Compact inline widgets (Phase 10):** All 3 inline Telegram 10.4 widgets verified strictly `<= 4096 bytes` zlib-compressed (`inlineFlashcard.html`: 3,921 B, `inlineDocxHealer.html`: 3,091 B, `inlineWeather.html`: 3,745 B).

## 4. 512 MiB Headroom Analysis

- Measured idle startup RSS: **44.77 MiB**
- Measured post-indexing + 50x render + 1,000-iter soak steady RSS: **114.80 MiB**
- Remaining headroom below 330 MiB normal budget: **215.20 MiB**
- Remaining headroom below 512 MiB hard container limit: **397.20 MiB**
- Note: Full production runtime adds Telegraf polling, active Socket.IO rooms, BullMQ workers, and live PostgreSQL/Redis sockets — validate peak RSS on staging inside a real 512 MiB cgroup container.
