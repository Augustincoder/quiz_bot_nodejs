# PRODUCTION RUNBOOK — `quiz_bot_nodejs`

**Target Envelope:** 512 MiB RAM / 0.2 vCPU (external PostgreSQL & Redis)  
**Environment Template:** [.env.example](file:///home/orvex/code/quiz_bot_nodejs/.env.example)

---

## 1. Recommended Production Environment Variables

```bash
NODE_ENV=production
NODE_OPTIONS="--expose-gc --max-old-space-size=300"
RUST_RAYON_THREADS=1
DB_POOL_MAX=8
DB_SSL_REJECT_UNAUTHORIZED=true
DB_SSL_CA=/path/to/ca-certificate.crt
REDIS_TLS_REJECT_UNAUTHORIZED=true
REDIS_TLS_CA=/path/to/redis-ca.crt
ADMIN_INITDATA_MAX_AGE_SEC=900
GEMINI_MODEL=gemini-2.5-flash
ACADEMIC_SEMESTER_START=2026-09-07
LOG_LEVEL=info
```

## 2. Health & Diagnostics Endpoints

- `GET /` — Lightweight liveness check (`200 OK`)
- `GET /health` — Health router status
- `GET /api/admin/diagnostics` *(requires `x-admin-key` or admin `x-telegram-init-data`)* — Memory (RSS, heap, external), PostgreSQL pool & breaker state, Redis status, BullMQ queue counts, Rust native core status
- `GET /api/admin/timetable/status` — EduPage transport diagnostics

## 3. Memory Zone Escalation (`ResourceController` / `watchdogService`)

| Container Memory | Zone | Automated / Operator Action |
|---|---|---|
| `< 280 MiB` | Normal | Full service |
| `280–330 MiB` | Elevated | Reduce prewarm concurrency |
| `330–370 MiB` | High | Pause prewarm, evict caches |
| `370–410 MiB` | Severe | Defer heavy DOCX/render jobs |
| `410–450 MiB` | Critical | Quiz operations only |
| `> 450 MiB` | Emergency | Capture diagnostics snapshot, controlled restart |

## 4. Queue Pause / Resume Governance (`QUE-12`)

`queues.js` honors explicit operator pause via `setManualQueuePause(true)` so automatic `ensureQueueResumed` does NOT override an incident freeze. Resume explicitly after resolving downstream Telegram/DB issues.

## 5. Secret Management & Rotation (`SEC-02`)

Store all secrets in the platform secret manager (never commit `.env`):
- `BOT_TOKEN`, `SECOND_BOT` — rotate via `@BotFather`
- `ADMIN_API_KEY`, `WIDGET_SECRET`, `SHARE_LINK_SECRET` — generate 32+ byte random values independently; rotating `WIDGET_SECRET` invalidates existing open widget tokens cleanly
- `DATABASE_URL`, `REDIS_URL` — rotate credentials on the managed provider with zero-downtime dual-user rollout
- `GEMINI_API_KEY` — rotate in Google AI Studio

## 6. External AI Data Privacy Disclosure (`SEC-14`)

When a student invokes AI quiz generation or essay analysis, only the submitted study text or image (truncated to `MAX_AI_INPUT_CHARS = 20,000`) is sent to the configured Gemini model (`GEMINI_MODEL`). Payment receipts, personal Telegram credentials, and raw database records are never sent to AI APIs. Uploaded image files are deleted inside an outer `finally` block.

## 7. Incident Rollback

```bash
git log --oneline -n 15
git revert <bad_commit_sha>
npm test && npm run test:rust
```
