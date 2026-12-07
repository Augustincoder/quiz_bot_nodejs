'use strict';

require('dotenv').config();
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { URLSearchParams } = require('url');
const express = require('express');

const postgres = require('../src/lib/postgres');
const userRepository = require('../src/repositories/userRepository');
const testRepository = require('../src/repositories/testRepository');
const scheduleRepository = require('../src/repositories/scheduleRepository');
const adminRouter = require('../src/api/admin');

function buildTelegramInitData(userId, botToken) {
  const user = JSON.stringify({ id: Number(userId), first_name: 'Admin', username: 'avazov_admin' });
  const authDate = Math.floor(Date.now() / 1000).toString();
  const params = new URLSearchParams({ auth_date: authDate, user });
  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

function requestJson(port, method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers: reqHeaders }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(raw || '{}') });
        } catch {
          resolve({ status: res.statusCode, body: raw });
        }
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runTests() {
  console.log('🐘 Starting Real Local PostgreSQL Integration Tests...\n');

  assert(postgres.isPostgresAvailable(), 'PostgreSQL must be configured and available via .env');
  assert.strictEqual(postgres.pool.options.max, 8, 'DB_POOL_MAX must be 8 from .env');

  // 1. Live PG query + non-transient constraint check (23505 must NOT trip breaker)
  const verRes = await postgres.query('SELECT current_database() AS db, version() AS ver');
  assert.strictEqual(verRes.rows[0].db, 'quiz_bot_test');
  console.log(`  ✅ Connected to live PostgreSQL DB "${verRes.rows[0].db}" (pool max=${postgres.pool.options.max})`);

  let saw23505 = false;
  for (let i = 0; i < 5; i++) {
    try {
      await postgres.query(
        'INSERT INTO public.subjects (name, creator_id) VALUES ($1, $2)',
        ['Makroiqtisodiyot Testlari', '100000001']
      );
    } catch (err) {
      if (err.code === '23505') saw23505 = true;
    }
  }
  assert(saw23505, 'Expected real PostgreSQL 23505 unique_violation error');
  assert.strictEqual(
    postgres.postgresBreaker.getState().state,
    'CLOSED',
    'Real PostgreSQL 23505 unique_violation must NEVER trip postgresBreaker'
  );
  console.log('  ✅ 5x real PostgreSQL 23505 unique_violation left postgresBreaker CLOSED');

  // 2. User Repository against real PostgreSQL
  const adminUser = await userRepository.getUserByTelegramId('100000001');
  assert(adminUser && adminUser.class_name === 'BHA-56/24i', 'Expected seeded admin user 100000001');

  const recipients = await userRepository.getBroadcastRecipients();
  assert(recipients.includes('100000001'), 'Broadcast recipients should include active admin');
  assert(!recipients.includes('100000006'), 'Broadcast recipients must exclude banned user 100000006');

  const aggStats = await userRepository.getAggregatedAdminStats();
  assert(aggStats.totalUsers >= 6, `Expected totalUsers >= 6, got ${aggStats.totalUsers}`);
  assert(aggStats.totalTests >= 28, `Expected totalTests >= 28, got ${aggStats.totalTests}`);
  assert(aggStats.bySubject && aggStats.bySubject.korporativ, 'Expected SQL jsonb bySubject aggregation');

  const top = await userRepository.getTopUsers(5);
  assert(top.length >= 2 && String(top[0].user_id) === '100000001', 'Expected ranked top users from PostgreSQL');

  // 2b. Atomic concurrent SQL stats increment + eventId idempotency deduplication
  const atomicUid = '100000099';
  const dupEvtId = 'evt_pg_integ_dedup_1';
  await postgres.query('DELETE FROM public.user_stats WHERE user_id = $1', [atomicUid]);
  await postgres.query('DELETE FROM public.user_test_events WHERE user_id = $1', [atomicUid]);
  await Promise.all([
    userRepository.updateUserStats(atomicUid, 8, 2, 'korporativ', 1, [], { eventId: dupEvtId }),
    userRepository.updateUserStats(atomicUid, 8, 2, 'korporativ', 1, [], { eventId: dupEvtId }),
    userRepository.updateUserStats(atomicUid, 7, 3, 'moliyaviy', 2, [], { eventId: 'evt_pg_integ_2' }),
  ]);
  const atomicRow = (await postgres.query('SELECT tests_completed, total_correct, total_wrong FROM public.user_stats WHERE user_id = $1', [atomicUid])).rows[0];
  assert.strictEqual(Number(atomicRow.tests_completed), 2, 'Duplicate eventId must count once (1 + 1 = 2)');
  assert.strictEqual(Number(atomicRow.total_correct), 15, 'Concurrent atomic increments must sum cleanly (8 + 7 = 15)');
  assert.strictEqual(Number(atomicRow.total_wrong), 5, 'Concurrent atomic wrong increments must sum cleanly (2 + 3 = 5)');
  await postgres.query('DELETE FROM public.user_stats WHERE user_id = $1', [atomicUid]);
  await postgres.query('DELETE FROM public.user_test_events WHERE user_id = $1', [atomicUid]);
  console.log(`  ✅ userRepository verified (users=${aggStats.totalUsers}, active=${aggStats.activeUsers}, avg=${aggStats.avgScore}%, atomic SQL + eventId dedup)`);

  // 3. Test Repository + Transaction against real PostgreSQL
  const officialDb = await testRepository.loadAllOfficialTests();
  assert(officialDb.korporativ && officialDb.korporativ[1], 'Expected seeded official test korporativ #1');
  assert(officialDb.moliyaviy && officialDb.moliyaviy[1], 'Expected seeded official test moliyaviy #1');

  const subjects = await testRepository.getUserSubjects('100000001');
  assert(subjects.length >= 2 && subjects.some(s => s.block_count >= 1), 'Expected seeded UGC subjects & block counts');

  const shelf = await testRepository.getUserShelf('100000001');
  assert(shelf['Imtihonga Tayyor'] && shelf['Imtihonga Tayyor'].length >= 1, 'Expected seeded shelf JSONB');

  const createdIds = await testRepository.saveUserTestsBatch(
    '100000001',
    'Makroiqtisodiyot Testlari',
    [{ blockName: '__Integration_Temp_Block__', questions: [{ question: '2+2?', options: ['3', '4'], correct_index: 1 }] }]
  );
  assert.strictEqual(createdIds.length, 1, 'Expected transactional batch insert ID');
  await testRepository.deleteUserTest(createdIds[0], '100000001');
  console.log('  ✅ testRepository transactional CRUD & official/UGC queries verified');

  // 4. Schedule Repository (v2 settings, course_notes triggers, timetable_cache)
  const settings = await scheduleRepository.getUserScheduleSettings(100000001);
  assert(settings && settings.notify_mode === 'shift_aware' && settings.offset_minutes === 60);

  const subscribers = await scheduleRepository.getAllActiveScheduleSubscribers();
  assert(subscribers.some(s => s.telegram_id === 100000001), 'Active subscriber 100000001 must be present');
  assert(!subscribers.some(s => s.telegram_id === 100000005), 'Disabled user 100000005 must be excluded');
  assert(!subscribers.some(s => s.telegram_id === 100000006), 'Banned user 100000006 must be excluded');

  const cdnEntry = await scheduleRepository.getTimetableCache('BHA-56/24i', 'dark');
  assert(cdnEntry && cdnEntry.file_id === 'AgACAgIAAxkBAAIBQ2TestFileIdDark56i', 'Expected seeded timetable_cache row');

  const note = await scheduleRepository.createCourseNote({
    creator_id: 100000001,
    group_name: 'BHA-56/24i',
    subject_name: 'Temp Integration Note',
    target_date: '2026-12-08',
    target_period: 4,
    note_text: 'Real DB trigger test',
  });
  assert(note && note.id, 'Expected inserted course_note row');
  await postgres.query('DELETE FROM public.course_notes WHERE id = $1', [note.id]);
  console.log('  ✅ scheduleRepository settings, subscribers JOIN, CDN cache & notes verified');

  // 5. Game tables check
  for (const tbl of ['brain_ring_questions', 'zakovat_questions', 'kahoot_questions', 'erudit_questions']) {
    const r = await postgres.query(`SELECT COUNT(*)::int AS c FROM public.${tbl}`);
    assert(r.rows[0].c >= 2, `Expected seeded rows in ${tbl}`);
  }
  console.log('  ✅ All 4 intellectual game tables populated and queryable');

  // 6. Admin API Express integration against live PostgreSQL
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;

  try {
    const initData = buildTelegramInitData(100000001, process.env.BOT_TOKEN);
    const headers = { 'x-telegram-init-data': initData };

    const testsRes = await requestJson(port, 'GET', '/api/admin/official-tests', headers);
    assert.strictEqual(testsRes.status, 200);
    assert(testsRes.body.success && testsRes.body.tests.korporativ);

    const usersRes = await requestJson(port, 'GET', '/api/admin/users?page=0&limit=10', headers);
    assert.strictEqual(usersRes.status, 200);
    assert(usersRes.body.success && Array.isArray(usersRes.body.users) && usersRes.body.users.length >= 6);

    const diagRes = await requestJson(port, 'GET', '/api/admin/diagnostics', headers);
    assert.strictEqual(diagRes.status, 200);
    assert.strictEqual(diagRes.body.postgres.available, true);
    assert.strictEqual(diagRes.body.postgres.breaker.state, 'CLOSED');
    assert(diagRes.body.postgres.pool.totalCount >= 1);

    const uploadRes = await requestJson(port, 'POST', '/api/admin/upload-questions', headers, {
      mode: 'zakovat',
      data: [{ question: '__Temp Integration Zakovat__', answer: 'Test', comment: 'CI' }],
    });
    assert.strictEqual(uploadRes.status, 200);
    assert.strictEqual(uploadRes.body.success, true);
    await postgres.query("DELETE FROM public.zakovat_questions WHERE question = '__Temp Integration Zakovat__'");

    console.log('  ✅ Admin REST API (/official-tests, /users, /diagnostics, /upload-questions) verified against live DB');
  } finally {
    server.close();
  }

  await postgres.pool.end();
  console.log('\n🎉 ALL REAL LOCAL POSTGRESQL INTEGRATION TESTS PASSED!');
  process.exit(0);
}

runTests().catch(async (err) => {
  console.error('❌ Integration test failed:', err);
  try { await postgres.pool.end(); } catch {}
  process.exit(1);
});
