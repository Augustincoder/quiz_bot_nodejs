# REGRESSION TEST MATRIX — `quiz_bot_nodejs`

**Final Run Date:** 2026-12-19  
**Commands Verified:**
- `npm test` — **Exit 0 (66/66 Node test suites PASS)**
- `npm run test:rust` — **Exit 0 (100% parity across 1,398 groups + 50x renderer stress PASS)**
- `cargo test --manifest-path rust-core/Cargo.toml` — **Exit 0 (8/8 Rust unit tests PASS)**
- `node --expose-gc scripts/benchmark_phase12_validation.js` — **Exit 0 (7/7 SLOs PASS: `parsedCount: 300`, `classesCount: 1398`)**

---

## 1. Phase-Specific Audit Regression Suites

| Phase | Test Suite | Audit IDs Covered | Result |
|---|---|---|---|
| Phase 1 | `scripts/test_audit_phase1_quiz_correctness.js` | `BUG-001`, `BUG-007`, `BUG-008`, `BUG-012`, `16.3`, `Q-01`..`Q-21` | ✅ PASS |
| Phase 2 | `scripts/test_audit_phase2_data_integrity.js` | `BUG-002`, `BUG-003`, `BUG-009`, `DB-01`..`DB-18` (incl. `shelf_items` dual-write & `buildShelfItemKey`) | ✅ PASS |
| Phase 3 | `scripts/test_audit_phase3_session_concurrency.js` | `CON-001`..`CON-005` | ✅ PASS |
| Phase 4 | `scripts/test_audit_phase4_ai_docx.js` | `BUG-004`, `BUG-005`, `BUG-006`, `AI-01`..`AI-10`, `DOC-01`..`DOC-10` | ✅ PASS |
| Phase 5 | `scripts/test_audit_phase5_memory_perf.js` | `RAM-001`..`RAM-010`, `PERF-001`..`PERF-005`, `PERF-007`..`PERF-009` | ✅ PASS |
| Phase 6 | `npm run test:rust` + `cargo test` | `RST-05`, `RST-09`, `RST-10`, `RST-13`, `PERF-004`, `BUG-010` | ✅ PASS (8/8 Rust + 100% parity) |
| Phase 7 | `scripts/test_audit_phase7_schedule_weather.js` | `BUG-010`, `BUG-011`, `SCH-001`..`SCH-010` (incl. live `AcademicCalendar`, `schedule_removed`, String room IDs), `WTH-01`..`WTH-05` | ✅ PASS |
| Phase 8 | `scripts/test_audit_phase8_queues_reliability.js` | `QUE-01` (`releaseNotificationLocks`), `QUE-03`..`QUE-12` | ✅ PASS |
| Phase 9 | `scripts/test_audit_phase9_socket_multiplayer.js` | `SOC-01`..`SOC-13` | ✅ PASS |
| Phase 10 | `scripts/test_audit_phase10_ui_ux.js` | `UX-01`..`UX-05`, `UX-07`..`UX-09`, `UX-11`..`UX-20` (incl. `>= 12px` font floor & inline <= 4096B) | ✅ PASS |
| Phase 11 | `scripts/test_audit_phase11_defensive_security.js` | `SEC-01`, `SEC-03`, `SEC-04`, `SEC-07`, `SEC-09` (6/6 checks) | ✅ PASS |
| Phase 12 | `scripts/benchmark_phase12_validation.js` | Final SLO validation (300/300 parse, 1398/1398 index, RSS, heap, event loop, cache bound) | ✅ PASS (7/7 SLOs) |

## 2. Legacy Suites Re-Verified in `npm test` (55+ Existing Suites)

All existing suites wired in `package.json` passed cleanly, including:
- Core & parsers: `test_smart_docx_parser.js`, `test_group_normalization.js`, `test_utf8_truncation.js`, `test_block_natural_sorting.js`, `test_docx_fix_errors_and_zod.js`
- Schedule & weather: `test_weekend_schedule.js`, `test_schedule_diff_sensitivity.js`, `test_building_logic.js`, `test_building_keyboard.js`, `test_smart_schedule_v2.js`, `test_smart_holidays.js`, `test_smart_weather.js`, `test_weather_widget.js`, `test_worker_indexer.js`, `test_rust_fallback.js`
- Queues & resilience: `test_circuit_breaker.js`, `test_extreme_resilience.js`, `test_redis_resilience.js`, `test_supabase_resilience_and_timeout.js`, `test_bullmq_rolling_deploy_fix.js`, `test_broadcast_targeting_and_stale_queue.js`, `test_resilience_broadcast_weather_remote.js`
- Security & widgets: `test_socket_auth.js`, `test_admin_fixes.js`, `test_phase2_fixes.js`, `test_secure_share_links.js`, `test_error_reporter.js`, `test_docx_healer_widget.js`, `test_widget_system_deep_fixes.js`, `test_feature_flags_master_suite.js`
- Historical audits: `test_phase1..4_fixes.js`, `test_audit_stage1..4.js`, `test_audit_55_stage1..5.js`, `test_deep_audit_fixes.js`, `test_memory_leak_audit_fixes.js`, `test_senior_audit_fixes.js`, `test_deep_technical_audit_fixes.js`, `test_senior_95_audit_fixes.js`, `test_master_interactive_suite.js`
