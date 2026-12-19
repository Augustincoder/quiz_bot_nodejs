# AUDIT BASELINE — `quiz_bot_nodejs`

**Branch:** `audit/remediation` (branched from `main` at `ee6ae0e`)  
**Date:** 2026-12-19  
**Target Runtime Envelope:** 512 MiB RAM / 0.2 vCPU (modular monolith)

## 1. Runtime Entrypoints

| Entrypoint | Role |
|---|---|
| `index.js` | Main bot process, Telegraf middleware/handlers, HTTP server, Socket.IO, cron dispatchers, startup/shutdown lifecycle |
| `src/widgets/widgetServer.js` | Telegram WebApp & inline HTML widget HTTP endpoints |
| `src/jobs/workers.js` | BullMQ workers (`broadcastWorker`, `quizTimerWorker`) |
| `src/workers/timetableIndexWorker.js` | Off-main-thread timetable indexing worker |
| `rust-core/src/lib.rs` | NAPI-RS native core (timetable indexing, SHA-256 hashing, diffing, 2D PNG rendering) |

## 2. Toolchain & Native ABI Versions

| Component | Version |
|---|---|
| Node.js | `v22.23.5` |
| npm | `10.9.9` |
| rustc | `1.100.1 (20ddd0171 2026-11-25)` |
| cargo | `1.100.1 (3acc79c0c 2026-11-05)` |
| NAPI-RS ABI | `napi8` (`rust-core/Cargo.toml`: `napi = "2"`, features `["napi8", "async"]`) |
| Native binary | `rust-core/quiz_rust_core.linux-x64-gnu.node` (5,058,216 bytes) |

## 3. Existing Database Migrations (`migrations/`)

1. `migrations/local_test_schema_and_seed.sql`
2. `migrations/migrate_subjects_and_tests.sql`
3. `migrations/supabase_optimization_and_rls.sql`
4. `migrations/supabase_smart_holidays.sql`
5. `migrations/supabase_smart_schedule_v2.sql`
6. `migrations/supabase_smart_weather.sql`
7. `migrations/supabase_user_bot_status.sql`

## 4. Key Installed Dependencies (`package.json`)

| Package | Version Range |
|---|---|
| `telegraf` | `^4.16.3` |
| `bullmq` | `^5.73.5` |
| `ioredis` | `^5.10.1` |
| `pg` | `^8.23.1` |
| `sharp` | `^0.35.6` |
| `socket.io` | `^4.8.3` |
| `zod` | `^4.3.6` |
| `@google/generative-ai` | `^0.24.1` |
| `mammoth` | `^1.7.2` |
| `express` | `^4.22.1` |
| `node-cron` | `^4.2.1` |
| `winston` | `^3.19.0` |
| `@sentry/node` | `^10.48.0` |
