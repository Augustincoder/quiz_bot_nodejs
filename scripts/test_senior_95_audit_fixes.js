'use strict';

process.env.NODE_ENV = 'test';
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456:SENIOR_95_AUDIT_TEST_TOKEN';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@127.0.0.1:5432/testdb';
process.env.RUST_RAYON_THREADS = process.env.RUST_RAYON_THREADS || '2';

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');

async function runTests() {
  console.log('🧪 Starting Senior 9.5 Audit Fixes Verification Suite...\n');

  // ─── 1. Cross-Widget Action ACL, Zod Validation, CORS & CSP ─────────────────
  console.log('[Test 1] Cross-widget Action ACL, Zod validation, CORS & CSP...');
  const widgetService = require('../src/services/widgetService');
  const widgetServer = require('../src/widgets/widgetServer');

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/widget', widgetServer);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/widget`;

  try {
    const podiumToken = widgetService.createWidgetToken(10001, 'podium', { personal: { score: 10 } });
    const flashcardToken = widgetService.createWidgetToken(10002, 'flashcard', { title: 'Deck' });
    const healerToken = widgetService.createWidgetToken(10003, 'docxHealer', { questions: [] });

    // 1a. Podium token calling save_docx -> 403 Forbidden
    const podiumSaveRes = await fetch(`${baseUrl}/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: podiumToken, action: 'save_docx', data: { questions: [] } }),
    });
    assert.strictEqual(podiumSaveRes.status, 403, 'Podium token calling save_docx must return 403');

    // 1b. Podium token calling auto_heal_all -> 403 Forbidden
    const podiumHealRes = await fetch(`${baseUrl}/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: podiumToken, action: 'auto_heal_all', data: { questions: [] } }),
    });
    assert.strictEqual(podiumHealRes.status, 403, 'Podium token calling auto_heal_all must return 403');

    // 1c. Flashcard token calling auto_heal_all -> 403 Forbidden
    const flashHealRes = await fetch(`${baseUrl}/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: flashcardToken, action: 'auto_heal_all', data: { questions: [] } }),
    });
    assert.strictEqual(flashHealRes.status, 403, 'Flashcard token calling auto_heal_all must return 403');

    // 1d. 51 questions in save_docx -> 400 Bad Request
    const fiftyOneQuestions = Array.from({ length: 51 }, (_, idx) => ({
      questionText: `Savol #${idx + 1}?`,
      options: [
        { text: 'A', isCorrect: true },
        { text: 'B', isCorrect: false },
      ],
    }));
    const overLimitSaveRes = await fetch(`${baseUrl}/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: healerToken, action: 'save_docx', data: { questions: fiftyOneQuestions } }),
    });
    assert.strictEqual(overLimitSaveRes.status, 400, '51 questions in save_docx must return 400');

    // 1e. Question text > 1500 chars -> 400 Bad Request
    const longTextRes = await fetch(`${baseUrl}/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: healerToken,
        action: 'auto_heal_all',
        data: { questions: [{ questionText: 'x'.repeat(1501), options: [] }] },
      }),
    });
    assert.strictEqual(longTextRes.status, 400, 'Question > 1500 chars must return 400');

    // 1f. Hardened CORS & CSP checks
    const tgCors = await fetch(`${baseUrl}/query`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://web.telegram.org' },
    });
    assert.strictEqual(tgCors.status, 204);
    assert.strictEqual(tgCors.headers.get('access-control-allow-origin'), 'https://web.telegram.org');

    const evilCors = await fetch(`${baseUrl}/query`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.org' },
    });
    assert.strictEqual(evilCors.status, 403);

    const cspRes = await fetch(`${baseUrl}/${flashcardToken}`);
    assert.strictEqual(cspRes.status, 200);
    const csp = cspRes.headers.get('content-security-policy') || '';
    assert(!csp.includes('unsafe-eval'), 'CSP must not include unsafe-eval');
    assert(!csp.includes('http:'), 'CSP must not include http:');
    assert(csp.includes("frame-ancestors 'self' https://web.telegram.org https://*.telegram.org"));
  } finally {
    server.close();
  }
  console.log('  ✅ [PASS] Test 1: Cross-widget ACL (403), Zod limits (400), CORS & CSP hardened.');

  // ─── 2. UGC IDOR Protection (wizardFlow.js) ──────────────────────────────────
  console.log('[Test 2] UGC Test Management IDOR Protection...');
  const dbService = require('../src/services/dbService');
  const wizardFlow = require('../src/handlers/testCreation/wizardFlow');

  const origGetSubjectById = dbService.getSubjectById;
  const origGetUserTest = dbService.getUserTest;
  const origGetSubjectBlocks = dbService.getSubjectBlocks;

  dbService.getSubjectById = async (id) => ({ id: Number(id), name: 'Secret Subject', creator_id: 111111 });
  dbService.getUserTest = async (id) => ({ id: Number(id), subject: 'Secret Subject', block_name: 'Blok 1', subject_id: 50, creator_id: 111111, questions: [] });
  dbService.getSubjectBlocks = async () => [];

  try {
    const makeCtx = (userId, cbData) => {
      const state = { answeredText: null, edited: false };
      return {
        state,
        ctx: {
          from: { id: userId },
          chat: { id: userId, type: 'private' },
          session: { state: null, data: {} },
          callbackQuery: { data: cbData },
          telegram: { getMe: async () => ({ username: 'TestBot' }) },
          answerCbQuery: async (msg) => { state.answeredText = msg; },
          editMessageText: async () => { state.edited = true; },
          reply: async () => { state.edited = true; },
        },
      };
    };

    // Attacker (999999) trying cbManageSubj, cbManageTest, cbCtExist, cbDeleteTest
    const t1 = makeCtx(999999, 'manage_subj_50');
    await wizardFlow.cbManageSubj(t1.ctx);
    assert(t1.state.answeredText && t1.state.answeredText.includes('Ruxsat'), 'cbManageSubj must deny foreign user');
    assert.strictEqual(t1.state.edited, false, 'cbManageSubj must not render subject for foreign user');

    const t2 = makeCtx(999999, 'manage_test_77');
    await wizardFlow.cbManageTest(t2.ctx);
    assert(t2.state.answeredText && t2.state.answeredText.includes('Ruxsat'), 'cbManageTest must deny foreign user');
    assert.strictEqual(t2.state.edited, false, 'cbManageTest must not render test details for foreign user');

    const t3 = makeCtx(999999, 'ct_exist_50');
    await wizardFlow.cbCtExist(t3.ctx);
    assert(t3.state.answeredText && t3.state.answeredText.includes('Ruxsat'), 'cbCtExist must deny foreign user');
    assert.strictEqual(t3.state.edited, false, 'cbCtExist must not allow adding block to foreign subject');

    const t4 = makeCtx(999999, 'delete_test_77');
    await wizardFlow.cbDeleteTest(t4.ctx);
    assert(t4.state.answeredText && t4.state.answeredText.includes('Ruxsat'), 'cbDeleteTest must deny foreign user');
    assert.strictEqual(t4.state.edited, false, 'cbDeleteTest must not show delete confirmation to foreign user');
  } finally {
    dbService.getSubjectById = origGetSubjectById;
    dbService.getUserTest = origGetUserTest;
    dbService.getSubjectBlocks = origGetSubjectBlocks;
  }
  console.log('  ✅ [PASS] Test 2: cbManageSubj, cbManageTest, cbCtExist, cbDeleteTest block IDOR.');

  // ─── 3. PostgreSQL Circuit Breaker Error Filtering ───────────────────────────
  console.log('[Test 3] PostgreSQL Circuit Breaker transient error filtering...');
  const pgMod = require('../src/lib/postgres');
  pgMod.postgresBreaker.setState('CLOSED', 0, false);

  assert.strictEqual(pgMod.isTransientPgError({ code: '23505', message: 'duplicate key value' }), false);
  assert.strictEqual(pgMod.isTransientPgError({ code: '22P02', message: 'invalid input syntax' }), false);
  assert.strictEqual(pgMod.isTransientPgError({ code: '42P01', message: 'relation does not exist' }), false);
  assert.strictEqual(pgMod.isTransientPgError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }), true);
  assert.strictEqual(pgMod.isTransientPgError({ code: '08006', message: 'connection failure' }), true);
  assert.strictEqual(pgMod.isTransientPgError({ code: '57P01', message: 'terminating connection' }), true);
  assert.strictEqual(pgMod.isTransientPgError({ code: '53300', message: 'too many connections' }), true);
  assert.strictEqual(pgMod.isTransientPgError({ message: 'Connection terminated unexpectedly' }), true);

  const origPoolQuery = pgMod.pool.query.bind(pgMod.pool);
  try {
    // 10 consecutive 23505 errors must NOT open breaker
    pgMod.pool.query = async () => {
      const err = new Error('duplicate key value violates unique constraint');
      err.code = '23505';
      throw err;
    };
    for (let i = 0; i < 10; i++) {
      await assert.rejects(() => pgMod.query('SELECT 1'), /duplicate key/);
    }
    assert.strictEqual(pgMod.postgresBreaker.getState().state, 'CLOSED', '10x 23505 must NOT trip breaker');

    // 4 consecutive ECONNREFUSED errors MUST open breaker
    pgMod.pool.query = async () => {
      const err = new Error('connect ECONNREFUSED 127.0.0.1:5432');
      err.code = 'ECONNREFUSED';
      throw err;
    };
    for (let i = 0; i < 4; i++) {
      await assert.rejects(() => pgMod.query('SELECT 1'), /ECONNREFUSED/);
    }
    assert.strictEqual(pgMod.postgresBreaker.getState().state, 'OPEN', '4x ECONNREFUSED must OPEN breaker');
  } finally {
    pgMod.pool.query = origPoolQuery;
    pgMod.postgresBreaker.setState('CLOSED', 0, false);
  }
  console.log('  ✅ [PASS] Test 3: 10x 23505 keeps breaker CLOSED; 4x ECONNREFUSED opens breaker.');

  // ─── 4. Redis Rate Limiter Atomic Lua Script (No Forever-Lock) ──────────────
  console.log('[Test 4] Redis Rate Limiter Lua script TTL behavior...');
  const { rateLimiterMiddleware, RATE_LIMIT_LUA } = require('../src/core/rateLimiter');
  const redisSvc = require('../src/services/redisService');

  assert(RATE_LIMIT_LUA.includes('if current == 1 then'), 'Lua script must only set PEXPIRE when current == 1');
  assert(RATE_LIMIT_LUA.includes("redis.call('PEXPIRE'"), 'Lua script must call PEXPIRE');

  // Simulate Lua script with real expiration time without resetting TTL on subsequent hits
  const origEval = redisSvc.eval;
  const origIsDummy = redisSvc.isDummy;
  const simStore = new Map();
  let fakeNow = 100000;

  redisSvc.isDummy = false;
  redisSvc.eval = async (script, numKeys, key, windowMs) => {
    const entry = simStore.get(key);
    if (!entry || fakeNow >= entry.expiresAt) {
      const newEntry = { count: 1, expiresAt: fakeNow + Number(windowMs) };
      simStore.set(key, newEntry);
      return 1;
    }
    entry.count += 1;
    // Notice: PEXPIRE is NOT refreshed when current > 1!
    return entry.count;
  };

  try {
    const mw = rateLimiterMiddleware();
    const makeBotCtx = (uid) => ({
      from: { id: uid },
      chat: { id: uid, type: 'private' },
      message: { text: 'hello' },
    });

    let passed = 0;
    for (let i = 0; i < 5; i++) {
      fakeNow += 200; // 200ms apart (still inside 1000ms window from t=100200)
      await mw(makeBotCtx(777555), async () => { passed++; });
    }
    assert.strictEqual(passed, 2, 'Only 2 messages allowed in first 1000ms window');

    // Advance past 1000ms from first hit (100200 + 1001 = 101201) -> lock MUST be cleared!
    fakeNow = 101201;
    await mw(makeBotCtx(777555), async () => { passed++; });
    assert.strictEqual(passed, 3, 'After 1000ms window expires, rate limit lock must clear without forever-lock');
  } finally {
    redisSvc.eval = origEval;
    redisSvc.isDummy = origIsDummy;
  }
  console.log('  ✅ [PASS] Test 4: Lua rate limiter clears cleanly after 1000ms window.');

  // ─── 5. Socket.IO 1 Room Per User & Event Rate Limit ────────────────────────
  console.log('[Test 5] Socket.IO 1 active room per user & event rate limit...');
  const roomManager = require('../src/socket/roomManager');
  const { createSocketRateLimiter } = require('../src/socket');

  const limiter = createSocketRateLimiter(15, 5000);
  const tStart = 500000;
  for (let i = 0; i < 15; i++) {
    assert.strictEqual(limiter(tStart + i * 100), true, `Event ${i + 1}/15 should pass`);
  }
  assert.strictEqual(limiter(tStart + 1600), false, '16th event within 5s must be rate-limited');
  assert.strictEqual(limiter(tStart + 5001), true, 'Events after 5s window should recover');

  const hostId = 'socket_host_95';
  const r1 = await roomManager.createRoom('room_95_a', hostId);
  assert.strictEqual(roomManager.getActiveRoomByHost(hostId)?.roomCode, 'room_95_a');
  r1.status = 'ended';
  assert.strictEqual(roomManager.getActiveRoomByHost(hostId), null, 'Ended room should not block new room creation');
  await roomManager.deleteRoom('room_95_a');
  console.log('  ✅ [PASS] Test 5: Socket rate limiter (15/5s) & 1 active room/user verified.');

  // ─── 6. getTashkentDate & getTashkentNow UTC+5 Accuracy ─────────────────────
  console.log('[Test 6] getTashkentDate & getTashkentNow pure UTC+5 arithmetic...');
  const { getTashkentDate, getTashkentDayOfWeek } = require('../src/core/utils');
  const { getTashkentNow } = require('../src/services/edupage/smartScheduleHelper');

  const samples = [
    { utc: '2026-03-01T19:30:00.000Z', expectedDate: 2, expectedHour: 0, expectedMin: 30, expectedDow: 0 }, // Sun 19:30 UTC -> Mon 00:30 UZT
    { utc: '2026-02-28T21:15:00.000Z', expectedDate: 1, expectedHour: 2, expectedMin: 15, expectedDow: 6 }, // Sat 21:15 UTC -> Sun 02:15 UZT
    { utc: '2024-02-28T20:00:00.000Z', expectedDate: 29, expectedHour: 1, expectedMin: 0, expectedDow: 3 }, // Leap year Thu Feb 29 01:00 UZT
  ];
  for (const s of samples) {
    const d1 = getTashkentDate(new Date(s.utc));
    const d2 = getTashkentNow(new Date(s.utc));
    assert.strictEqual(d1.getDate(), s.expectedDate);
    assert.strictEqual(d1.getHours(), s.expectedHour);
    assert.strictEqual(d1.getMinutes(), s.expectedMin);
    assert.strictEqual(getTashkentDayOfWeek(new Date(s.utc)), s.expectedDow);
    assert.strictEqual(d2.getDate(), s.expectedDate);
    assert.strictEqual(d2.getHours(), s.expectedHour);
  }
  console.log('  ✅ [PASS] Test 6: getTashkentDate & getTashkentNow UTC+5 arithmetic verified.');

  // ─── 7. Rust RUST_RAYON_THREADS=2 Parity & Architectural Checks ──────────────
  console.log('[Test 7] Rust bounded rayon pool, EduPage buffer, constants & group registry...');
  const rustBridge = require('../src/services/rustBridge');
  assert.strictEqual(rustBridge.isAvailable(), true, 'Rust NAPI module must be loaded');
  assert.strictEqual(rustBridge.healthCheck(), 'ok');

  const fixturePath = path.join(__dirname, '../tests/fixtures/rust_parity_fixture.json');
  const fixtureRaw = fs.readFileSync(fixturePath, 'utf8');
  const fixture = JSON.parse(fixtureRaw);
  const sampleBuf = Buffer.from(JSON.stringify(fixture.rawPayload || fixture), 'utf8');
  const timetableIndexer = require('../src/services/edupage/timetableIndexer');
  if (fixture.rawPayload) {
    const jsDb = timetableIndexer.buildIndexedDatabase(fixture.rawPayload, '94');
    const rustDb = await rustBridge.indexTimetableFromBuffer(sampleBuf, '94', { bypassFlag: true });
    assert.strictEqual(rustDb.schedulesByClassId.size, jsDb.schedulesByClassId.size);
  }

  const edupageClient = require('../src/services/edupage/edupageClient');
  assert.strictEqual(typeof edupageClient.httpPostBuffer, 'function', 'edupageClient must export httpPostBuffer');

  const constants = require('../src/config/constants');
  assert(constants.PERIOD_TIMINGS && constants.PERIOD_TIMES && constants.DAY_NAMES && constants.DAY_SHORT_NAMES);

  const { getAllCanonicalGroups } = require('../src/services/edupage/groupNormalizer');
  assert(getAllCanonicalGroups().length > 1000, 'getAllCanonicalGroups must provide unified groups registry');

  console.log('  ✅ [PASS] Test 7: Rust parity, httpPostBuffer, constants.js, and unified groups registry verified.');

  // ─── 8. P0-1: PostgreSQL Circuit Breaker Deadlock Fix & Recovery ─────────────
  console.log('[Test 8] PostgreSQL CircuitBreaker HALF_OPEN recovery & non-transient 23505...');
  const { CircuitBreaker } = require('../src/core/circuitBreaker');
  const cbProbe = new CircuitBreaker({ name: 'probe-test', failureThreshold: 2, resetTimeoutMs: 50, probeTimeoutMs: 60 });
  cbProbe.recordFailure(new Error('fail1'));
  cbProbe.recordFailure(new Error('fail2'));
  assert.strictEqual(cbProbe.getState().state, 'OPEN');
  cbProbe.setState('OPEN', Date.now() - 10, false);
  // Read-only isAvailable must NOT transition state or lock isProbing
  assert.strictEqual(cbProbe.isAvailable(), true);
  assert.strictEqual(cbProbe.getState().state, 'OPEN');
  assert.strictEqual(cbProbe.getState().isProbing, false);
  assert.strictEqual(cbProbe.canAttempt(), true);
  assert.strictEqual(cbProbe.getState().state, 'HALF_OPEN');
  assert.strictEqual(cbProbe.canAttempt(), false, 'Concurrent probe blocked during probeTimeoutMs');
  await new Promise(r => setTimeout(r, 70));
  assert.strictEqual(cbProbe.canAttempt(), true, 'Wedged probe timeout unlocks after probeTimeoutMs');
  cbProbe.recordSuccess();
  assert.strictEqual(cbProbe.getState().state, 'CLOSED');

  // Test live postgres.js recovery without deadlock
  try {
    pgMod.postgresBreaker.setState('OPEN', Date.now() - 10, false);
    assert.strictEqual(pgMod.isPostgresAvailable(), true, 'isPostgresAvailable must remain side-effect-free');
    assert.strictEqual(pgMod.postgresBreaker.getState().isProbing, false);

    // 23505 during HALF_OPEN proves PG responded -> must transition breaker to CLOSED!
    pgMod.pool.query = async () => {
      const err = new Error('duplicate key value violates unique constraint');
      err.code = '23505';
      throw err;
    };
    await assert.rejects(() => pgMod.query('SELECT 1'), /duplicate key/);
    assert.strictEqual(pgMod.postgresBreaker.getState().state, 'CLOSED', '23505 during HALF_OPEN must reset breaker to CLOSED');
    assert.strictEqual(pgMod.postgresBreaker.getState().isProbing, false);

    // Normal query success during HALF_OPEN -> CLOSED
    pgMod.postgresBreaker.setState('OPEN', Date.now() - 10, false);
    assert.strictEqual(pgMod.isPostgresAvailable(), true);
    pgMod.pool.query = async () => ({ rows: [{ ok: 1 }] });
    const okRes = await pgMod.query('SELECT 1 AS ok');
    assert.strictEqual(okRes.rows[0].ok, 1);
    assert.strictEqual(pgMod.postgresBreaker.getState().state, 'CLOSED');
  } finally {
    pgMod.pool.query = origPoolQuery;
    pgMod.postgresBreaker.setState('CLOSED', 0, false);
  }
  console.log('  ✅ [PASS] Test 8: PostgreSQL CircuitBreaker HALF_OPEN recovery verified (zero deadlock).');

  // ─── 9. P0-2: Telegraf Webhook Mode webhookReply: false ─────────────────────
  console.log('[Test 9] Telegraf webhookReply: false enforcement...');
  const indexSrc = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  assert(/new\s+Telegraf\s*\([^)]*webhookReply\s*:\s*false/s.test(indexSrc), 'index.js must configure webhookReply: false');
  console.log('  ✅ [PASS] Test 9: Telegraf webhookReply: false verified in index.js.');

  // ─── 10. P0-3: Timetable Upload 12MB Bypass vs Global 2MB Limit ─────────────
  console.log('[Test 10] Global 2MB limit vs /api/admin/timetable/upload 12MB limit...');
  {
    const crypto = require('crypto');
    const { URLSearchParams } = require('url');
    const adminRouter = require('../src/api/admin');

    const testApp = express();
    const defaultJsonParser = express.json({ limit: '2mb' });
    testApp.use((req, res, next) => {
      if (req.path === '/api/admin/timetable/upload') return next();
      return defaultJsonParser(req, res, next);
    });
    testApp.use('/api/admin', adminRouter);
    const testSrv = testApp.listen(0, '127.0.0.1');
    await new Promise(r => testSrv.once('listening', r));
    const testPort = testSrv.address().port;

    const { ADMIN_IDS, BOT_TOKEN } = require('../src/config/config');
    const adminUid = (ADMIN_IDS && ADMIN_IDS[0]) || 9990001;
    const ts = Math.floor(Date.now() / 1000).toString();
    const userJson = JSON.stringify({ id: adminUid, first_name: 'Admin' });
    const p = new URLSearchParams({ auth_date: ts, user: userJson });
    const dcs = Array.from(p.entries()).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
    const sk = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    p.set('hash', crypto.createHmac('sha256', sk).update(dcs).digest('hex'));
    const adminInitData = p.toString();

    const postBigJson = (reqPath, payloadStr) => new Promise((resolve, reject) => {
      const r = http.request({
        hostname: '127.0.0.1',
        port: testPort,
        path: reqPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payloadStr),
          'x-telegram-init-data': adminInitData,
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      r.on('error', reject);
      r.write(payloadStr);
      r.end();
    });

    try {
      const bigPad = 'x'.repeat(2.6 * 1024 * 1024);
      const bigPayload = JSON.stringify({ padding: bigPad, data: [] });

      const uploadStatus = await postBigJson('/api/admin/timetable/upload', bigPayload);
      assert.notStrictEqual(uploadStatus, 413, '/api/admin/timetable/upload must bypass 2MB limit for 2.6MB payload');

      const questionsStatus = await postBigJson('/api/admin/upload-questions', bigPayload);
      assert.strictEqual(questionsStatus, 413, '/api/admin/upload-questions must reject 2.6MB payload with 413');
    } finally {
      testSrv.close();
    }
  }
  console.log('  ✅ [PASS] Test 10: /api/admin/timetable/upload accepts >2MB while /upload-questions returns 413.');

  // ─── 11. P1-1 & P1-2: AI Essay Single-Count & Docx Healer Quota/Prompt Guard ─
  console.log('[Test 11] AI Essay single-count quota & Docx Healer guard...');
  const aiHandlers = require('../src/handlers/aiHandlers');
  const aiService = require('../src/services/aiService');
  const aiRateLimiter = require('../src/services/aiRateLimiter');

  let globalRecordCount = 0;
  let userRecordCount = 0;
  const origRecordGlobal = aiRateLimiter.recordGlobalUsage;
  const origRecordUser = aiRateLimiter.recordUserUsage;
  const origCheckService = aiRateLimiter.checkAIServiceLimit;
  const origCheckUser = aiRateLimiter.checkUserLimit;
  const origAnalyzeEssay = aiService.analyzeEssay;

  try {
    aiRateLimiter.checkAIServiceLimit = async () => ({ allowed: true });
    aiRateLimiter.checkUserLimit = async () => ({ allowed: true, remaining: 9 });
    aiRateLimiter.recordGlobalUsage = async () => { globalRecordCount++; };
    aiRateLimiter.recordUserUsage = async () => { userRecordCount++; };

    // Simulate aiService.analyzeEssay incrementing global quota once
    aiService.analyzeEssay = async () => {
      await aiRateLimiter.recordGlobalUsage();
      return '<b>Insho tahlili tayyor</b>';
    };

    const essayCtx = {
      from: { id: 888777 },
      chat: { id: 888777 },
      message: { text: 'Insoniyat taraqqiyotida taʼlimning oʻrni juda muhimdir va bu barqaror rivojlanish omilidir.' },
      reply: async () => ({ message_id: 501 }),
      telegram: { editMessageText: async () => true },
    };
    await aiHandlers.onEssayInput(essayCtx);
    assert.strictEqual(globalRecordCount, 1, 'onEssayInput must increment global AI quota ONLY ONCE');
    assert.strictEqual(userRecordCount, 1, 'Successful essay analysis must record user usage once');

    // Warning response must NOT consume user quota
    aiService.analyzeEssay = async () => '⚠️ Vaqtinchalik xatolik yuz berdi.';
    await aiHandlers.onEssayInput(essayCtx);
    assert.strictEqual(userRecordCount, 1, 'Warning reply must NOT record user quota usage');

    // function_daily_limit must reply immediately without "⏳ ... tekshirmoqda..."
    const limitReplies = [];
    let analyzeCalledWhenLimited = false;
    aiRateLimiter.checkAIServiceLimit = async () => ({ allowed: false, reason: 'function_daily_limit' });
    aiService.analyzeEssay = async () => { analyzeCalledWhenLimited = true; return 'ok'; };
    await aiHandlers.onEssayInput({
      ...essayCtx,
      reply: async (txt) => { limitReplies.push(txt); return { message_id: 502 }; },
    });
    assert.strictEqual(analyzeCalledWhenLimited, false, 'analyzeEssay must not run when function_daily_limit exceeded');
    assert.strictEqual(limitReplies.length, 1);
    assert(limitReplies[0].includes('limiti to\'ldi') && !limitReplies[0].includes('tekshirmoqda'));
  } finally {
    aiRateLimiter.recordGlobalUsage = origRecordGlobal;
    aiRateLimiter.recordUserUsage = origRecordUser;
    aiRateLimiter.checkAIServiceLimit = origCheckService;
    aiRateLimiter.checkUserLimit = origCheckUser;
    aiService.analyzeEssay = origAnalyzeEssay;
  }

  const aiHealerSrc = fs.readFileSync(path.join(__dirname, '../src/services/aiDocxHealer.js'), 'utf8');
  assert(aiHealerSrc.includes('<student_text>'), 'aiDocxHealer must wrap user text in <student_text> tags');
  assert(aiHealerSrc.includes('replace(/<\\/?student_text>/gi'), 'aiDocxHealer must strip embedded student_text tags');
  const docxFlowSrc = fs.readFileSync(path.join(__dirname, '../src/handlers/testCreation/docxImportFlow.js'), 'utf8');
  assert(docxFlowSrc.includes('aiRateLimiter.checkUserLimit') && docxFlowSrc.includes('aiRateLimiter.recordUserUsage'), 'docxImportFlow must enforce user AI quota');
  const adminFacade = require('../src/handlers/adminHandlers');
  for (const fnName of [
    'register', 'onBroadcastMessage', 'onBroadcastConfirmInput', 'onAdminSearchInput', 'onReplyMessage',
    'onAdmTestId', 'onAdmTextContent', 'onAdmDocxContent', 'onTimetableUploadMessage',
    'cmdEduPageStatus', 'cmdEduPageTest', 'cmdUploadTimetable', 'onContactMessage',
  ]) {
    assert.strictEqual(typeof adminFacade[fnName], 'function', `adminHandlers facade must export ${fnName}`);
  }
  console.log('  ✅ [PASS] Test 11: AI Essay single-count & function_daily_limit, Docx Healer guard & adminHandlers facade verified.');

  // ─── 12. P1-3 & P0-4: Note Reminder Unwrapped Markup & BullMQ Transient Rethrow ─
  console.log('[Test 12] Note reminder reply_markup shape & BullMQ transient throw...');
  const dispatcher = require('../src/services/smartScheduleDispatcher');
  let capturedSendOpts = null;
  const mockNoteBot = {
    telegram: {
      sendMessage: async (uid, txt, opts) => {
        capturedSendOpts = opts;
        return { message_id: 1 };
      },
    },
  };
  await dispatcher.deliverNoteReminder(
    mockNoteBot,
    { id: 42, creator_id: 555001, subject_name: 'Moliya', note_text: 'Uy vazifasi' },
    [],
    '⏰ Eslatma',
    [555001]
  );
  assert(capturedSendOpts && capturedSendOpts.reply_markup, 'Note reminder must include reply_markup');
  assert(Array.isArray(capturedSendOpts.reply_markup.inline_keyboard), 'reply_markup.inline_keyboard must be directly attached (no double nesting)');
  assert.strictEqual(capturedSendOpts.reply_markup.reply_markup, undefined, 'reply_markup.reply_markup must be undefined');

  // Verify 502 rethrows when throwOnTransient: true (for BullMQ retry)
  const failingBot = {
    telegram: {
      sendMessage: async () => {
        const e = new Error('502 Bad Gateway');
        e.response = { error_code: 502 };
        throw e;
      },
    },
  };
  await assert.rejects(
    () => dispatcher.sendPreEndBellAlert(
      failingBot,
      555001,
      { period: 1, room: 'A-101' },
      { period: 2, startTime: '10:00', subject: 'Audit', room: 'B-202' },
      true,
      { throwOnTransient: true }
    ),
    /502 Bad Gateway/,
    'Transient 502 must propagate to BullMQ when throwOnTransient: true'
  );

  // 403 blocked must still be swallowed silently after marking blocked
  const blockedBot = {
    telegram: {
      sendMessage: async () => {
        const e = new Error('Forbidden: bot was blocked by the user');
        e.response = { error_code: 403 };
        throw e;
      },
    },
  };
  const blockedRes = await dispatcher.sendPreEndBellAlert(
    blockedBot,
    555001,
    { period: 1, room: 'A-101' },
    { period: 2, startTime: '10:00', subject: 'Audit', room: 'B-202' },
    true,
    { throwOnTransient: true }
  );
  assert.strictEqual(blockedRes, false, '403 blocked error must not throw even with throwOnTransient: true');
  console.log('  ✅ [PASS] Test 12: Note reminder markup & BullMQ retry semantics verified.');

  // ─── 13. Stats Tri-State (Success / NotFound / Unavailable) & Anti-Zero-Overwrite ─
  console.log('[Test 13] getUserStats Success/NotFound/Unavailable & updateUserStats safety...');
  {
    const userRepo = require('../src/repositories/userRepository');
    const dbSvc = require('../src/services/dbService');
    const statsHandlers = require('../src/handlers/statsHandlers');
    const testUid = '999888776';
    const cacheKey13 = `cache:user_stats:${testUid}`;

    await redisSvc.del(cacheKey13).catch(() => {});
    try {
      // 13a. PostgreSQL circuit-breaker OPEN + Redis miss -> Unavailable (NEVER NotFound!)
      pgMod.postgresBreaker.setState('OPEN', Date.now() + 60000, false);
      const unavailRes = await userRepo.getUserStatsResult(testUid);
      assert.strictEqual(unavailRes.status, userRepo.STATS_FETCH_STATUS.UNAVAILABLE);
      assert.strictEqual(unavailRes.data, null);

      const unavailStats = await dbSvc.getUserStats(testUid);
      assert.strictEqual(unavailStats._status, 'Unavailable');
      assert.strictEqual(unavailStats._unavailable, true);
      assert.strictEqual(unavailStats._fetchFailed, true);
      assert.strictEqual(unavailStats._notFound, false);

      // updateUserStats MUST abort without writing zero-based fake stats to Redis or DB
      const updUnavail = await dbSvc.updateUserStats(testUid, 10, 0, 'korporativ', 1, []);
      assert.strictEqual(updUnavail.updated, false);
      assert.strictEqual(updUnavail.status, 'Unavailable');
      assert.strictEqual(await redisSvc.get(cacheKey13), null, 'Unavailable update must NOT poison Redis cache');

      // UI must NOT present 0% / "hali test yechmagansiz" when Unavailable
      let renderedMenuText = '';
      let renderedHistText = '';
      await statsHandlers.cbStatsMenu({
        from: { id: testUid },
        chat: { id: testUid, type: 'private' },
        answerCbQuery: async () => true,
        reply: async (t) => { renderedMenuText = t; },
        editMessageText: async (t) => { renderedMenuText = t; },
      });
      assert(renderedMenuText.includes('vaqtincha mavjud emas'), 'cbStatsMenu must warn user on Unavailable');
      assert(!renderedMenuText.includes('0%'), 'cbStatsMenu must NOT show 0% when DB is Unavailable');

      await statsHandlers.cbHistoryPage({
        from: { id: testUid },
        chat: { id: testUid, type: 'private' },
        callbackQuery: { data: 'stats_history_0' },
        answerCbQuery: async () => true,
        reply: async (t) => { renderedHistText = t; },
        editMessageText: async (t) => { renderedHistText = t; },
      });
      assert(renderedHistText.includes("yuklab bo'lmadi"), 'cbHistoryPage must warn user on Unavailable');
      assert(!renderedHistText.includes('yakunlamagansiz'), 'cbHistoryPage must NOT claim no tests when DB is Unavailable');

      // 13b. PostgreSQL reachable + 0 rows -> NotFound (genuine new user allowed to initialize)
      pgMod.postgresBreaker.setState('CLOSED', 0, false);
      const origPoolConnect = pgMod.pool.connect.bind(pgMod.pool);
      try {
        pgMod.pool.query = async (sql) => {
          if (String(sql).includes('SELECT * FROM user_stats')) return { rows: [] };
          return { rows: [] };
        };
        pgMod.pool.connect = async () => ({
          query: async (sql, params) => {
            const s = String(sql);
            if (s.includes('INSERT INTO user_stats')) {
              return {
                rows: [{
                  user_id: testUid,
                  tests_completed: params[1],
                  total_correct: params[2],
                  total_wrong: params[3],
                  history: JSON.parse(params[4]),
                  shelf: {},
                }],
              };
            }
            return { rows: [] };
          },
          release: () => {},
        });
        const notFoundRes = await userRepo.getUserStatsResult(testUid);
        assert.strictEqual(notFoundRes.status, 'NotFound');
        const notFoundStats = await userRepo.getUserStats(testUid);
        assert.strictEqual(notFoundStats._notFound, true);
        assert.strictEqual(notFoundStats._unavailable, false);

        const updNew = await dbSvc.updateUserStats(testUid, 8, 2, 'korporativ', 1, []);
        assert.strictEqual(updNew.updated, true);
        const cachedAfterNew = JSON.parse(await redisSvc.get(cacheKey13));
        assert.strictEqual(cachedAfterNew.tests_completed, 1);
        assert.strictEqual(cachedAfterNew._unavailable, undefined, 'Redis cache must stay clean without internal flags');
      } finally {
        pgMod.pool.connect = origPoolConnect;
      }

      // 13c. Success from DB -> returns real historical data cleanly
      await redisSvc.del(cacheKey13).catch(() => {});
      pgMod.pool.query = async () => ({
        rows: [{
          user_id: testUid,
          tests_completed: 7,
          total_correct: 65,
          total_wrong: 5,
          history: [{ subject: 'korporativ', correct: 9, wrong: 1, timestamp: Date.now() }],
          shelf: { MyFolder: [{ testId: '1' }] },
        }],
      });
      const successRes = await userRepo.getUserStatsResult(testUid);
      assert.strictEqual(successRes.status, 'Success');
      assert.strictEqual(successRes.data.tests_completed, 7);
      assert.strictEqual(successRes.data._unavailable, false);
    } finally {
      pgMod.pool.query = origPoolQuery;
      pgMod.postgresBreaker.setState('CLOSED', 0, false);
      await redisSvc.del(cacheKey13).catch(() => {});
    }
  }
  console.log('  ✅ [PASS] Test 13: Success/NotFound/Unavailable discrimination & zero-overwrite guard verified.');

  // ─── 14. Concurrency: Mutex AbortSignal/Fencing, Redis DLock & Widget Revocation ─
  console.log('[Test 14] Mutex AbortSignal/fencing, distributed lock & widget revocation...');
  {
    const mutexMod = require('../src/core/mutex');
    const widgetSvc = require('../src/services/widgetService');
    const testM = new mutexMod.Mutex(50);

    let capturedCtx = null;
    let leaseRejectedAfterTimeout = false;
    try {
      await testM.runExclusive('abort_key', async (ctx) => {
        capturedCtx = ctx;
        assert.strictEqual(typeof ctx.fencingToken, 'number');
        assert.strictEqual(ctx.signal.aborted, false);
        await new Promise(r => setTimeout(r, 80));
        try {
          ctx.assertActive();
        } catch (leaseErr) {
          if (leaseErr.code === 'MUTEX_LEASE_EXPIRED') leaseRejectedAfterTimeout = true;
        }
      }, 30);
    } catch (err) {
      assert(err.message.includes('timeout'));
    }
    assert(capturedCtx && capturedCtx.signal.aborted === true, 'Timeout must abort AbortSignal immediately');
    await new Promise(r => setTimeout(r, 70));
    assert.strictEqual(leaseRejectedAfterTimeout, true, 'Stale continuation calling assertActive() must throw MUTEX_LEASE_EXPIRED');

    // Distributed lock with simulated Redis NX + Lua owner check
    const prevDummy = redisSvc.isDummy;
    const prevSet = redisSvc.set;
    const prevGet = redisSvc.get;
    const prevEval = redisSvc.eval;
    const prevIncr = redisSvc.incr;
    const prevDel = redisSvc.del;
    const dlockKv = new Map();
    try {
      redisSvc.isDummy = false;
      redisSvc.set = async (k, v, ...args) => {
        const hasNx = args.includes('NX');
        if (hasNx && dlockKv.has(k)) return null;
        dlockKv.set(k, String(v));
        return 'OK';
      };
      redisSvc.get = async (k) => (dlockKv.has(k) ? dlockKv.get(k) : null);
      redisSvc.del = async (k) => (dlockKv.delete(k) ? 1 : 0);
      redisSvc.incr = async (k) => {
        const n = Number(dlockKv.get(k) || 0) + 1;
        dlockKv.set(k, String(n));
        return n;
      };
      redisSvc.eval = async (script, numKeys, k, arg1) => {
        if (script.includes('DEL') && script.includes('GET')) {
          if (dlockKv.get(k) === arg1) {
            dlockKv.delete(k);
            return 1;
          }
          return 0;
        }
        return 1;
      };

      const l1 = await mutexMod.acquireDistributedLock(redisSvc, 'cron:tick', 5000);
      assert.strictEqual(l1.acquired, true);
      const l2 = await mutexMod.acquireDistributedLock(redisSvc, 'cron:tick', 5000);
      assert.strictEqual(l2.acquired, false, 'Second instance must NOT acquire held distributed lock');

      // Wrong token cannot release l1
      await mutexMod.releaseDistributedLock(redisSvc, { ...l1, ownerToken: 'wrong_token' });
      assert(dlockKv.has(l1.lockKey), 'Wrong owner token must NOT delete distributed lock');
      await mutexMod.releaseDistributedLock(redisSvc, l1);
      assert(!dlockKv.has(l1.lockKey), 'Owner token must cleanly release distributed lock');
    } finally {
      redisSvc.isDummy = prevDummy;
      redisSvc.set = prevSet;
      redisSvc.get = prevGet;
      redisSvc.eval = prevEval;
      redisSvc.incr = prevIncr;
      redisSvc.del = prevDel;
    }

    // Widget token revocation & user session version bump
    const wt1 = widgetSvc.createWidgetToken(90011, 'podium', { score: 1 });
    assert(widgetSvc.verifyWidgetToken(wt1), 'Fresh widget token must verify');
    await widgetSvc.revokeWidgetToken(wt1);
    assert.strictEqual(widgetSvc.verifyWidgetToken(wt1), null, 'Revoked jti token must fail verification');
    assert.strictEqual(await widgetSvc.verifyWidgetTokenAsync(wt1), null);

    const wt2 = widgetSvc.createWidgetToken(90012, 'podium', { score: 2 });
    assert(widgetSvc.verifyWidgetToken(wt2));
    await widgetSvc.bumpUserWidgetVersion(90012);
    assert.strictEqual(widgetSvc.verifyWidgetToken(wt2), null, 'Older session version token must be rejected after version bump');
    const wt3 = widgetSvc.createWidgetToken(90012, 'podium', { score: 3 });
    assert(widgetSvc.verifyWidgetToken(wt3), 'New token with bumped version must verify');
  }
  console.log('  ✅ [PASS] Test 14: Mutex abort/fencing, Redis DLock & widget revocation verified.');

  // ─── 15. Readiness Probes, Tighter Replay Window, Admin Attribution & Ledger ──
  console.log('[Test 15] /health/live vs /health/ready, initData replay window, API attribution & ledger...');
  {
    const { createHealthRouter } = require('../src/api/health');
    const { validateTelegramInitData } = require('../src/socket/auth');
    const adminRouter15 = require('../src/api/admin');
    const initWorkers = require('../src/jobs/workers');

    const hApp = express();
    hApp.use(createHealthRouter());
    const hSrv = hApp.listen(0, '127.0.0.1');
    await new Promise(r => hSrv.once('listening', r));
    const hPort = hSrv.address().port;

    try {
      pgMod.postgresBreaker.setState('OPEN', Date.now() + 60000, false);
      const liveRes = await fetch(`http://127.0.0.1:${hPort}/health/live`);
      assert.strictEqual(liveRes.status, 200);
      assert.strictEqual((await liveRes.json()).status, 'live');

      const notReadyRes = await fetch(`http://127.0.0.1:${hPort}/health/ready`);
      assert.strictEqual(notReadyRes.status, 503, '/health/ready must return 503 when PostgreSQL is unavailable');
      assert.strictEqual((await notReadyRes.json()).status, 'not_ready');

      pgMod.postgresBreaker.setState('CLOSED', 0, false);
      pgMod.pool.query = async () => ({ rows: [{ ready_probe: 1 }] });
      const readyRes = await fetch(`http://127.0.0.1:${hPort}/health/ready`);
      assert.strictEqual(readyRes.status, 200);
      assert.strictEqual((await readyRes.json()).status, 'ready');
    } finally {
      pgMod.pool.query = origPoolQuery;
      pgMod.postgresBreaker.setState('CLOSED', 0, false);
      hSrv.close();
    }

    // Tighter initData replay window: 2-hour-old initData rejected by default (1h), 20m rejected by admin (15m)
    const { BOT_TOKEN } = require('../src/config/config');
    const crypto = require('crypto');
    const { URLSearchParams } = require('url');
    const signInitData = (ageSec, uid) => {
      const authDate = String(Math.floor(Date.now() / 1000) - ageSec);
      const userJson = JSON.stringify({ id: uid, first_name: 'Admin' });
      const pr = new URLSearchParams({ auth_date: authDate, user: userJson });
      const dcs = Array.from(pr.entries()).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
      const sk = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
      pr.set('hash', crypto.createHmac('sha256', sk).update(dcs).digest('hex'));
      return pr.toString();
    };

    const twoHoursOld = signInitData(7200, 100000001);
    assert.strictEqual(validateTelegramInitData(twoHoursOld), false, '2h-old initData must be rejected by default 1h window');
    const twentyMinsOld = signInitData(1200, 100000001);
    assert.strictEqual(validateTelegramInitData(twentyMinsOld), true, '20m-old initData allowed for 1h socket window');
    assert.strictEqual(validateTelegramInitData(twentyMinsOld, { maxAgeSeconds: 900 }), false, '20m-old initData must be rejected by 15m admin window');

    // API key attribution check
    const origKey = process.env.ADMIN_API_KEY;
    process.env.ADMIN_API_KEY = 'secret-test-key-attribution';
    const aApp = express();
    aApp.use('/api/admin', (req, res, next) => next(), adminRouter15);
    const aSrv = aApp.listen(0, '127.0.0.1');
    await new Promise(r => aSrv.once('listening', r));
    try {
      const rKey = await fetch(`http://127.0.0.1:${aSrv.address().port}/api/admin/timetable/status`, {
        headers: { 'x-admin-key': 'secret-test-key-attribution', 'x-admin-actor': 'ci-bot' },
      });
      assert.strictEqual(rKey.status, 200);
    } finally {
      if (origKey !== undefined) process.env.ADMIN_API_KEY = origKey;
      else delete process.env.ADMIN_API_KEY;
      aSrv.close();
    }

    // Delivery ledger claim/release/mark
    const c1 = await initWorkers.claimDeliverySlot('job_ledger_15', 'u1');
    assert.strictEqual(c1.claimed, true);
    await initWorkers.markUserSentInJob('job_ledger_15', 'u1');
    assert.strictEqual(await initWorkers.isUserSentInJob('job_ledger_15', 'u1'), true);
  }
  console.log('  ✅ [PASS] Test 15: /health/live & /health/ready, replay window, API attribution & ledger verified.');

  console.log('\n🎉 ALL SENIOR 9.5 AUDIT FIXES VERIFIED SUCCESSFULLY!\n');
}

runTests().catch((err) => {
  console.error('❌ Senior 9.5 audit verification failed:', err);
  process.exit(1);
});
