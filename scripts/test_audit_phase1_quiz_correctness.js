'use strict';

process.env.NODE_ENV = 'test';
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456789:TEST_TOKEN_PHASE1';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const {
  shuffleArray,
  sampleQuestions,
  isValidQuizQuestion,
  prepareShuffledQuestions,
} = require('../src/core/questionUtils');
const {
  QUIZ_STATES,
  createQuizSessionFields,
  pauseSessionTiming,
  resumeSessionTiming,
  computeActiveElapsedSeconds,
  canProcessPollAnswer,
  canProcessTimeout,
  matchesSubjectRecord,
  quizOpTracker,
} = require('../src/domain/quiz/QuizStateMachine');
const groupScoreStore = require('../src/domain/quiz/groupScoreStore');
const sessionService = require('../src/services/sessionService');
const redisConnection = require('../src/services/redisService');
const coreQuiz = require('../src/handlers/coreQuiz');
const quizGame = require('../src/handlers/quizGame');
const shelfHandlers = require('../src/handlers/shelfHandlers');
const testCreation = require('../src/handlers/testCreation');
const featureFlagService = require('../src/services/featureFlagService');
const dbService = require('../src/services/dbService');
const { resetUserFlows } = require('../src/core/utils');

function makeDeterministicRng(seed = 42) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeMockRedisStore() {
  const kv = new Map();
  const sets = new Map();
  const hashes = new Map();
  const lists = new Map();
  return {
    kv, sets, hashes, lists,
    get: async (k) => (kv.has(k) ? kv.get(k) : null),
    set: async (k, v) => { kv.set(k, String(v)); return 'OK'; },
    del: async (...keys) => {
      let c = 0;
      for (const k of keys) {
        if (kv.delete(k)) c++;
        sets.delete(k);
        hashes.delete(k);
        lists.delete(k);
      }
      return c;
    },
    expire: async () => 1,
    sadd: async (k, v) => {
      if (!sets.has(k)) sets.set(k, new Set());
      const s = sets.get(k);
      const sv = String(v);
      if (s.has(sv)) return 0;
      s.add(sv);
      return 1;
    },
    scard: async (k) => (sets.has(k) ? sets.get(k).size : 0),
    smembers: async (k) => (sets.has(k) ? [...sets.get(k)] : []),
    hset: async (k, obj) => {
      if (!hashes.has(k)) hashes.set(k, {});
      const h = hashes.get(k);
      for (const [f, v] of Object.entries(obj)) h[f] = String(v);
      return 1;
    },
    hincrby: async (k, field, inc) => {
      if (!hashes.has(k)) hashes.set(k, {});
      const h = hashes.get(k);
      const next = (Number(h[field]) || 0) + Number(inc);
      h[field] = String(next);
      return next;
    },
    hgetall: async (k) => (hashes.has(k) ? { ...hashes.get(k) } : {}),
    rpush: async (k, v) => {
      if (!lists.has(k)) lists.set(k, []);
      lists.get(k).push(String(v));
      return lists.get(k).length;
    },
    lrange: async (k, start, end) => {
      const arr = lists.get(k) || [];
      return end === -1 ? arr.slice(start) : arr.slice(start, end + 1);
    },
  };
}

async function runTests() {
  console.log('🧪 Running Audit Phase 1 Quiz Correctness Regression Suite...\n');

  const store = makeMockRedisStore();
  const origRedis = {};
  for (const fn of ['get', 'set', 'del', 'expire', 'sadd', 'scard', 'smembers', 'hset', 'hincrby', 'hgetall', 'rpush', 'lrange']) {
    origRedis[fn] = redisConnection[fn];
    redisConnection[fn] = store[fn];
  }

  await featureFlagService.setFeatureState('FEATURE_TOP3_PODIUM', featureFlagService.STATES.PUBLIC);
  await featureFlagService.setFeatureState('FEATURE_WIDGET_ENGINE', featureFlagService.STATES.PUBLIC);

  let passed = 0;
  const pass = (name) => { passed++; console.log(`  ✅ [PASS] ${name}`); };

  try {
    // ─── BUG-001: Randomized Question Sampling ──────────────────────────
    {
      const pool = Array.from({ length: 1000 }, (_, i) => ({
        id: i,
        question: `Savol #${i}`,
        options: ['A', 'B', 'C', 'D'],
        correct_index: i % 4,
      }));
      const snapshotFirst = pool[0].question;
      const sample1 = sampleQuestions(pool, 25, makeDeterministicRng(101));
      const sample2 = sampleQuestions(pool, 25, makeDeterministicRng(202));

      assert.strictEqual(sample1.length, 25);
      assert.strictEqual(new Set(sample1.map((q) => q.id)).size, 25, 'Sample must have zero duplicates');
      assert.ok(sample1.some((q) => q.id >= 25), 'Sample must NOT come only from first 25 items');
      assert.notDeepStrictEqual(sample1.map((q) => q.id), sample2.map((q) => q.id), 'Different seeds must produce different samples');
      sample1[0].question = 'MUTATED';
      assert.strictEqual(pool[0].question, snapshotFirst, 'Source pool must never be mutated');

      const prepared = prepareShuffledQuestions(pool.slice(0, 5), makeDeterministicRng(7));
      assert.ok(prepared.every((q) => q.questionId != null), 'prepareShuffledQuestions must attach stable questionId');
      pass('BUG-001: sampleQuestions uniformly samples without duplicates or mutating source');
    }

    // ─── BUG-007 & Q-16: Poll Answer vs Timeout Race ────────────────────
    {
      const chatId = -900101;
      const pollId = 'poll_race_001';
      const tracking = createQuizSessionFields({ segmentStartedAt: Date.now() });
      await sessionService.setActiveTest(chatId, {
        ...tracking,
        chatType: 'private',
        initiatorId: 123,
        subjectKey: 'matematika',
        testId: 1,
        sessionQuestions: [
          { questionId: 'q_0', question: '1+1?', options: ['2', '3'], correct_index: 0 },
          { questionId: 'q_1', question: '2+2?', options: ['4', '5'], correct_index: 0 },
        ],
        qIdx: 0,
        pollId,
        msgId: 101,
        correct: 0,
        wrong: 0,
        mistakes: [],
        consecutiveTimeouts: 0,
        finished: false,
        status: 'running',
        questionState: QUIZ_STATES.ACTIVE,
        transitionLock: null,
      });

      const sentPolls = [];
      const mockTg = {
        stopPoll: async () => {},
        sendMessage: async () => ({ message_id: 200 }),
        sendPoll: async (cid, q, opts) => {
          const pId = `poll_next_${sentPolls.length + 1}`;
          sentPolls.push(pId);
          return { poll: { id: pId }, message_id: 300 + sentPolls.length };
        },
      };

      await Promise.all([
        coreQuiz.handlePollAnswer({ poll_id: pollId, user: { id: 123, first_name: 'Ali' }, option_ids: [0] }, mockTg),
        coreQuiz.questionTimeout(chatId, 0, pollId, mockTg, tracking.attemptId),
      ]);

      const after = await sessionService.getActiveTest(chatId);
      assert.strictEqual(after.qIdx, 1, 'Exactly one transition must advance qIdx from 0 to 1');
      assert.strictEqual(after.correct + after.wrong, 1, 'Exactly one outcome (correct or timeout) must be recorded');
      assert.strictEqual(sentPolls.length, 1, 'Next question must be sent exactly once');

      // Stale timeout for old attemptId/pollId must be rejected
      await coreQuiz.questionTimeout(chatId, 1, after.pollId, mockTg, 'stale_attempt_id');
      const afterStale = await sessionService.getActiveTest(chatId);
      assert.strictEqual(afterStale.qIdx, 1, 'Stale attemptId timeout must be ignored');
      await sessionService.deleteActiveTest(chatId);
      pass('BUG-007 & Q-16: Concurrent answer/timeout executes exactly one transition and ignores stale attemptId');
    }

    // ─── BUG-008: 100 Concurrent Group Answers + Duplicate Guard ────────
    {
      const chatId = -900202;
      const pollId = 'poll_group_100';
      const tracking = createQuizSessionFields({ segmentStartedAt: Date.now() });
      const qData = { questionId: 'gq_0', question: 'Capital?', options: ['Tashkent', 'Other'], correct_index: 0, correct_text: 'Tashkent' };

      await sessionService.setActiveTest(chatId, {
        ...tracking,
        chatType: 'group',
        initiatorId: 1,
        subjectKey: 'tarix',
        testId: 1,
        sessionQuestions: [qData],
        qIdx: 0,
        pollId,
        msgId: 500,
        expectedParticipantsCount: 100,
        autoAdvance: false,
        finished: false,
        status: 'running',
        questionState: QUIZ_STATES.ACTIVE,
        transitionLock: null,
      });

      await coreQuiz.activePollsCache.set(pollId, {
        chatId,
        attemptId: tracking.attemptId,
        qIdx: 0,
        questionId: 'gq_0',
        correct_index: 0,
        qData,
        expectedParticipantsCount: 100,
        readyUserIds: [],
        autoAdvance: false,
        sentAt: Date.now() - 100,
      });

      const mockTg = { stopPoll: async () => {}, sendMessage: async () => ({}) };
      const votes = Array.from({ length: 100 }, (_, i) => ({
        poll_id: pollId,
        user: { id: 5000 + i, first_name: `Student${i}` },
        option_ids: [i % 2 === 0 ? 0 : 1],
      }));
      // Also fire 20 duplicate votes from first 20 students
      const dupes = votes.slice(0, 20);
      await Promise.all([...votes, ...dupes].map((v) => coreQuiz.handlePollAnswer(v, mockTg)));

      const scores = await groupScoreStore.loadGroupScores({ attemptId: tracking.attemptId, chatId });
      assert.strictEqual(Object.keys(scores).length, 100, 'All 100 unique voters must be recorded');
      const totalCorrect = Object.values(scores).reduce((s, e) => s + e.correct, 0);
      const totalWrong = Object.values(scores).reduce((s, e) => s + e.wrong, 0);
      assert.strictEqual(totalCorrect, 50, '50 correct votes must be recorded with zero dupes/losses');
      assert.strictEqual(totalWrong, 50, '50 wrong votes must be recorded with zero dupes/losses');

      await coreQuiz.activePollsCache.delete(pollId);
      await groupScoreStore.clearGroupScores({ attemptId: tracking.attemptId, chatId });
      await sessionService.deleteActiveTest(chatId);
      pass('BUG-008: 100 concurrent group votes recorded atomically with 0 duplicates and 0 lost updates');
    }

    // ─── BUG-012: Telegraf `next` Argument Incompatibility ──────────────
    {
      const registered = new Map();
      const mockBot = {
        action: (pat, fn) => registered.set(String(pat), fn),
        command: (pat, fn) => registered.set(`cmd:${pat}`, fn),
        hears: (pat, fn) => registered.set(`hears:${pat}`, fn),
      };
      testCreation.register(mockBot);
      quizGame.register(mockBot);

      const fixHandler = registered.get('/^fix_errors_/');
      const previewHandler = registered.get('/^preview_grid_/');
      const podiumHandler = registered.get('/^my_group_quiz_result(?::([a-zA-Z0-9_-]+))?$/');
      assert.strictEqual(typeof fixHandler, 'function');
      assert.strictEqual(typeof previewHandler, 'function');
      assert.strictEqual(typeof podiumHandler, 'function');

      const mockNext = () => { throw new Error('next should never be treated as business data'); };

      // Invoke fix_errors_2 with `next` as 2nd argument
      let fixEditedText = '';
      const fixCtx = {
        from: { id: 42 },
        chat: { id: 42 },
        callbackQuery: { data: 'fix_errors_2', message: { message_id: 10 } },
        session: { data: { invalidQs: ['Bad 0', 'Bad 1', 'Bad 2'], questions: [] } },
        answerCbQuery: async () => {},
        editMessageText: async (txt) => { fixEditedText = txt; },
        reply: async (txt) => { fixEditedText = txt; },
      };
      await fixHandler(fixCtx, mockNext);
      assert.ok(fixEditedText.includes('3 / 3') || fixEditedText.includes('Bad 2'), `Expected idx=2, got: ${fixEditedText}`);

      // Invoke preview_grid_1 with `next` as 2nd argument
      let previewEditedText = '';
      const qs15 = Array.from({ length: 15 }, (_, i) => ({ question: `Q${i + 1}`, options: ['A', 'B'], correct_index: 0 }));
      const previewCtx = {
        from: { id: 42 },
        chat: { id: 42 },
        callbackQuery: { data: 'preview_grid_1', message: { message_id: 11 } },
        session: { data: { questions: qs15 } },
        answerCbQuery: async () => {},
        editMessageText: async (txt) => { previewEditedText = txt; },
        reply: async (txt) => { previewEditedText = txt; },
      };
      await previewHandler(previewCtx, mockNext);
      assert.ok(previewEditedText.includes('2 / 2'), `Expected page 2/2, got: ${previewEditedText}`);

      // Invoke my_group_quiz_result with `next` as 2nd argument
      const groupChatId = -900303;
      const lastQuiz = {
        attemptId: 'att_bug12',
        groupScores: {
          42: { userId: 42, name: 'Ali', correct: 5, wrong: 5, totalTimeMs: 4000, mistakes: [] },
        },
        sessionQuestions: Array.from({ length: 10 }, () => ({ question: 'x' })),
      };
      await store.set(`last_group_quiz:${groupChatId}`, JSON.stringify(lastQuiz));
      let podiumSentText = '';
      const podiumCtx = {
        from: { id: 42, first_name: 'Ali' },
        chat: { id: groupChatId },
        callbackQuery: { data: 'my_group_quiz_result' },
        telegram: { sendMessage: async (cid, txt) => { podiumSentText = txt; } },
        answerCbQuery: async () => {},
      };
      await podiumHandler(podiumCtx, mockNext);
      assert.ok(podiumSentText.includes('50%'), 'Expected podium handler to resolve session even with next() passed');
      pass('BUG-012: Registered Telegraf handlers ignore `next` function as 2nd argument');
    }

    // ─── Audit 16.3: Podium Widget Accuracy ─────────────────────────────
    {
      const html = fs.readFileSync(path.join(__dirname, '../src/widgets/views/podiumWidget.html'), 'utf8');
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch, 'podiumWidget.html must contain inline script');

      const evalPodium = (personal) => {
        const els = new Map();
        const getEl = (id) => {
          if (!els.has(id)) els.set(id, { textContent: '', style: {}, classList: { add() {}, remove() {} }, addEventListener() {} });
          return els.get(id);
        };
        const rawScript = scriptMatch[1].replace('{{DATA_JSON}}', JSON.stringify({ top3: [], personal }));
        const sandbox = {
          window: { Telegram: null, parent: { postMessage() {} } },
          document: { getElementById: getEl, querySelectorAll: () => [] },
          setTimeout: (fn) => fn(),
        };
        vm.runInNewContext(rawScript, sandbox);
        return getEl('accuracy-pct').textContent;
      };

      assert.strictEqual(evalPodium({ correct: 0, wrong: 25, accuracy: 0 }), '0%', '0/25 must render 0%');
      assert.strictEqual(evalPodium({ correct: 5, wrong: 20, accuracy: 20 }), '20%', '5/25 must render 20%');
      assert.strictEqual(evalPodium({ correct: 5 }), '—', 'Missing accuracy must render "—" instead of 50% or 75%');
      assert.strictEqual(evalPodium({}), '—', 'Empty personal stats must render "—" instead of 75%');
      pass('Audit 16.3: podiumWidget renders real accuracy (0%, 20%, "—") with no bogus 75% fallback');
    }

    // ─── Q-01 & Q-02: Stale Start/Finish Callbacks ──────────────────────
    {
      const chatId = 900404;
      await sessionService.setActiveTest(chatId, {
        ...createQuizSessionFields({ attemptId: 'newAtt1234', segmentStartedAt: null }),
        chatType: 'private',
        initiatorId: chatId,
        subjectKey: 'fizika',
        testId: 1,
        sessionQuestions: [{ question: 'Q?', options: ['A', 'B'], correct_index: 0 }],
        qIdx: 0,
        status: 'preparing',
        finished: false,
      });

      let staleAlert = '';
      await quizGame.cbUserReadyStart({
        chat: { id: chatId, type: 'private' },
        from: { id: chatId },
        callbackQuery: { data: 'user_ready_start:oldAtt0000' },
        answerCbQuery: async (txt) => { staleAlert = txt; },
        telegram: { sendPoll: async () => { throw new Error('Should not start'); } },
      });
      assert.ok(staleAlert.includes('eskirgan'), 'Stale start callback must be rejected');
      assert.strictEqual((await sessionService.getActiveTest(chatId)).status, 'preparing');

      await quizGame.cbForceFinish({
        chat: { id: chatId, type: 'private' },
        from: { id: chatId },
        callbackQuery: { data: 'force_finish:oldAtt0000' },
        answerCbQuery: async (txt) => { staleAlert = txt; },
        telegram: { stopPoll: async () => {} },
        reply: async () => {},
        deleteMessage: async () => {},
      });
      assert.ok(await sessionService.getActiveTest(chatId), 'Stale force_finish must NOT delete newer session');
      await sessionService.deleteActiveTest(chatId);
      pass('Q-01 & Q-02: Stale start and cancel buttons cannot affect newer attempts');
    }

    // ─── Q-03, Q-04, Q-05, Q-18: Send Errors & Invalid Questions ────────
    {
      const chatId = 900505;
      // Q-18: Invalid question with < 2 options is skipped as technicalSkipped (no A varianti / B varianti)
      await sessionService.setActiveTest(chatId, {
        ...createQuizSessionFields({ segmentStartedAt: Date.now() }),
        chatType: 'private',
        initiatorId: chatId,
        subjectKey: 'kimyo',
        testId: 1,
        sessionQuestions: [
          { questionId: 'bad_q', question: 'Broken question', options: ['OnlyOne'], correct_index: 0 },
          { questionId: 'good_q', question: 'Good question?', options: ['Yes', 'No'], correct_index: 0 },
        ],
        qIdx: 0,
        correct: 0,
        wrong: 0,
        mistakes: [],
        finished: false,
        status: 'running',
        questionState: QUIZ_STATES.ACTIVE,
      });

      const polls = [];
      await coreQuiz.sendNextQuestion(chatId, {
        sendMessage: async () => ({ message_id: 1 }),
        sendPoll: async (cid, q, opts) => {
          polls.push({ q, opts });
          return { poll: { id: 'p_good' }, message_id: 2 };
        },
      });
      assert.strictEqual(polls.length, 1);
      assert.deepStrictEqual(polls[0].opts, ['Yes', 'No']);
      const afterSkip = await sessionService.getActiveTest(chatId);
      assert.strictEqual(afterSkip.wrong, 0, 'Invalid question must NOT count as wrong');
      assert.strictEqual(afterSkip.technicalSkipped, 1, 'Invalid question must count as technicalSkipped');

      // Q-03: 3x 429 retry exhaustion pauses cleanly without crashing
      await sessionService.setActiveTest(chatId, {
        ...createQuizSessionFields({ segmentStartedAt: Date.now() }),
        chatType: 'private',
        initiatorId: chatId,
        subjectKey: 'kimyo',
        testId: 1,
        sessionQuestions: [{ question: 'Rate limited?', options: ['A', 'B'], correct_index: 0 }],
        qIdx: 0,
        correct: 0,
        wrong: 0,
        mistakes: [],
        finished: false,
        status: 'running',
      });
      let pausedNotice = '';
      await coreQuiz.sendNextQuestion(chatId, {
        sendMessage: async (cid, txt) => { pausedNotice = txt; return { message_id: 3 }; },
        sendPoll: async () => {
          const e = new Error('429 Too Many Requests');
          e.parameters = { retry_after: 0.01 };
          throw e;
        },
      });
      const after429 = await sessionService.getActiveTest(chatId);
      assert.strictEqual(after429.status, 'paused', '3x 429 must safely pause test');
      assert.strictEqual(after429.wrong, 0, '3x 429 must NOT mark question wrong');
      assert.ok(pausedNotice.length > 0, 'User must receive pause notice');

      // Q-04: Failed split sendMessage must NOT send orphan poll
      let orphanPollSent = false;
      await sessionService.setActiveTest(chatId, {
        ...createQuizSessionFields({ segmentStartedAt: Date.now() }),
        chatType: 'private',
        initiatorId: chatId,
        subjectKey: 'kimyo',
        testId: 1,
        sessionQuestions: [{ question: 'X'.repeat(320), options: ['A', 'B'], correct_index: 0 }],
        qIdx: 0,
        correct: 0,
        wrong: 0,
        mistakes: [],
        finished: false,
        status: 'running',
      });
      await coreQuiz.sendNextQuestion(chatId, {
        sendMessage: async () => { throw new Error('400 Bad Request: message failed'); },
        sendPoll: async () => { orphanPollSent = true; return { poll: { id: 'bad' }, message_id: 9 }; },
      });
      assert.strictEqual(orphanPollSent, false, 'Orphan poll must NOT be sent when split question text fails');
      assert.strictEqual((await sessionService.getActiveTest(chatId)).status, 'paused');

      assert.strictEqual(isValidQuizQuestion({ question: 'ok', options: ['a'] }), false);
      assert.strictEqual(isValidQuizQuestion({ question: 'ok', options: ['a', 'b'] }), true);
      await sessionService.deleteActiveTest(chatId);
      pass('Q-03, Q-04, Q-05, Q-18: Retry exhaustion, split failure, and invalid questions handled safely');
    }

    // ─── Q-06: Active Elapsed Time Excludes Pause ───────────────────────
    {
      const sess = createQuizSessionFields({ segmentStartedAt: 1000 });
      pauseSessionTiming(sess, 6000); // 5s active
      assert.strictEqual(computeActiveElapsedSeconds(sess, 66000), 5, 'Paused 60s must NOT be counted');
      resumeSessionTiming(sess, 66000);
      assert.strictEqual(computeActiveElapsedSeconds(sess, 71000), 10, '5s + 5s active = 10s total');
      pass('Q-06: Active elapsed timer excludes paused intervals');
    }

    // ─── Q-08, Q-10, Q-11: Mistake Clearing & Attempt-Scoped Shelf Save ─
    {
      const chatId = 900606;
      await coreQuiz.lastMistakesCache.set(chatId, [{ question: 'Old mistake' }]);
      await sessionService.setActiveTest(chatId, {
        ...createQuizSessionFields({ attemptId: 'perfectAtt1', segmentStartedAt: Date.now() - 5000 }),
        chatType: 'private',
        initiatorId: chatId,
        subjectKey: 'matematika',
        testId: 1,
        sessionQuestions: [{ question: '1+1?', options: ['2', '3'], correct_index: 0 }],
        qIdx: 1,
        correct: 1,
        wrong: 0,
        mistakes: [],
        finished: false,
        status: 'running',
      });
      await coreQuiz.finishTest(chatId, {
        sendMessage: async () => ({ message_id: 1 }),
        stopPoll: async () => {},
      });
      const afterPerfect = await coreQuiz.lastMistakesCache.get(chatId);
      assert.strictEqual(afterPerfect.length, 0, 'Q-08: 0-mistake test must clear old lastMistakesCache');

      // Q-11: executeSave with old attemptId must NOT delete newer active session
      const origSaveShelf = dbService.saveTestToShelf;
      dbService.saveTestToShelf = async () => 'saved';
      try {
        await store.set(`shelf_pending:${chatId}:opOld`, JSON.stringify({
          pendingOpId: 'opOld',
          attemptId: 'oldAttempt',
          testId: '1',
          testName: 'Old',
          subject: 'matematika',
          questions: [],
        }));
        await sessionService.setActiveTest(chatId, {
          ...createQuizSessionFields({ attemptId: 'newAttempt' }),
          status: 'running',
        });
        await shelfHandlers.executeSave({
          chat: { id: chatId },
          from: { id: chatId },
          session: { data: { activePendingOpId: 'opOld' } },
          telegram: { editMessageText: async () => {} },
        }, 'MyFolder', 10);
        const stillActive = await sessionService.getActiveTest(chatId);
        assert.strictEqual(stillActive?.attemptId, 'newAttempt', 'Q-11: Saving old pending test must NOT delete newer active test');
      } finally {
        dbService.saveTestToShelf = origSaveShelf;
        await sessionService.deleteActiveTest(chatId);
      }
      pass('Q-08, Q-10 & Q-11: Zero-mistake test clears cache; attempt-scoped shelf save protects active quiz');
    }

    // ─── Q-15: Partial Answered Must Not Say "Benuqson g'alaba" ─────────
    {
      const analysis = coreQuiz.generatePersonalAnalysis('u1', {
        subjectKey: 'tarix',
        sessionQuestions: Array.from({ length: 25 }, (_, i) => ({ question: `Q${i}` })),
        groupScores: {
          u1: { userId: 'u1', name: 'Ali', correct: 1, wrong: 0, totalTimeMs: 1200, mistakes: [] },
        },
      });
      assert.strictEqual(analysis.totalAnswered, 1);
      assert.strictEqual(analysis.totalQuestions, 25);
      assert.ok(!analysis.ghostCoachAdvice.includes("Benuqson g'alaba"), '1/25 answered must NOT claim flawless victory');
      assert.ok(analysis.ghostCoachAdvice.includes('24 ta'), 'Should mention unanswered count');
      pass('Q-15: Ghost Coach distinguishes 1/25 answered from 25/25 flawless victory');
    }

    // ─── Q-17: 30 Long Participant Names Stay Under Telegram 4096 Limit ─
    {
      const scores = {};
      for (let i = 0; i < 30; i++) {
        scores[`u_${i}`] = { userId: `u_${i}`, name: `Talaba_${i}_`.repeat(15), correct: 30 - i, wrong: i, totalTimeMs: 1000 * i };
      }
      await featureFlagService.setFeatureState('FEATURE_TOP3_PODIUM', featureFlagService.STATES.OFF);
      const chatId = -900707;
      await sessionService.setActiveTest(chatId, {
        ...createQuizSessionFields({ segmentStartedAt: Date.now() }),
        chatType: 'group',
        initiatorId: 1,
        subjectKey: 'fizika',
        testId: 1,
        sessionQuestions: [{ question: 'Q', options: ['A', 'B'], correct_index: 0 }],
        qIdx: 1,
        groupScores: scores,
        finished: false,
        status: 'running',
      });
      await coreQuiz.groupTestCache.set(chatId, { scores });
      let sentLen = 0;
      await coreQuiz.finishTest(chatId, {
        sendMessage: async (cid, txt) => { sentLen = txt.length; return { message_id: 1 }; },
        stopPoll: async () => {},
        getMe: async () => ({ username: 'testbot' }),
      });
      assert.ok(sentLen > 0 && sentLen <= 4000, `Expected message length <= 4000, got ${sentLen}`);
      await featureFlagService.setFeatureState('FEATURE_TOP3_PODIUM', featureFlagService.STATES.PUBLIC);
      pass('Q-17: 30 long participant names formatted safely within Telegram message limits');
    }

    // ─── Q-20: Cancel In-Flight AI Adaptive Operation ────────────────────
    {
      const opKey = 900808;
      const opId = quizOpTracker.startOperation(opKey);
      assert.strictEqual(quizOpTracker.isOperationCurrent(opKey, opId), true);
      await resetUserFlows(opKey, null);
      assert.strictEqual(quizOpTracker.isOperationCurrent(opKey, opId), false, 'resetUserFlows must cancel pending op');
      pass('Q-20: resetUserFlows cancels in-flight AI adaptive operations');
    }

    // ─── Q-21: Strict Subject Matching (No undefined === undefined) ──────
    {
      const ugcRecA = { subject: 'Tarix', subjectId: 101, subjectKey: undefined, mistakes: [{ question: 'A' }] };
      const targetB = { subjectId: 202, subjectKey: undefined, title: 'Biologiya', sourceType: 'ugc' };
      assert.strictEqual(matchesSubjectRecord(ugcRecA, targetB), false, 'Different UGC subjects with undefined subjectKey must NOT match');

      const ugcRecNoId = { subject: 'Biologiya', subjectKey: undefined, mistakes: [{ question: 'B' }] };
      const targetNoMatch = { subjectId: 303, subjectKey: undefined, title: 'Fizika', sourceType: 'ugc' };
      assert.strictEqual(matchesSubjectRecord(ugcRecNoId, targetNoMatch), false, 'Unrelated records with undefined keys must NOT match');

      assert.strictEqual(matchesSubjectRecord(ugcRecA, { subjectId: 101, sourceType: 'ugc' }), true, 'Matching subjectId must return true');
      assert.strictEqual(matchesSubjectRecord(
        { subject: 'matematika', subjectKey: 'matematika', sourceType: 'official' },
        { subjectKey: 'matematika', sourceType: 'official' },
      ), true, 'Matching official subjectKey must return true');
      pass('Q-21: matchesSubjectRecord prevents undefined===undefined cross-subject leakage');
    }

    // ─── Q-14: Early-Stopped Marathon Shows Completed Blocks Count ───────
    {
      const chatId = -900909;
      await sessionService.setActiveTest(chatId, {
        ...createQuizSessionFields({ segmentStartedAt: Date.now(), completedBlocksCount: 1 }),
        chatType: 'group',
        initiatorId: 1,
        subjectKey: 'matematika',
        testId: 2,
        isMarathon: true,
        forceStopped: true,
        currentBlockIdx: 1,
        marathonBlocks: [
          { test_id: 1, block_name: '1-Blok', questions: [] },
          { test_id: 2, block_name: '2-Blok', questions: [] },
          { test_id: 3, block_name: '3-Blok', questions: [] },
        ],
        sessionQuestions: [{ question: 'Q', options: ['A', 'B'], correct_index: 0 }],
        qIdx: 0,
        groupScores: {},
        marathonGlobalScores: { 1: { userId: 1, name: 'Ali', correct: 5, wrong: 0, totalTimeMs: 1000, mistakes: [] } },
        finished: false,
        status: 'running',
      });
      let finishText = '';
      await coreQuiz.finishTest(chatId, {
        sendMessage: async (cid, txt) => { finishText = txt; return { message_id: 1 }; },
        stopPoll: async () => {},
        getMe: async () => ({ username: 'testbot' }),
      });
      assert.ok(finishText.includes('1 / 3'), `Expected "1 / 3" blocks in early-stopped marathon, got: ${finishText}`);
      pass('Q-14: Early-stopped marathon reports accurate completed blocks count');
    }

    console.log(`\n🎉 ALL PHASE 1 QUIZ CORRECTNESS TESTS PASSED (${passed} suites)!`);
  } finally {
    for (const [fn, orig] of Object.entries(origRedis)) {
      redisConnection[fn] = orig;
    }
  }
}

runTests().catch((err) => {
  console.error('\n❌ Phase 1 Test Suite Failed:', err);
  process.exit(1);
});
