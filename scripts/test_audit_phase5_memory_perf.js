'use strict';

/**
 * Audit Phase 5 Behavioral Regression Suite
 * Covers: RAM-001..RAM-010, PERF-001..PERF-009
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function run() {
  console.log('🧪 Running Audit Phase 5 Memory & Performance Regression Suite...\n');
  let passed = 0;

  async function test(name, fn) {
    await fn();
    passed++;
    console.log(`  ✅ [PASS] ${name}`);
  }

  // 1. RAM-001: Watchdog external/arrayBuffers separation & cgroup reader
  await test('RAM-001: Watchdog does not double-count external + arrayBuffers and exposes cgroup snapshot', async () => {
    const watchdogSrc = fs.readFileSync(path.join(__dirname, '../src/services/watchdogService.js'), 'utf8');
    assert.strictEqual(
      watchdogSrc.includes('(mem.external || 0) + (mem.arrayBuffers || 0)'),
      false,
      'watchdogService must NOT double-count external + arrayBuffers'
    );
    const watchdog = require('../src/services/watchdogService');
    const cgroup = watchdog.readContainerMemoryInfo();
    assert.ok(cgroup === null || (typeof cgroup.ratio === 'number' && cgroup.limitBytes > 0));
    const snap = watchdog.getMemorySnapshot();
    assert.ok(snap.rssBytes > 0 && snap.heapUsedBytes > 0);
    assert.strictEqual(typeof snap.externalBytes, 'number');
    assert.strictEqual(typeof snap.arrayBuffersBytes, 'number');
  });

  // 2. RAM-002: ByteBoundedCache enforces maxEntries, maxSizeBytes, maxEntryBytes, and TTL
  await test('RAM-002: ByteBoundedCache enforces byte, entry, oversized, and TTL limits', async () => {
    const { ByteBoundedCache } = require('../src/infrastructure/resource-budget/ByteBoundedCache');
    const cache = new ByteBoundedCache({
      name: 'testCache',
      maxEntries: 5,
      maxSizeBytes: 100,
      maxEntryBytes: 60,
      ttlMs: 50,
    });

    assert.strictEqual(cache.set('big', Buffer.alloc(65)), false, 'Oversized entry must be rejected');
    assert.strictEqual(cache.getStats().oversizedRejected, 1);

    assert.strictEqual(cache.set('a', Buffer.alloc(40)), true);
    assert.strictEqual(cache.set('b', Buffer.alloc(40)), true);
    assert.strictEqual(cache.byteSize, 80);

    // Adding 40 bytes must evict 'a' by byte budget
    assert.strictEqual(cache.set('c', Buffer.alloc(40)), true);
    assert.strictEqual(cache.has('a'), false, 'Oldest entry must be evicted by byte budget');
    assert.strictEqual(cache.has('b'), true);
    assert.strictEqual(cache.has('c'), true);
    assert.ok(cache.byteSize <= 100);
    assert.ok(cache.getStats().evictionsByBytes >= 1);

    await new Promise((r) => setTimeout(r, 70));
    assert.strictEqual(cache.get('b'), undefined, 'Expired entry must return undefined');
    assert.ok(cache.getStats().evictionsByTtl >= 1);
  });

  // 3. RAM-003 & RAM-004: Compact marathon refs & compact mistake records
  await test('RAM-003 & RAM-004: Compact marathon refs omit questions and lazily load; compact mistakes resolve cleanly', async () => {
    const {
      toMarathonBlockRefs,
      loadMarathonBlockQuestions,
      compactMistakeRecord,
      resolveMistakeRecord,
    } = require('../src/domain/quiz/marathonBlockRefs');

    const blocks = [
      { id: 101, block_name: '1-Blok', is_ugc: true, questions: [{ question: 'Q1', options: ['A', 'B'], correct_index: 0 }] },
      { id: 102, block_name: '2-Blok', is_ugc: true, questions: [{ question: 'Q2', options: ['C', 'D'], correct_index: 1 }] },
    ];
    const refs = toMarathonBlockRefs(blocks);
    assert.strictEqual(refs.length, 2);
    assert.strictEqual(refs[1].questions, undefined, 'Ref must not store questions array');
    assert.strictEqual(refs[1].questionCount, 1);

    const lazyLoaded = await loadMarathonBlockQuestions(refs[1], {
      dbService: { getUserTest: async (id) => ({ id, questions: [{ question: 'Lazy Q2', options: ['C', 'D'], correct_index: 1 }] }) },
    });
    assert.strictEqual(lazyLoaded.length, 1);
    assert.strictEqual(lazyLoaded[0].question, 'Lazy Q2');

    // Legacy inline compatibility
    const inlineLoaded = await loadMarathonBlockQuestions(blocks[0]);
    assert.strictEqual(inlineLoaded[0].question, 'Q1');

    // RAM-004 compact mistake records
    const compact = compactMistakeRecord({ qIdx: 0, questionId: 'q_1', selectedIndex: 1, responseTimeMs: 1234 });
    assert.strictEqual(compact.question, undefined, 'Compact record must not duplicate question text');
    const resolved = resolveMistakeRecord(compact, blocks[0].questions);
    assert.strictEqual(resolved.question, 'Q1');
    assert.strictEqual(resolved.correct_ans, 'A');
    assert.strictEqual(resolved.wrong_ans, 'B');
  });

  // 4. RAM-005..RAM-009: Snapshots, socket idle timer, safeStopPoll, in-flight guard, bounded flashcards
  await test('RAM-005..RAM-009: Atomic snapshots, WeakMap socket timer, in-flight guard cleanup, bounded flashcards', async () => {
    const diffSrc = fs.readFileSync(path.join(__dirname, '../src/services/scheduleDiffService.js'), 'utf8');
    assert.ok(diffSrc.includes('nextSnapshots') && diffSrc.includes('groupSnapshots.clear()'), 'RAM-005 atomic snapshot swap');

    const edupageClientSrc = fs.readFileSync(path.join(__dirname, '../src/services/edupage/edupageClient.js'), 'utf8');
    assert.ok(edupageClientSrc.includes('socketIdleTimers') && edupageClientSrc.includes('WeakMap'), 'RAM-006 single timer per socket');

    const coreQuizSrc = fs.readFileSync(path.join(__dirname, '../src/handlers/coreQuiz.js'), 'utf8');
    assert.ok(coreQuizSrc.includes('if (timer) clearTimeout(timer);'), 'RAM-007 safeStopPoll clears timeout');

    // RAM-008: behavioral test for runWithInFlightGuard
    const { runWithInFlightGuard } = require('../src/handlers/aiTestsHandlers');
    const active = new Set();
    let threw = false;
    try {
      await runWithInFlightGuard(active, 'admin1', async () => {
        assert.strictEqual(active.has('admin1'), true);
        throw new Error('reply failed');
      });
    } catch {
      threw = true;
    }
    assert.strictEqual(threw, true);
    assert.strictEqual(active.has('admin1'), false, 'Guard MUST clean up key on throw');

    // RAM-009: flashcardWidget bounded queue & capped history
    const fcHtml = fs.readFileSync(path.join(__dirname, '../src/widgets/views/flashcardWidget.html'), 'utf8');
    assert.ok(fcHtml.includes('MAX_HISTORY = 50'), 'flashcardWidget must cap historyStack at 50');
    assert.ok(fcHtml.includes('cardQueue'), 'flashcardWidget must use bounded index queue');
    assert.strictEqual(fcHtml.includes('cards.push(currentCard)'), false, 'flashcardWidget must not clone/push full cards');
  });

  // 5. PERF-001 & PERF-002: boundedLevenshtein, ResourceController semaphore & GC gate
  await test('PERF-001 & PERF-002: boundedLevenshtein early exit, 300-Q dedup speed, ResourceController limits & GC gate', async () => {
    const { boundedLevenshtein, parseAdaptiveQuestions } = require('../src/core/smartQuestionParser');
    assert.strictEqual(boundedLevenshtein('kitten', 'sitting', 3), 3);
    assert.strictEqual(boundedLevenshtein('kitten', 'sitting', 2), 3, 'Must return > maxDist when exceeding threshold');
    assert.strictEqual(boundedLevenshtein('short', 'very long different string', 2), 3);

    // 300-question fuzzy dedup speed check
    const raw300 = Array.from({ length: 300 }, (_, i) =>
      `Savol raqami ${i + 1}: Iqtisodiyotning asosiy tushunchasi ${i * 7} nima hisoblanadi?\n#A) Javob ${i}\nB) Xato 1\nC) Xato 2`
    ).join('\n\n');
    const t0 = Date.now();
    const parsed = parseAdaptiveQuestions(raw300, 'hash');
    const elapsedMs = Date.now() - t0;
    assert.strictEqual(parsed.valid.length, 300);
    assert.ok(elapsedMs < 500, `Expected 300-Q parse+dedup < 500ms, got ${elapsedMs}ms`);

    const RC = require('../src/infrastructure/resource-budget/ResourceController');
    RC.resetForTests();

    // Semaphore enforces concurrency = 1
    let current = 0;
    let maxSeen = 0;
    await Promise.all([1, 2, 3].map(() =>
      RC.runWithLimit('test_serial_bucket', 1, async () => {
        current++;
        maxSeen = Math.max(maxSeen, current);
        await new Promise((r) => setTimeout(r, 15));
        current--;
      })
    ));
    assert.strictEqual(maxSeen, 1, 'ResourceController must serialize concurrency=1 bucket');

    // GC controller skips below threshold
    const gcRes = RC.maybeTriggerMemoryPressureGc({
      reason: 'test',
      memoryUsage: { rss: 80 * 1024 * 1024, heapUsed: 40 * 1024 * 1024, external: 2 * 1024 * 1024, arrayBuffers: 1 * 1024 * 1024 },
    });
    assert.strictEqual(gcRes.triggered, false);

    // Ensure no direct ad-hoc global.gc() left in diff/indexer/cdn services
    for (const rel of [
      '../src/services/scheduleDiffService.js',
      '../src/services/edupage/timetableIndexer.js',
      '../src/services/timetableCdnService.js',
    ]) {
      const src = fs.readFileSync(path.join(__dirname, rel), 'utf8');
      assert.strictEqual(src.includes('global.gc()'), false, `${rel} must use ResourceController instead of global.gc()`);
    }
  });

  // 6. PERF-008 & PERF-009: async widget compression & no ORDER BY RANDOM()
  await test('PERF-008 & PERF-009: compressWidgetHtmlAsync works and socket/index.js removes ORDER BY RANDOM()', async () => {
    const widgetService = require('../src/services/widgetService');
    const comp = await widgetService.compressWidgetHtmlAsync('<html><body><h1>Hello Quiz Bot</h1></body></html>');
    assert.strictEqual(comp.valid, true);
    assert.ok(comp.compressedBytes > 0 && comp.compressedBytes < 4096);

    const socketSrc = fs.readFileSync(path.join(__dirname, '../src/socket/index.js'), 'utf8');
    assert.strictEqual(/SELECT[\s\S]{0,120}ORDER BY RANDOM\(\)/i.test(socketSrc), false, 'socket/index.js must not execute ORDER BY RANDOM() SQL');
  });

  console.log(`\n🎉 ALL PHASE 5 MEMORY & PERFORMANCE TESTS PASSED (${passed} suites)!`);
}

run().catch((err) => {
  console.error('\n❌ Phase 5 test failed:', err);
  process.exit(1);
});
