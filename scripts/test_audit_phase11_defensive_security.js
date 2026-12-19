'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function runTests() {
  console.log('=== Audit Phase 11: Defensive Security Hardening Tests ===\n');

  // 1. SEC-03: Log sanitizer redacts secrets, tokens, URLs, card numbers, and circular refs
  {
    const { sanitizeString, sanitizeObject } = require('../src/core/logSanitizer');

    const raw =
      'bot=123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ1234567 ' +
      'auth=Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig ' +
      'db=postgresql://admin:Sup3rSecretPass@db.host:5432/prod ' +
      'redis=rediss://default:RedisSecret@cache:6379 ' +
      'gemini=AIzaSyDummyKeyValue1234567890123456789 ' +
      'card=8600 1234 5678 9012 ' +
      'url=https://example.com?api_key=my_secret_key&ok=1';

    const clean = sanitizeString(raw);
    assert.ok(!clean.includes('ABCdefGhIJKlmNoPQRsTUVwxyZ1234567'), 'Bot token must be redacted');
    assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiJ9'), 'Bearer token must be redacted');
    assert.ok(!clean.includes('Sup3rSecretPass'), 'Postgres password must be redacted');
    assert.ok(!clean.includes('RedisSecret'), 'Redis password must be redacted');
    assert.ok(!clean.includes('AIzaSyDummyKeyValue'), 'Gemini API key must be redacted');
    assert.ok(!clean.includes('8600 1234 5678 9012'), 'Card number must be redacted');
    assert.ok(!clean.includes('my_secret_key'), 'api_key query param must be redacted');
    assert.ok(clean.includes('ok=1'), 'Harmless query param must remain intact');

    const circular = { user: 'ali', authorization: 'Bearer xyz', maxTokens: 500 };
    circular.self = circular;
    const sanitizedObj = sanitizeObject(circular);
    assert.strictEqual(sanitizedObj.authorization, '[REDACTED]');
    assert.strictEqual(sanitizedObj.user, 'ali');
    assert.strictEqual(sanitizedObj.maxTokens, 500, 'Harmless numeric maxTokens must not be redacted');
    assert.strictEqual(sanitizedObj.self, '[CIRCULAR]');
    console.log('✅ 1. SEC-03 logSanitizer redaction & circular safety passed');
  }

  // 2. SEC-03: errorReporterService redacts secrets in Telegram alerts
  {
    const errorReporter = require('../src/services/errorReporterService');
    const html = errorReporter.formatErrorMessage(
      new Error('Failed connecting to postgresql://app:TopSecretPw@host:5432/db with 123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ1234567'),
      { authorization: 'Bearer super_secret_token', source: 'unitTest' }
    );
    assert.ok(!html.includes('TopSecretPw'), 'Error alert must not contain DB password');
    assert.ok(!html.includes('ABCdefGhIJKlmNoPQRsTUVwxyZ1234567'), 'Error alert must not contain bot token');
    assert.ok(!html.includes('super_secret_token'), 'Error alert must not contain Bearer token');
    assert.ok(html.includes('unitTest'), 'Harmless context must remain');
    console.log('✅ 2. SEC-03 errorReporterService alert sanitization passed');
  }

  // 3. SEC-01: Production TLS defaults for PostgreSQL and Redis
  {
    const { resolvePostgresSslConfig } = require('../src/lib/postgres');
    const redisService = require('../src/services/redisService');

    const pgProd = resolvePostgresSslConfig('postgresql://u:p@host:5432/db?sslmode=require', { NODE_ENV: 'production' });
    assert.strictEqual(pgProd.rejectUnauthorized, true, 'Prod PostgreSQL SSL must verify certs by default');

    const pgProdOptOut = resolvePostgresSslConfig(
      'postgresql://u:p@host:5432/db?sslmode=require',
      { NODE_ENV: 'production', DB_SSL_REJECT_UNAUTHORIZED: 'false' }
    );
    assert.strictEqual(pgProdOptOut.rejectUnauthorized, false, 'Explicit false override must be honored');

    const pgLocal = resolvePostgresSslConfig('postgresql://u:p@localhost:5432/db', { NODE_ENV: 'development' });
    assert.strictEqual(pgLocal, false, 'Local non-SSL Postgres should stay false');

    const redisTlsProd = redisService.resolveRedisTlsConfig('rediss://default:p@host:6379', { NODE_ENV: 'production' });
    assert.strictEqual(redisTlsProd.rejectUnauthorized, true, 'rediss:// must verify certs by default');
    const redisPlain = redisService.resolveRedisTlsConfig('redis://localhost:6379', { NODE_ENV: 'production' });
    assert.strictEqual(redisPlain, undefined, 'Plain redis:// must not force TLS');
    console.log('✅ 3. SEC-01 production TLS defaults for PostgreSQL & Redis passed');
  }

  // 4. SEC-04: Admin audit trail service + idempotent SQL migration
  {
    const { recordAdminAction } = require('../src/services/adminAuditService');
    const entry = await recordAdminAction({
      actorId: '1001',
      actorName: 'admin_test',
      action: 'unit_test_action',
      target: 'feature_x',
      authMethod: 'telegram_bot',
      metadata: { apiKey: 'AIzaSyShouldBeRedacted1234567890123456', note: 'ok' },
    });
    assert.strictEqual(entry.actorId, '1001');
    assert.strictEqual(entry.metadata.apiKey, '[REDACTED]');
    assert.strictEqual(entry.metadata.note, 'ok');

    const migrationSql = fs.readFileSync(path.join(__dirname, '../migrations/002_admin_audit_logs.sql'), 'utf8');
    assert.ok(migrationSql.includes('CREATE TABLE IF NOT EXISTS admin_audit_logs'));
    assert.ok(migrationSql.includes('CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created_at'));
    console.log('✅ 4. SEC-04 adminAuditService & migration 002 passed');
  }

  // 5. SEC-09: Production client error masking
  {
    const { formatClientError } = require('../src/core/logSanitizer');
    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      assert.strictEqual(
        formatClientError(new Error('SELECT * FROM users failed: password mismatch'), 'Internal error', 500),
        'Internal error',
        '500 errors in production must never leak raw error message'
      );
      assert.strictEqual(
        formatClientError(new Error('Invalid input field'), 'Bad request', 400),
        'Invalid input field',
        '400 validation errors remain informative'
      );
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
    console.log('✅ 5. SEC-09 production client error sanitization passed');
  }

  // 6. SEC-07: Centralized resource policy limits
  {
    const { RESOURCE_POLICY } = require('../src/config/resourcePolicy');
    assert.strictEqual(RESOURCE_POLICY.MAX_DOCX_QUESTIONS, 300);
    assert.strictEqual(RESOURCE_POLICY.MAX_INLINE_WIDGET_COMPRESSED_BYTES, 4096);
    assert.ok(RESOURCE_POLICY.NORMAL_RSS_BUDGET_MIB < RESOURCE_POLICY.PEAK_RSS_BUDGET_MIB);
    assert.ok(RESOURCE_POLICY.PEAK_RSS_BUDGET_MIB < RESOURCE_POLICY.CONTAINER_MEMORY_LIMIT_MIB);
    console.log('✅ 6. SEC-07 centralized resource policy passed');
  }

  console.log('\n🎉 ALL PHASE 11 DEFENSIVE SECURITY TESTS PASSED (6/6)!');
}

runTests().then(() => process.exit(0)).catch((err) => {
  console.error('❌ Phase 11 test failed:', err);
  process.exit(1);
});
