# DATABASE MIGRATION PLAN — `quiz_bot_nodejs`

**Target Database:** PostgreSQL (Supabase / managed PostgreSQL)  
**New Migrations Added on `audit/remediation`:**
1. [migrations/001_audit_data_integrity.sql](file:///home/orvex/code/quiz_bot_nodejs/migrations/001_audit_data_integrity.sql) (Phase 2)
2. [migrations/002_admin_audit_logs.sql](file:///home/orvex/code/quiz_bot_nodejs/migrations/002_admin_audit_logs.sql) (Phase 11 — `SEC-04`)

---

## 1. Pre-Migration Checklist

1. **Take verified backup (`SEC-11`):**
   ```bash
   pg_dump "$DATABASE_URL" --format=custom --file="backup_pre_audit_$(date +%Y%m%d_%H%M%S).dump"
   ```
2. **Test restore on a staging/scratch database** before running in production.
3. **Verify TLS certificate settings (`SEC-01`):** `DB_SSL_REJECT_UNAUTHORIZED=true` and `DB_SSL_CA` configured when required.
4. **Apply migrations using the dedicated migration role (`SEC-13`)**, not the runtime app role.

## 2. Migration Execution (Zero-Downtime, Idempotent)

Both migrations use `IF NOT EXISTS` and safe additive changes so they can be re-run safely and do not break currently running app instances:

```bash
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/001_audit_data_integrity.sql
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/002_admin_audit_logs.sql
```

### Verification Queries
```sql
SELECT to_regclass('public.admin_audit_logs') AS admin_audit_table;
SELECT indexname FROM pg_indexes WHERE tablename = 'admin_audit_logs';
```

## 3. Rollback Procedures

- `migrations/002_admin_audit_logs.sql` is purely additive. Application code gracefully skips DB persistence if the table is absent (`adminAuditService.js`). To remove:
  ```sql
  DROP TABLE IF EXISTS admin_audit_logs;
  ```
- For `migrations/001_audit_data_integrity.sql`, restore from the pre-migration `pg_dump` backup if rollback is needed:
  ```bash
  pg_restore --clean --if-exists --dbname="$MIGRATION_DATABASE_URL" backup_pre_audit_<timestamp>.dump
  ```

## 4. Database Role Separation (`SEC-13`)

| Role | Permissions | Used By |
|---|---|---|
| `quizbot_migrator` | `CREATE`, `ALTER`, `DROP`, `INDEX` on schema `public` | CI/CD & manual migration runs only |
| `quizbot_runtime` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` on application tables; no DDL | Production Node.js container (`DATABASE_URL`) |

## 5. Data Retention Policy (`SEC-12`)

| Data Category | Recommended Retention | Notes |
|---|---|---|
| `admin_audit_logs` | 365 days | Sanitized metadata only (no tokens/secrets) |
| Quiz attempt results & leaderboard | Active academic year + 1 year | Minimal PII |
| Temporary Redis quiz/cram sessions | 2 hours – 24 hours TTL | Auto-expiring |
| Uploaded DOCX / image temp files | Immediately deleted in `finally` | Never retained long-term |
| Broadcast progress keys | 24 hours TTL | Redis auto-expiry |
| Error alert dedup cache | 60 seconds in-memory | Bounded at 200 entries |
