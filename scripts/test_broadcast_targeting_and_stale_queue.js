'use strict';

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456:dummy_test_token';
process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const pg = require('../src/lib/postgres');
const userRepository = require('../src/repositories/userRepository');
const dbService = require('../src/services/dbService');
const adminBroadcast = require('../src/handlers/admin/adminBroadcast');
const broadcastProgressService = require('../src/services/broadcastProgressService');
const edupageService = require('../src/services/edupageService');
const jobFreshness = require('../src/jobs/jobFreshness');
const { ensureQueueResumed, purgeStaleQueuedJobs } = require('../src/jobs/queues');
const { States } = require('../src/core/utils');

console.log('🧪 Running Broadcast Audience Targeting & Stale Queue Scrubber Suite...\n');

let total = 0;
let passed = 0;

async function runTest(name, fn) {
  total++;
  try {
    await fn();
    passed++;
    console.log(`  ✅ [PASS] ${name}`);
  } catch (err) {
    console.error(`  ❌ [FAIL] ${name}:`, err.stack || err.message);
    process.exitCode = 1;
  }
}

async function main() {
  await edupageService.getIndexedDatabase();

  // ════════════════════════════════════════════════════════════════════════
  // Suite 1: Admin Broadcast Audience Filtering & UX
  // ════════════════════════════════════════════════════════════════════════
  console.log('--- Suite 1: Admin Broadcast Audience Filtering & UX ---');

  await runTest('1.1: userRepository.getBroadcastRecipients & getBroadcastAudienceCounts filter all/with_group/without_group/group', async () => {
    const origIsAvail = pg.isPostgresAvailable;
    const origQuery = pg.query;

    const mockRows = [
      { telegram_id: '101', class_name: 'BHA-56/24i' },
      { telegram_id: '102', class_name: 'BHA-56i/24' },
      { telegram_id: '103', class_name: 'MI-15' },
      { telegram_id: '101', class_name: 'BHA-56/24i' }, // duplicate check
    ];

    pg.isPostgresAvailable = () => true;
    pg.query = async (sql) => {
      if (sql.includes('COUNT(*) FILTER')) {
        return { rows: [{ total_all: '10', with_group: '7', without_group: '3' }] };
      }
      if (sql.includes('BTRIM(class_name) = \'\'')) {
        return { rows: [{ telegram_id: '201' }, { telegram_id: '202' }] };
      }
      if (sql.includes('SELECT telegram_id, class_name FROM users')) {
        return { rows: mockRows };
      }
      if (sql.includes('BTRIM(class_name) <> \'\'')) {
        return { rows: [{ telegram_id: '101' }, { telegram_id: '102' }, { telegram_id: '103' }] };
      }
      return { rows: [{ telegram_id: '101' }, { telegram_id: '201' }] };
    };

    try {
      const counts = await userRepository.getBroadcastAudienceCounts();
      assert.deepStrictEqual(counts, { totalAll: 10, withGroup: 7, withoutGroup: 3 });

      const allIds = await dbService.getBroadcastRecipients();
      assert.deepStrictEqual(allIds, ['101', '201']);

      const withGrp = await dbService.getBroadcastRecipients({ mode: 'with_group' });
      assert.deepStrictEqual(withGrp, ['101', '102', '103']);

      const withoutGrp = await dbService.getBroadcastRecipients({ mode: 'without_group' });
      assert.deepStrictEqual(withoutGrp, ['201', '202']);

      const group56 = await dbService.getBroadcastRecipients({ mode: 'group', groupName: '56i' });
      assert.deepStrictEqual(group56, ['101', '102'], 'Canonicalized group filter must match BHA-56/24i & BHA-56i/24 and deduplicate');
    } finally {
      pg.isPostgresAvailable = origIsAvail;
      pg.query = origQuery;
    }
  });

  await runTest('1.2: cbAdminBroadcast renders 4 audience buttons & cbAdminBroadcastAudience transitions cleanly', async () => {
    const origCounts = dbService.getBroadcastAudienceCounts;
    const origRecip = dbService.getBroadcastRecipients;

    dbService.getBroadcastAudienceCounts = async () => ({ totalAll: 100, withGroup: 80, withoutGroup: 20 });
    dbService.getBroadcastRecipients = async ({ mode, groupName }) => {
      if (mode === 'group' && groupName === 'BHA-56/24i') return ['101', '102'];
      return [];
    };

    try {
      let editedText = '';
      let editedKb = null;
      const ctx = {
        from: { id: 1 },
        chat: { id: 1 },
        session: { state: null, data: {} },
        callbackQuery: { data: 'admin_broadcast', message: { message_id: 10 } },
        answerCbQuery: async () => {},
        editMessageText: async (t, opts) => { editedText = t; editedKb = opts?.reply_markup; },
        reply: async (t, opts) => { editedText = t; editedKb = opts?.reply_markup; },
      };

      await adminBroadcast.cbAdminBroadcast(ctx);
      assert.ok(editedText.includes('Xabar kimga yuborilsin'));
      const cbDatas = (editedKb?.inline_keyboard || []).flat().map((b) => b.callback_data);
      assert.ok(cbDatas.includes('admin_bc_aud_all'));
      assert.ok(cbDatas.includes('admin_bc_aud_with_group'));
      assert.ok(cbDatas.includes('admin_bc_aud_without_group'));
      assert.ok(cbDatas.includes('admin_bc_aud_group'));

      // Select "with_group"
      ctx.callbackQuery.data = 'admin_bc_aud_with_group';
      await adminBroadcast.cbAdminBroadcastAudience(ctx);
      assert.strictEqual(ctx.session.state, States.ADMIN_BROADCAST);
      assert.strictEqual(ctx.session.data.broadcast_audience, 'with_group');
      assert.ok(editedText.includes('80 ta'));

      // Select "group" -> enters ADMIN_BROADCAST_GROUP
      ctx.callbackQuery.data = 'admin_bc_aud_group';
      await adminBroadcast.cbAdminBroadcastAudience(ctx);
      assert.strictEqual(ctx.session.state, States.ADMIN_BROADCAST_GROUP);

      // Invalid/empty group keeps ADMIN_BROADCAST_GROUP
      let groupReplies = [];
      const msgCtx = {
        from: { id: 1 },
        chat: { id: 1 },
        session: ctx.session,
        message: { text: 'NONEXISTENT-999' },
        reply: async (t, opts) => { groupReplies.push({ t, opts }); },
      };
      await adminBroadcast.onBroadcastGroupInput(msgCtx);
      assert.strictEqual(msgCtx.session.state, States.ADMIN_BROADCAST_GROUP);
      assert.ok(groupReplies[0].t.includes('topilmadi'));

      // Valid group "56i" resolves to canonical "BHA-56/24i" and sets ADMIN_BROADCAST
      groupReplies = [];
      msgCtx.message.text = '56i';
      await adminBroadcast.onBroadcastGroupInput(msgCtx);
      assert.strictEqual(msgCtx.session.state, States.ADMIN_BROADCAST);
      assert.strictEqual(msgCtx.session.data.broadcast_audience, 'group');
      assert.strictEqual(msgCtx.session.data.broadcast_group, 'BHA-56/24i');
      assert.ok(groupReplies[0].t.includes('2 ta'));
    } finally {
      dbService.getBroadcastAudienceCounts = origCounts;
      dbService.getBroadcastRecipients = origRecip;
    }
  });

  await runTest('1.3: onBroadcastMessage & cbBroadcastConfirm target only selected audience and pass audienceLabel', async () => {
    const origCounts = dbService.getBroadcastAudienceCounts;
    const origRecip = dbService.getBroadcastRecipients;

    let capturedFilter = null;
    dbService.getBroadcastAudienceCounts = async () => ({ totalAll: 50, withGroup: 35, withoutGroup: 15 });
    dbService.getBroadcastRecipients = async (filter) => {
      capturedFilter = filter;
      return ['7001', '7002'];
    };

    try {
      const replies = [];
      const sentMsgs = [];
      const ctx = {
        from: { id: 1 },
        chat: { id: 1 },
        session: { state: States.ADMIN_BROADCAST, data: { broadcast_audience: 'without_group', broadcast_group: null } },
        message: { message_id: 20, text: 'Guruhingizni kiriting!' },
        answerCbQuery: async () => {},
        reply: async (t, opts) => {
          replies.push({ t, opts });
          return { message_id: 55 };
        },
        telegram: {
          sendMessage: async (uid, text) => { sentMsgs.push({ uid, text }); },
          editMessageText: async () => {},
        },
      };

      await adminBroadcast.onBroadcastMessage(ctx);
      assert.strictEqual(ctx.session.state, States.ADMIN_BROADCAST_CONFIRM);
      assert.ok(replies[0].t.includes('Guruhini belgilamaganlar'));
      assert.ok(replies[0].t.includes('15 ta'));

      await adminBroadcast.cbBroadcastConfirm(ctx);
      assert.deepStrictEqual(capturedFilter, { mode: 'without_group', groupName: null });
      assert.strictEqual(sentMsgs.length, 2);
      assert.deepStrictEqual(sentMsgs.map((m) => m.uid), ['7001', '7002']);

      // Check audienceLabel formatting in broadcastProgressService
      const progressText = broadcastProgressService.formatBroadcastProgressText(
        { total: 2, sent: 2, blocked: 0, failed: 0, processed: 2, startedAt: Date.now(), audienceLabel: '❓ Guruhini belgilamaganlar' },
        true
      );
      assert.ok(progressText.includes('Guruhini belgilamaganlar'));
    } finally {
      dbService.getBroadcastAudienceCounts = origCounts;
      dbService.getBroadcastRecipients = origRecip;
    }
  });

  // ════════════════════════════════════════════════════════════════════════
  // Suite 2: Stale BullMQ Job Freshness & Scrubber
  // ════════════════════════════════════════════════════════════════════════
  console.log('\n--- Suite 2: Stale BullMQ Job Freshness & Scrubber ---');

  await runTest('2.1: evaluateJobFreshness drops months-old jobs of every type and expired targetDateIso', () => {
    const now = new Date('2026-12-10T15:00:00+05:00').getTime();
    const twoMonthsAgo = now - 60 * 24 * 60 * 60 * 1000;

    for (const name of [
      'send-schedule',
      'smart-briefing',
      'schedule-change-alert',
      'weather-alert',
      'pre-end-bell',
      'holiday-greeting',
      'note-reminder',
      'send-broadcast-item',
      'batch-broadcast',
      undefined,
    ]) {
      const res = jobFreshness.evaluateJobFreshness(
        { name, timestamp: twoMonthsAgo, data: { className: 'BHA-56/24i' } },
        now
      );
      assert.strictEqual(res.stale, true, `2-month-old ${name || 'unnamed'} job must be stale`);
      assert.strictEqual(res.reason, 'age_expired');
    }

    // Even with fresh timestamp, past targetDateIso must be dropped
    const pastDateRes = jobFreshness.evaluateJobFreshness(
      { name: 'send-schedule', timestamp: now - 60000, data: { targetDateIso: '2026-10-01' } },
      now
    );
    assert.strictEqual(pastDateRes.stale, true);
    assert.strictEqual(pastDateRes.reason, 'target_date_expired');

    // Today & tomorrow targetDateIso with fresh timestamp must pass
    const todayRes = jobFreshness.evaluateJobFreshness(
      { name: 'smart-briefing', timestamp: now - 60000, data: { targetDateIso: '2026-12-10' } },
      now
    );
    assert.strictEqual(todayRes.stale, false);

    const tomorrowRes = jobFreshness.evaluateJobFreshness(
      { name: 'smart-briefing', timestamp: now - 60000, data: { targetDateIso: '2026-12-11' } },
      now
    );
    assert.strictEqual(tomorrowRes.stale, false);

    // Legacy timestamp-less schedule job with wrong dayOfWeek must be dropped
    // 2026-12-10 is Thursday (dayOfWeek = 3)
    const wrongDayRes = jobFreshness.evaluateJobFreshness(
      { name: 'send-schedule', data: { className: 'BHA-56/24i', dayOfWeek: 0, isTomorrow: false } },
      now
    );
    assert.strictEqual(wrongDayRes.stale, true);
    assert.strictEqual(wrongDayRes.reason, 'day_mismatch');
  });

  await runTest('2.2: purgeStaleQueuedJobs removes stale jobs across waiting/paused/delayed/prioritized without skipping', async () => {
    const now = new Date('2026-12-10T15:00:00+05:00').getTime();
    const oldTs = now - 30 * 24 * 60 * 60 * 1000;
    const freshTs = now - 5 * 60 * 1000;

    const buckets = {
      waiting: [
        { id: 'w1', name: 'send-schedule', timestamp: oldTs, data: { targetDateIso: '2026-11-10' } },
        { id: 'w2', name: 'send-schedule', timestamp: freshTs, data: { targetDateIso: '2026-12-10' } },
      ],
      paused: [
        { id: 'p1', name: 'weather-alert', timestamp: oldTs, data: {} },
      ],
      delayed: [
        { id: 'd1', name: 'pre-end-bell', timestamp: now - 20 * 60 * 1000, data: {} },
      ],
      prioritized: [
        { id: 'pr1', name: 'send-schedule', timestamp: oldTs, data: {} },
        { id: 'pr2', name: 'send-schedule', timestamp: oldTs, data: {} },
        { id: 'pr3', name: 'schedule-change-alert', timestamp: freshTs, data: {} },
      ],
    };

    // Attach job.remove() that mutates bucket in-place like real BullMQ
    for (const state of Object.keys(buckets)) {
      for (const job of buckets[state]) {
        job.remove = async () => {
          const idx = buckets[state].indexOf(job);
          if (idx !== -1) buckets[state].splice(idx, 1);
        };
      }
    }

    const mockQueue = {
      isDummy: false,
      getJobs: async (types, start, end) => {
        const list = buckets[types[0]] || [];
        return list.slice(start, end + 1);
      },
    };

    const summary = await purgeStaleQueuedJobs(mockQueue, 'testQueue', { now, batchSize: 2 });
    assert.strictEqual(summary.removed, 5, 'All 5 stale jobs must be removed across all 4 states');
    assert.deepStrictEqual(buckets.waiting.map((j) => j.id), ['w2']);
    assert.deepStrictEqual(buckets.paused, []);
    assert.deepStrictEqual(buckets.delayed, []);
    assert.deepStrictEqual(buckets.prioritized.map((j) => j.id), ['pr3']);
  });

  await runTest('2.3: ensureQueueResumed scrubs stale jobs BEFORE calling resume() and index.js scrubs before initWorkers', async () => {
    const events = [];
    const oldJob = {
      id: 'old1',
      name: 'send-schedule',
      timestamp: Date.now() - 10 * 86400000,
      data: {},
      remove: async () => { events.push('removed'); },
    };
    const mockQueue = {
      isDummy: false,
      isPaused: async () => true,
      getJobs: async (types) => (types[0] === 'prioritized' ? [oldJob] : []),
      resume: async () => { events.push('resumed'); },
    };

    const resumed = await ensureQueueResumed(mockQueue, 'broadcastQueue');
    assert.strictEqual(resumed, true);
    assert.deepStrictEqual(events, ['removed', 'resumed'], 'Stale jobs must be scrubbed before queue.resume()');

    const indexSrc = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
    const purgePos = indexSrc.indexOf('purgeStaleQueuedJobs(broadcastQueue');
    const initWorkersPos = indexSrc.indexOf('_workers = initWorkers(');
    const resumePos = indexSrc.indexOf('await broadcastQueue.resume()');
    assert(purgePos !== -1 && initWorkersPos !== -1 && resumePos !== -1);
    assert(purgePos < initWorkersPos && purgePos < resumePos, 'index.js must purge stale jobs BEFORE initWorkers and resume');
  });

  console.log(`\n========================================`);
  console.log(`Test Results: ${passed}/${total} passed`);
  console.log(`========================================\n`);

  if (passed !== total) {
    process.exit(1);
  }
  console.log('🎉 ALL BROADCAST TARGETING & STALE QUEUE TESTS PASSED!\n');
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch((err) => {
    console.error('Fatal test error:', err);
    process.exit(1);
  });
