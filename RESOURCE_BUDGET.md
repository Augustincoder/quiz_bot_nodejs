# RESOURCE BUDGET — `quiz_bot_nodejs` (512 MiB RAM / 0.2 vCPU)

Aligned with [src/config/resourcePolicy.js](file:///home/orvex/code/quiz_bot_nodejs/src/config/resourcePolicy.js) and `Audit.txt` Section 18.  
PostgreSQL and Redis run on external managed hosts.

---

## 1. Memory Allocation Budget

| Component | Target Budget (MiB) | Enforced Limit / Control |
|---|---:|---|
| Node.js runtime & baseline deps | 65 | Measured startup RSS: 44.77 MiB |
| Core JS live objects | 55 | `--max-old-space-size=300` |
| Timetable indexed data | 40 | Single active snapshot + atomic swap |
| Local session & metadata cache | 25 | `ByteBoundedCache` + `TTLMap` caps |
| Official test data | 20 | `deepFreeze` shared in-memory structure |
| Network & DB buffers | 15 | `DB_POOL_MAX=8` |
| Rust native steady allocations | 20 | `RUST_RAYON_THREADS=1` |
| Rendering temporary allocation | 35 | Bounded render concurrency + shape cache trim every 50 renders |
| Parsing/indexing temporary allocation | 55 | `MAX_PARSE_BLOCKS=1500`, `docx_parse` concurrency=1, 64 MiB gzip cap |
| GC, allocator & overhead | 40 | `ResourceController` hysteresis |
| **Target Maximum Working Set** | **370 MiB** | `RESOURCE_POLICY.TARGET_WORKING_SET_MIB` |
| **Safety Headroom (from 512 MiB)** | **142 MiB** | Zero OOM kill target |

## 2. File & Payload Policy (`RESOURCE_POLICY`)

| Limit Constant | Value |
|---|---:|
| `MAX_DOCX_FILE_BYTES` | 10 MiB |
| `MAX_DOCX_UNCOMPRESSED_BYTES` | 20 MiB |
| `MAX_DOCX_QUESTIONS` | 300 |
| `MAX_IMAGE_UPLOAD_BYTES` | 10 MiB |
| `MAX_GZIP_DECOMPRESSED_BYTES` | 64 MiB |
| `MAX_AI_INPUT_CHARS` | 20,000 chars |
| `MAX_WIDGET_PAYLOAD_BYTES` | 64 KiB |
| `MAX_INLINE_WIDGET_COMPRESSED_BYTES` | 4,096 bytes |

## 3. CPU & Latency SLOs (0.2 vCPU)

| SLO Metric | Budget | Measured (Phase 12) |
|---|---:|---:|
| Normal RSS | `< 330 MiB` | `114.80 MiB` |
| Peak RSS | `< 420 MiB` | `114.80 MiB` |
| Event Loop Delay p95 | `< 50 ms` | `10.14 ms` |
| Event Loop Delay p99 | `< 150 ms` | `10.14 ms` |
| Rust Rayon Worker Threads | `1` | `1` (default) |
| DOCX Parsing Concurrency | `1` | `1` |
