'use strict';

/**
 * Audit Phase 8 Behavioral Regression Suite
 * Covers: QUE-01..QUE-12
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function run() {
  console.log('🧪 Running Audit Phase 8 Queues & Reliability Regression Suite...\n');
  let passed = 0;

  async function test(name, fn) {
    await fn();
    passed++;
    console.log(`  ✅ [PASS] ${name}`);
  }

  // 1. QUE-03: explicit expiresAt deadline & 5m pre-end-bell cap
  await test('QUE-03: evaluateJobFreshness enforces expiresAt and 5-minute pre-end-bell limit', async () => {
    const { evaluateJobFreshness, JOB_MAX_AGE_MS } = require('../src/jobs/jobFreshness');
    const now = Date.now();
    assert.strictEqual(JOB_MAX_AGE_MS['pre-end-bell'], 5 * 60 * 1000);

    const expiredDeadline = evaluateJobFreshness(
      { name: 'pre-end-bell', timestamp: now - 1000, data: { expiresAt: now - 500 } },
      now
    );
    assert.strictEqual(expiredDeadline.stale, true);
    assert.strictEqual(expiredDeadline.reason, 'business_deadline_expired');

    const oldBell = evaluateJobFreshness(
      { name: 'pre-end-bell', timestamp: now - 6 * 60 * 1000, data: {} },
      now
    );
    assert.strictEqual(oldBell.stale, true);
    assert.strictEqual(oldBell.reason, 'age_expired');

    const freshBell = evaluateJobFreshness(
      { name: 'pre-end-bell', timestamp: now - 60 * 1000, data: { expiresAt: now + 60 * 1000 } },
      now
    );
    assert.strictEqual(freshBell.stale, false);
  });

  // 2. QUE-05 & QUE-06: atomic progress increment & release finished claim on final edit error
  await test('QUE-05 & QUE-06: broadcastProgressService releases finished claim when final edit fails', async () => {
    const bp = require('../src/services/broadcastProgressService');
    bp.clearLocalBroadcastRuns();
    const id = `bc_phase8_${Date.now()}`;
    await bp.initBroadcastRun({
      broadcastId: id,
      adminChatId: 123,
      progressMessageId: 456,
      total: 1,
      startedAt: Date.now() - 1000,
    });

    let editAttempts = 0;
    const failingTelegram = {
      editMessageText: async () => {
        editAttempts++;
        throw new Error('502 Bad Gateway');
      },
    };
    const r1 = await bp.recordBroadcastOutcome(failingTelegram, id, 'sent');
    assert.strictEqual(editAttempts, 1);
    assert.strictEqual(r1.finished, false, 'Failed final edit must release finished claim');

    // Subsequent retry succeeds
    const okTelegram = {
      editMessageText: async () => { editAttempts++; return true; },
    };
    const r2 = await bp.recordBroadcastOutcome(okTelegram, id, 'sent');
    assert.strictEqual(editAttempts, 2, 'Released claim must allow final edit retry');
    assert.strictEqual(r2.finished, true);
    bp.clearLocalBroadcastRuns();
  });

  // 3. QUE-07 & QUE-10: workers verify callback return !== false and account stale broadcast items
  await test('QUE-07 & QUE-10: workers check callback return value and account stale broadcast items', async () => {
    const workersSrc = fs.readFileSync(path.join(__dirname, '../src/jobs/workers.js'), 'utf8');
    assert.ok(workersSrc.includes("if (job.name === 'send-broadcast-item' && job.data?.broadcastId)"), 'QUE-10 stale accounting present');
    assert.ok(workersSrc.includes('if (job.id && ok !== false) await markUserSentInJob'), 'QUE-07 checks return !== false');
  });

  // 4. QUE-11 & QUE-12: createProducerConnection & manual operator pause guard
  await test('QUE-11 & QUE-12: createProducerConnection exists and ensureQueueResumed respects manual pause', async () => {
    const redis = require('../src/services/redisService');
    assert.strictEqual(typeof redis.createProducerConnection, 'function');

    const { ensureQueueResumed, setManualQueuePause, isManualQueuePaused } = require('../src/jobs/queues');
    let resumeCalls = 0;
    const mockQueue = {
      isDummy: false,
      isPaused: async () => true,
      resume: async () => { resumeCalls++; },
      getJobs: async () => [],
    };

    const qName = `phase8_test_q_${Date.now()}`;
    await setManualQueuePause(qName, true, 'maintenance');
    assert.strictEqual(await isManualQueuePaused(qName), true);
    const skipped = await ensureQueueResumed(mockQueue, qName);
    assert.strictEqual(skipped, false, 'Must NOT auto-resume manually paused queue');
    assert.strictEqual(resumeCalls, 0);

    await setManualQueuePause(qName, false);
    const resumed = await ensureQueueResumed(mockQueue, qName);
    assert.strictEqual(resumed, true, 'Must auto-resume once manual pause is cleared');
    assert.strictEqual(resumeCalls, 1);
  });

  // 5. QUE-04 / QUE-09: local timer fallback schedules and cancels cleanly
  await test('QUE-04 & QUE-09: coreQuiz local timer fallback fires and cancels cleanly', async () => {
    const coreQuiz = require('../src/handlers/coreQuiz');
    let fired = false;
    coreQuiz.scheduleLocalQuestionTimer('p8_cancel_chat', 60, () => { fired = true; });
    assert.strictEqual(coreQuiz._localQuestionTimers.has('p8_cancel_chat'), true);
    coreQuiz.clearLocalQuestionTimer('p8_cancel_chat');
    assert.strictEqual(coreQuiz._localQuestionTimers.has('p8_cancel_chat'), false);
    await new Promise((r) => setTimeout(r, 90));
    assert.strictEqual(fired, false, 'Cancelled local timer must not fire');

    let fired2 = false;
    coreQuiz.scheduleLocalQuestionTimer('p8_fire_chat', 100, () => { fired2 = true; });
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(fired2, true, 'Active local fallback timer must fire when Redis unavailable');
  });

  // 6. QUE-01: releaseNotificationLocks rolls back local locks when addBulk fails
  await test('QUE-01: releaseNotificationLocks clears uncommitted notification locks', async () => {
    const dispatcher = require('../src/services/smartScheduleDispatcher');
    const lockKey = `p8_rollback_test_${Date.now()}`;
    const first = await dispatcher.acquireNotificationLock(lockKey, 600);
    assert.strictEqual(first, true, 'First lock acquisition must succeed');
    const second = await dispatcher.acquireNotificationLock(lockKey, 600);
    assert.strictEqual(second, false, 'Duplicate lock while held must fail');
    const released = await dispatcher.releaseNotificationLocks([lockKey]);
    assert.strictEqual(released, 1, 'One lock key must be released');
    const afterRelease = await dispatcher.acquireNotificationLock(lockKey, 600);
    assert.strictEqual(afterRelease, true, 'Re-acquisition after rollback must succeed');
  });

  // 7. QUE-02 & PERF-006: post-delivery note confirmation & group-indexed subscriber map
  await test('QUE-02 & PERF-006: deliverNoteReminder returns outcome counts + indexSubscribersByGroup', async () => {
    const dispatcher = require('../src/services/smartScheduleDispatcher');
    const byGroup = dispatcher.indexSubscribersByGroup([
      { telegram_id: 1, group_name: 'MO-900/26' },
      { telegram_id: 2, group_name: 'mo 900 26' },
      { telegram_id: 3, group_name: 'FI-101/26' },
    ]);
    assert.strictEqual(byGroup.size, 2, 'Equivalent group names must share one bucket');

    const outcome = await dispatcher.deliverNoteReminder(
      { telegram: { sendMessage: async () => ({ message_id: 1 }) } },
      { id: 42, creator_id: 1, subject_name: 'Math', note_text: 'Homework', is_group_shared: false },
      [],
      'Header',
      [1, 2],
      {}
    );
    assert.strictEqual(outcome.total, 2);
    assert.strictEqual(outcome.delivered, 2);
    assert.strictEqual(outcome.failed, 0);

    const workersSrc = fs.readFileSync(path.join(__dirname, '../src/jobs/workers.js'), 'utf8');
    assert.ok(workersSrc.includes('targetStatus'), 'workers.js must confirm note status post-delivery');
    assert.ok(workersSrc.includes('outcome.delivered > 0'), 'workers.js must gate status update on delivery outcome');
  });

  console.log(`\n🎉 ALL PHASE 8 QUEUES & RELIABILITY TESTS PASSED (${passed} suites)!`);
}

run().catch((err) => {
  console.error('\n❌ Phase 8 test failed:', err);
  process.exit(1);
});
