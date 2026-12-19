'use strict';

process.env.NODE_ENV = 'test';
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456789:TEST_TOKEN_PHASE3';

const assert = require('assert');
const redis = require('../src/services/redisService');
const SessionRepository = require('../src/infrastructure/redis/SessionRepository');
const sessionService = require('../src/services/sessionService');
const {
  LOBBY_STATES,
  cbRoomReady,
  cbRoomStart,
  cbRoomCancel,
} = require('../src/handlers/groupQuizLogic');
const questionEditor = require('../src/handlers/testCreation/questionEditor');
const { States, resetUserFlows } = require('../src/core/utils');
const mutex = require('../src/core/mutex');

async function runTests() {
  console.log('🧪 Running Audit Phase 3 Session & Concurrency Regression Suite...\n');
  let passed = 0;
  const pass = (label) => { passed++; console.log(`  ✅ [PASS] ${label}`); };

  const origRedis = {
    get: redis.get,
    set: redis.set,
    del: redis.del,
    eval: redis.eval,
    isDummy: redis.isDummy,
  };

  const kv = new Map();
  redis.isDummy = false;
  redis.get = async (k) => (kv.has(k) ? kv.get(k) : null);
  redis.set = async (k, v) => { kv.set(k, String(v)); return 'OK'; };
  redis.del = async (...keys) => { let c = 0; for (const k of keys) if (kv.delete(k)) c++; return c; };
  redis.eval = async (script, numKeys, key, expectedRaw, nextRaw) => {
    const cur = kv.has(key) ? kv.get(key) : null;
    if ((!cur && expectedRaw === '') || cur === expectedRaw) {
      kv.set(key, String(nextRaw));
      return 1;
    }
    return 0;
  };

  try {
    // ─── CON-003: Concurrent SessionRepository CAS Mutations Preserve Both ─
    {
      const uid = 770001;
      await SessionRepository.clear(uid);
      await Promise.all([
        SessionRepository.mutate(uid, (sess) => {
          sess.state = 'CREATE_QUESTIONS';
          sess.data.botField = 'kept';
          return true;
        }),
        SessionRepository.mutate(uid, (sess) => {
          sess.data.widgetField = 'saved_by_webapp';
          return true;
        }),
        SessionRepository.patchData(uid, { thirdField: 123 }),
      ]);
      const finalSess = await SessionRepository.get(uid);
      assert.strictEqual(finalSess.data.botField, 'kept');
      assert.strictEqual(finalSess.data.widgetField, 'saved_by_webapp');
      assert.strictEqual(finalSess.data.thirdField, 123);
      assert.ok(finalSess._v >= 3, `Expected monotonic revision >= 3, got ${finalSess._v}`);
      await SessionRepository.clear(uid);
      pass('CON-003: Concurrent Bot + WebApp CAS session mutations preserve all updates with monotonic _v');
    }

    // ─── CON-004: Stale Draft Debounce Guard & Cancellation ─────────────
    {
      const uid = 770002;
      await SessionRepository.mutate(uid, (sess) => {
        sess.state = States.CREATE_QUESTIONS;
        sess.data = { draftId: 'draft_old', format: 'text', parse_mode: 'hash', questions: [] };
        return true;
      });

      const patchStale = await SessionRepository.patchData(
        uid,
        { questions: [{ question: 'Stale?' }] },
        { expectedDraftId: 'draft_expired' },
      );
      assert.strictEqual(patchStale.stale, true, 'Mismatched draftId must be rejected as stale');
      assert.strictEqual(patchStale.applied, false);

      // Verify clearUserTextChunks cancels pending debounce timer
      const fakeCtx = {
        from: { id: uid },
        chat: { id: uid },
        message: { text: 'Savol?\n#A\nB' },
        session: { state: States.CREATE_QUESTIONS, data: { draftId: 'draft_old', format: 'text', questions: [] } },
        reply: async () => { throw new Error('Cancelled debounce must never fire'); },
      };
      await questionEditor.onQuestionMessage(fakeCtx);
      assert.strictEqual(questionEditor.userTextChunks.has(uid), true);
      await resetUserFlows(uid, fakeCtx);
      assert.strictEqual(questionEditor.userTextChunks.has(uid), false, 'resetUserFlows must clear pending debounce timer');
      pass('CON-004: Stale draftId rejected and debounce timer cancelled on resetUserFlows');
    }

    // ─── CON-005: Concurrent Lobby Join / Start / Cancel Serialization ──
    {
      const chatId = -770003;
      const room = {
        status: LOBBY_STATES.OPEN,
        initiatorId: 100,
        initiatorName: 'Admin',
        param: 'offt_tarix_1',
        isOfficial: true,
        mode: 'block',
        testData: {
          subject: 'tarix',
          block_name: '1-Blok',
          questions: [{ question: 'Q?', options: ['A', 'B'], correct_index: 0 }],
        },
        readyUsers: { 100: 'Admin', 101: 'Student1' },
      };
      await sessionService.setWaitingRoom(chatId, room);

      let started = false;
      let cancelled = false;
      const baseTg = {
        getChatMember: async () => ({ status: 'administrator' }),
        deleteMessage: async () => {},
        editMessageText: async () => {},
        sendMessage: async () => ({ message_id: 1 }),
      };

      await Promise.all([
        cbRoomReady({
          chat: { id: chatId, type: 'group' },
          from: { id: 102, first_name: 'LateJoiner' },
          callbackQuery: { message: { message_id: 5 } },
          telegram: baseTg,
          answerCbQuery: async () => {},
        }),
        cbRoomCancel({
          chat: { id: chatId, type: 'group' },
          from: { id: 100, first_name: 'Admin' },
          callbackQuery: { message: { message_id: 5 } },
          telegram: baseTg,
          answerCbQuery: async () => {},
          deleteMessage: async () => {},
          reply: async () => { cancelled = true; },
        }),
        cbRoomStart({
          chat: { id: chatId, type: 'group' },
          from: { id: 100, first_name: 'Admin' },
          callbackQuery: { message: { message_id: 5 } },
          telegram: {
            ...baseTg,
            sendMessage: async () => { started = true; return { message_id: 2 }; },
          },
          answerCbQuery: async () => {},
          deleteMessage: async () => {},
          reply: async () => {},
        }),
      ]);

      // Either start won OR cancel won — NEVER both!
      assert.strictEqual(started && cancelled, false, 'CON-005: Lobby must NEVER be both started and cancelled');
      assert.strictEqual(await sessionService.getWaitingRoom(chatId), null, 'Waiting room must be cleared');
      await sessionService.deleteActiveTest(chatId);
      pass('CON-005: Concurrent lobby ready/start/cancel resolves to single deterministic state');
    }

    // ─── CON-001 & CON-002: Mutex Hygiene (No Leaked Locks) ─────────────
    {
      const key = 'poll:-770004';
      const unlock = await mutex.lock(key);
      unlock();
      assert.strictEqual(mutex.size, 0, 'All mutex locks must be released cleanly with zero leaks');
      pass('CON-001 & CON-002: Unified lock keys release cleanly with zero leaks');
    }

    console.log(`\n🎉 ALL PHASE 3 SESSION & CONCURRENCY TESTS PASSED (${passed} suites)!`);
  } finally {
    redis.get = origRedis.get;
    redis.set = origRedis.set;
    redis.del = origRedis.del;
    redis.eval = origRedis.eval;
    redis.isDummy = origRedis.isDummy;
  }
}

runTests().catch((err) => {
  console.error('\n❌ Phase 3 Test Suite Failed:', err);
  process.exit(1);
});
