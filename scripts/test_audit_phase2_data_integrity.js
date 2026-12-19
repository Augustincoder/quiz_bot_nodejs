'use strict';

process.env.NODE_ENV = 'test';
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456789:TEST_TOKEN_PHASE2';

const assert = require('assert');
const pgMod = require('../src/lib/postgres');
const redis = require('../src/services/redisService');
const dbService = require('../src/services/dbService');
const userRepo = require('../src/repositories/userRepository');
const testRepo = require('../src/repositories/testRepository');
const scheduleRepo = require('../src/repositories/scheduleRepository');
const weatherRepo = require('../src/repositories/weatherRepository');
const sessionService = require('../src/services/sessionService');
const startHandler = require('../src/handlers/startHandler');
const wizardFlow = require('../src/handlers/testCreation/wizardFlow');
const { createQuizSessionFields } = require('../src/domain/quiz/QuizStateMachine');

async function runTests() {
  console.log('🧪 Running Audit Phase 2 Data Integrity Regression Suite...\n');
  let passed = 0;
  const pass = (label) => { passed++; console.log(`  ✅ [PASS] ${label}`); };

  const origPg = {
    isPostgresAvailable: pgMod.isPostgresAvailable,
    query: pgMod.query,
    withTransaction: pgMod.withTransaction,
  };
  const origRedis = {
    get: redis.get,
    set: redis.set,
    del: redis.del,
    rpush: redis.rpush,
    lpop: redis.lpop,
    isDummy: redis.isDummy,
  };

  const kv = new Map();
  const lists = new Map();
  const installMockRedis = () => {
    redis.isDummy = false;
    redis.get = async (k) => (kv.has(k) ? kv.get(k) : null);
    redis.set = async (k, v) => { kv.set(k, String(v)); return 'OK'; };
    redis.del = async (...keys) => { let c = 0; for (const k of keys) if (kv.delete(k)) c++; return c; };
    redis.rpush = async (k, v) => { if (!lists.has(k)) lists.set(k, []); lists.get(k).push(String(v)); return lists.get(k).length; };
    redis.lpop = async (k) => { const a = lists.get(k); return a && a.length ? a.shift() : null; };
  };

  try {
    installMockRedis();

    // ─── BUG-002: No Fake Redis-Only SUCCESS; PENDING + Outbox Flush ────
    {
      const uid = '880001';
      kv.set(`cache:user_stats:${uid}`, JSON.stringify({
        user_id: uid, tests_completed: 2, total_correct: 10, total_wrong: 2, history: [],
      }));
      pgMod.isPostgresAvailable = () => false;

      const pendingRes = await userRepo.updateUserStats(uid, 5, 1, 'math', '1', [], { eventId: 'evt_p2_1' });
      assert.strictEqual(pendingRes.updated, false);
      assert.strictEqual(pendingRes.persisted, false);
      assert.strictEqual(pendingRes.outcome, 'PENDING', 'Outage with outbox must return PENDING, never SUCCESS');
      assert.strictEqual(kv.has(`cache:user_stats:${uid}`), false, 'Cache must be invalidated on PG write failure');

      // When outbox is unavailable (dummy redis) -> FAILED
      redis.isDummy = true;
      kv.set(`cache:user_stats:${uid}`, JSON.stringify({
        user_id: uid, tests_completed: 2, total_correct: 10, total_wrong: 2, history: [],
      }));
      const failedRes = await userRepo.updateUserStats(uid, 5, 1, 'math', '2', [], { eventId: 'evt_p2_2' });
      assert.strictEqual(failedRes.outcome, 'FAILED', 'Outage without outbox must return FAILED');

      // Restore mock redis + mock PG and flush outbox
      redis.isDummy = false;
      const dbRow = { user_id: uid, tests_completed: 2, total_correct: 10, total_wrong: 2, history: [], shelf: {} };
      pgMod.isPostgresAvailable = () => true;
      pgMod.query = async (sql) => {
        if (String(sql).includes('SELECT * FROM user_stats')) return { rows: [{ ...dbRow }] };
        return { rows: [] };
      };
      pgMod.withTransaction = async (fn) => fn({
        query: async (sql, params) => {
          const s = String(sql);
          if (s.includes('INSERT INTO public.user_test_events')) return { rows: [{ id: 1 }] };
          if (s.includes('SELECT history FROM public.user_stats')) return { rows: [{ history: dbRow.history }] };
          if (s.includes('INSERT INTO user_stats')) {
            dbRow.tests_completed += 1;
            dbRow.total_correct += Number(params[5]) || 0;
            dbRow.total_wrong += Number(params[6]) || 0;
            dbRow.history = JSON.parse(params[4]);
            return { rows: [{ ...dbRow }] };
          }
          return { rows: [] };
        },
      });
      const flushRes = await userRepo.flushPendingStatsOutbox(10);
      assert.strictEqual(flushRes.flushed, 1, 'Queued event must flush cleanly once PG recovers');
      assert.strictEqual(dbRow.tests_completed, 3);
      assert.strictEqual(dbRow.total_correct, 15);
      pass('BUG-002: updateUserStats returns PENDING/FAILED honestly and flushes outbox on recovery');
    }

    // ─── DB-11: Redis Error Must Not Skip PostgreSQL Read ───────────────
    {
      const uid = '880002';
      redis.get = async () => { throw new Error('Redis connection reset'); };
      pgMod.isPostgresAvailable = () => true;
      pgMod.query = async (sql) => {
        if (String(sql).includes('SELECT * FROM user_stats')) {
          return { rows: [{ user_id: uid, tests_completed: 7, total_correct: 50, total_wrong: 5, history: [], shelf: {} }] };
        }
        return { rows: [] };
      };
      const res = await userRepo.getUserStatsResult(uid);
      assert.strictEqual(res.status, 'Success');
      assert.strictEqual(res.data.tests_completed, 7, 'Must still load stats from PG when Redis throws');
      installMockRedis();
      pass('DB-11: getUserStatsResult falls through to PostgreSQL on Redis error');
    }

    // ─── DB-01: getOrCreateSubject Never Returns Fake id: 1 ─────────────
    {
      pgMod.isPostgresAvailable = () => false;
      const subj = await testRepo.getOrCreateSubject('999', 'Nonexistent Outage Subject');
      assert.strictEqual(subj, null, 'DB-01: Must return null when PG unavailable, never fake { id: 1 }');
      pass('DB-01: getOrCreateSubject returns null instead of fake id: 1');
    }

    // ─── DB-04: Atomic Official Test ID Allocation ──────────────────────
    {
      let lockAcquired = false;
      pgMod.isPostgresAvailable = () => true;
      pgMod.withTransaction = async (fn) => fn({
        query: async (sql, params) => {
          const s = String(sql);
          if (s.includes('pg_advisory_xact_lock')) { lockAcquired = true; return { rows: [] }; }
          if (s.includes('COALESCE(MAX(test_id)')) return { rows: [{ next_id: 14 }] };
          if (s.includes('INSERT INTO official_tests')) return { rows: [{ test_id: params[1] }] };
          return { rows: [] };
        },
      });
      const alloc = await testRepo.saveOfficialTestAutoId('korporativ', [{ question: 'Q', options: ['A', 'B'], correct_index: 0 }]);
      assert.strictEqual(lockAcquired, true, 'Must acquire advisory transaction lock');
      assert.strictEqual(alloc.ok, true);
      assert.strictEqual(alloc.testId, 14);
      pass('DB-04: saveOfficialTestAutoId allocates ID atomically under advisory lock');
    }

    // ─── DB-06: UPDATE / DELETE Check Affected Row Count ────────────────
    {
      pgMod.isPostgresAvailable = () => true;
      pgMod.query = async () => ({ rowCount: 0, rows: [] });
      assert.strictEqual(await testRepo.deleteUserTest(99999, 'owner1'), false, '0-row DELETE must return false');
      assert.strictEqual(await testRepo.updateUserTestQuestions(99999, 'owner1', []), false, '0-row UPDATE must return false');
      pass('DB-06: deleteUserTest and updateUserTestQuestions return false when 0 rows affected');
    }

    // ─── DB-18: Same testId From Different Subjects Coexist in Shelf ────
    {
      const uid = '880003';
      let persistedShelf = {};
      pgMod.isPostgresAvailable = () => true;
      pgMod.query = async (sql, params) => {
        const s = String(sql);
        if (s.includes('SELECT * FROM user_stats')) {
          return { rows: [{ user_id: uid, tests_completed: 1, total_correct: 1, total_wrong: 0, history: [], shelf: persistedShelf }] };
        }
        if (s.includes('INSERT INTO user_stats')) {
          persistedShelf = JSON.parse(params[1]);
          return { rows: [] };
        }
        return { rows: [] };
      };
      const r1 = await testRepo.saveTestToShelf(uid, 'Final', { testId: 1, subject: 'Moliyaviy hisob', subjectId: 10, isUgc: true, questions: [] });
      const r2 = await testRepo.saveTestToShelf(uid, 'Final', { testId: 1, subject: 'Iqtisodiyot', subjectId: 20, isUgc: true, questions: [] });
      assert.strictEqual(r1, 'saved');
      assert.strictEqual(r2, 'saved');
      assert.strictEqual(persistedShelf.Final.length, 2, 'Two subjects with testId=1 must NOT overwrite each other');
      pass('DB-18: Unique composite shelfItemKey prevents cross-subject overwrite');
    }

    // ─── BUG-003: /start Must Not Delete Active Test If Shelf Save Fails ─
    {
      const chatId = 880004;
      await sessionService.setActiveTest(chatId, {
        ...createQuizSessionFields({ attemptId: 'keepAlive1' }),
        chatType: 'private',
        initiatorId: chatId,
        subjectKey: 'tarix',
        testId: 1,
        sessionQuestions: [
          { question: 'Q1', options: ['A', 'B'], correct_index: 0 },
          { question: 'Q2', options: ['A', 'B'], correct_index: 0 },
        ],
        qIdx: 1,
        correct: 1,
        wrong: 0,
        status: 'running',
      });
      const origSaveShelf = dbService.saveTestToShelf;
      const origReg = dbService.registerUser;
      const origClass = dbService.getUserClass;
      dbService.saveTestToShelf = async () => 'error';
      dbService.registerUser = async () => {};
      dbService.getUserClass = async () => null;
      let repliedText = '';
      try {
        await startHandler.cmdStart({
          chat: { id: chatId, type: 'private' },
          from: { id: chatId, first_name: 'Student' },
          message: { text: '/start' },
          telegram: { stopPoll: async () => {} },
          reply: async (txt) => { repliedText = txt; },
        });
        const preserved = await sessionService.getActiveTest(chatId);
        assert.ok(preserved && preserved.attemptId === 'keepAlive1', 'Active test must be preserved when shelf save fails');
        assert.strictEqual(preserved.status, 'paused', 'Preserved test should be paused');
        assert.ok(repliedText.includes('saqlash amalga oshmadi'), 'User must get honest error notice');
      } finally {
        dbService.saveTestToShelf = origSaveShelf;
        dbService.registerUser = origReg;
        dbService.getUserClass = origClass;
        await sessionService.deleteActiveTest(chatId);
      }
      pass('BUG-003: Failed shelf save on /start preserves active quiz progress');
    }

    // ─── BUG-009: cbFinishCreation Must Not Claim Success Before Commit ─
    {
      const origUpdate = dbService.updateUserTestQuestions;
      dbService.updateUserTestQuestions = async () => false;
      let cbAnswer = '';
      let replyText = '';
      try {
        await wizardFlow.cbFinishCreation({
          from: { id: 880005 },
          chat: { id: 880005 },
          session: {
            state: 'CREATE_QUESTIONS',
            data: { editing_test_id: 777, subject: 'Tarix', block_name: '1-Blok', questions: [{ question: 'Q', options: ['A', 'B'], correct_index: 0 }] },
          },
          answerCbQuery: async (txt) => { cbAnswer = txt; },
          reply: async (txt) => { replyText = txt; },
          editMessageText: async () => {},
        });
        assert.ok(!cbAnswer.includes('muvaffaqiyatli'), `Initial answerCbQuery must NOT claim success: "${cbAnswer}"`);
        assert.ok(replyText.includes('xatolik'), 'Failed edit must report failure and keep draft');
      } finally {
        dbService.updateUserTestQuestions = origUpdate;
      }
      pass('BUG-009: cbFinishCreation answers pending first and keeps draft when DB write fails');
    }

    // ─── DB-07 & DB-08: Transactional DB-First updateUserClass ──────────
    {
      const uid = '880006';
      pgMod.isPostgresAvailable = () => false;
      const offlineOk = await userRepo.updateUserClass(uid, 'BHA-56/24i');
      assert.strictEqual(offlineOk, false, 'updateUserClass must return false when PG unavailable');

      let txCalled = false;
      pgMod.isPostgresAvailable = () => true;
      pgMod.withTransaction = async (fn) => {
        txCalled = true;
        return fn({ query: async () => ({ rowCount: 1, rows: [{ telegram_id: uid }] }) });
      };
      const onlineOk = await userRepo.updateUserClass(uid, 'BHA-56/24i');
      assert.strictEqual(txCalled, true, 'Must update users & schedule settings in a single transaction');
      assert.strictEqual(onlineOk, true);
      pass('DB-07 & DB-08: updateUserClass is transactional and DB-first');
    }

    // ─── DB-09: upsertTimetableCache Atomic ON CONFLICT ─────────────────
    {
      let sawOnConflict = false;
      pgMod.isPostgresAvailable = () => true;
      pgMod.query = async (sql) => {
        if (String(sql).includes('ON CONFLICT (group_normalized, theme)')) sawOnConflict = true;
        return { rowCount: 1, rows: [] };
      };
      const ok = await scheduleRepo.upsertTimetableCache({
        groupName: 'BHA-56/24i',
        groupNormalized: 'BHA5624I',
        theme: 'dark',
        fileId: 'file_abc_123',
        channelMessageId: 55,
        scheduleHash: 'hash_123',
      });
      assert.strictEqual(ok, true);
      assert.strictEqual(sawOnConflict, true, 'Must use atomic INSERT ... ON CONFLICT upsert');
      pass('DB-09: upsertTimetableCache uses atomic ON CONFLICT upsert');
    }

    // ─── DB-10: Weather Settings DB-First Write ─────────────────────────
    {
      weatherRepo.setMemoryOnlyMode(false);
      weatherRepo.resetForTests();
      pgMod.isPostgresAvailable = () => false;
      const failRes = await weatherRepo.upsertUserWeatherSettings(880007, { pre_class_offset_min: 60 });
      assert.strictEqual(failRes, false, 'Must return false when PG unavailable instead of poisoning cache');
      pass('DB-10: weatherRepository writes DB-first without poisoning cache on failure');
    }

    // ─── DB-05 & DB-18: Normalized shelf_items dual-write & composite key ───
    {
      const testRepo = require('../src/repositories/testRepository');
      const k1 = testRepo.buildShelfItemKey({ isUgc: false, subjectId: 10, testId: '1' });
      const k2 = testRepo.buildShelfItemKey({ isUgc: false, subjectId: 20, testId: '1' });
      const k3 = testRepo.buildShelfItemKey({ isUgc: true, subjectId: 10, testId: '1' });
      assert.notStrictEqual(k1, k2, 'Same testId in different subjects must have distinct keys');
      assert.notStrictEqual(k1, k3, 'Official and UGC tests must have distinct keys');

      const repoSrc = require('fs').readFileSync(require.resolve('../src/repositories/testRepository'), 'utf8');
      assert.ok(repoSrc.includes('INSERT INTO public.shelf_items'), 'saveTestToShelf must dual-write to public.shelf_items');
      assert.ok(repoSrc.includes('DELETE FROM public.shelf_items WHERE user_id = $1'), 'updateUserShelf must sync deletions to public.shelf_items');
      assert.ok(repoSrc.includes('SELECT folder_name, payload FROM public.shelf_items'), 'getUserShelf must read normalized shelf_items when available');

      // Exercise getUserShelf reading reconstructed normalized rows
      pgMod.isPostgresAvailable = () => true;
      pgMod.query = async (sql) => {
        if (String(sql).includes('FROM public.shelf_items')) {
          return {
            rows: [
              { folder_name: 'Midterm', payload: { testId: 't1', testName: 'Math 1' } },
              { folder_name: 'Midterm', payload: { testId: 't2', testName: 'Math 2' } },
            ],
          };
        }
        return { rows: [] };
      };
      const normalizedShelf = await testRepo.getUserShelf('770011');
      assert.strictEqual(normalizedShelf.Midterm.length, 2, 'getUserShelf must reconstruct folder items from shelf_items');
      assert.strictEqual(normalizedShelf.Midterm[0].testId, 't1');

      // Exercise updateUserShelf to guarantee no ReferenceError on PG online path
      const updatedOk = await testRepo.updateUserShelf('770011', normalizedShelf);
      assert.strictEqual(updatedOk, true, 'updateUserShelf must succeed cleanly with PG online');
      pass('DB-05 & DB-18: shelf_items full read/sync dual-write & composite shelfItemKey verified');
    }

    console.log(`\n🎉 ALL PHASE 2 DATA INTEGRITY TESTS PASSED (${passed} suites)!`);
  } finally {
    pgMod.isPostgresAvailable = origPg.isPostgresAvailable;
    pgMod.query = origPg.query;
    pgMod.withTransaction = origPg.withTransaction;
    redis.get = origRedis.get;
    redis.set = origRedis.set;
    redis.del = origRedis.del;
    redis.rpush = origRedis.rpush;
    redis.lpop = origRedis.lpop;
    redis.isDummy = origRedis.isDummy;
  }
}

runTests().catch((err) => {
  console.error('\n❌ Phase 2 Test Suite Failed:', err);
  process.exit(1);
});
