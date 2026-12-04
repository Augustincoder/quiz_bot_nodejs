'use strict';

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456:benchmark_token';

const fs = require('fs');
const path = require('path');
const timetableIndexer = require('../src/services/edupage/timetableIndexer');
const imageService = require('../src/services/imageService');
const scheduleWatcherService = require('../src/services/scheduleWatcherService');

function toMB(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function captureMemory() {
  const m = process.memoryUsage();
  return {
    rssMB: toMB(m.rss),
    heapUsedMB: toMB(m.heapUsed),
    heapTotalMB: toMB(m.heapTotal),
    externalMB: toMB(m.external),
  };
}

function cloneJson(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * Generates deterministic synthetic mutations covering all 7 diff scenarios
 * from a real group schedule so Rust parity tests can validate every branch.
 */
function buildDiffTestCases(baseSchedule) {
  const cases = [];

  // 1. Identical (no changes)
  cases.push({
    scenario: 'IDENTICAL',
    oldSchedule: baseSchedule,
    newSchedule: cloneJson(baseSchedule),
  });

  // 2. Empty old -> SCHEDULE_FULL_OVERVIEW
  cases.push({
    scenario: 'SCHEDULE_FULL_OVERVIEW',
    oldSchedule: {},
    newSchedule: cloneJson(baseSchedule),
  });

  // Find a day & period with at least 1 lesson
  let targetDay = null;
  let targetPeriod = null;
  let targetLesson = null;
  for (let d = 0; d < 6; d++) {
    if (!baseSchedule[d]) continue;
    const pKeys = Object.keys(baseSchedule[d]).map(Number).sort((a, b) => a - b);
    for (const p of pKeys) {
      if (Array.isArray(baseSchedule[d][p]) && baseSchedule[d][p].length > 0) {
        targetDay = d;
        targetPeriod = p;
        targetLesson = baseSchedule[d][p][0];
        break;
      }
    }
    if (targetDay !== null) break;
  }

  if (targetDay !== null && targetPeriod !== null && targetLesson) {
    // 3. ROOM change
    const roomChanged = cloneJson(baseSchedule);
    roomChanged[targetDay][targetPeriod][0].room = `${targetLesson.room || '101'}-TEST-ROOM`;
    cases.push({ scenario: 'ROOM', oldSchedule: baseSchedule, newSchedule: roomChanged });

    // 4. TEACHER change
    const teacherChanged = cloneJson(baseSchedule);
    teacherChanged[targetDay][targetPeriod][0].teacher = `${targetLesson.teacher || 'Teacher'} TEST`;
    cases.push({ scenario: 'TEACHER', oldSchedule: baseSchedule, newSchedule: teacherChanged });

    // 5. ROOM_AND_TEACHER change
    const bothChanged = cloneJson(baseSchedule);
    bothChanged[targetDay][targetPeriod][0].room = '999-TEST';
    bothChanged[targetDay][targetPeriod][0].teacher = 'Test Teacher X';
    cases.push({ scenario: 'ROOM_AND_TEACHER', oldSchedule: baseSchedule, newSchedule: bothChanged });

    // 6. SUBJECT change (same teacher)
    if (targetLesson.teacher && targetLesson.teacher !== '?') {
      const subjChanged = cloneJson(baseSchedule);
      subjChanged[targetDay][targetPeriod][0].subject = `${targetLesson.subject} (Yangilangan)`;
      cases.push({ scenario: 'SUBJECT', oldSchedule: baseSchedule, newSchedule: subjChanged });
    }

    // 7. LESSON_MOVED (move to an unused slot)
    const moved = cloneJson(baseSchedule);
    const destDay = (targetDay + 1) % 6;
    const destPeriod = targetPeriod === 8 ? 7 : 8;
    if (!moved[destDay]) moved[destDay] = {};
    if (!moved[destDay][destPeriod]) {
      const movedLesson = moved[targetDay][targetPeriod].shift();
      if (moved[targetDay][targetPeriod].length === 0) {
        delete moved[targetDay][targetPeriod];
      }
      moved[destDay][destPeriod] = [movedLesson];
      cases.push({ scenario: 'LESSON_MOVED', oldSchedule: baseSchedule, newSchedule: moved });
    }

    // 8. LESSON_CANCELLED
    const cancelled = cloneJson(baseSchedule);
    cancelled[targetDay][targetPeriod].shift();
    if (cancelled[targetDay][targetPeriod].length === 0) {
      delete cancelled[targetDay][targetPeriod];
    }
    cases.push({ scenario: 'LESSON_CANCELLED', oldSchedule: baseSchedule, newSchedule: cancelled });

    // 9. LESSON_ADDED
    const added = cloneJson(baseSchedule);
    const addDay = 5;
    const addPeriod = 8;
    if (!added[addDay]) added[addDay] = {};
    added[addDay][addPeriod] = [
      ...(added[addDay][addPeriod] || []),
      {
        subject: 'Yangi Sinov Fani (Ma)',
        teacher: 'Prof. Sinov',
        room: '555',
        subgroup: '',
        weekParity: 'all',
      },
    ];
    cases.push({ scenario: 'LESSON_ADDED', oldSchedule: baseSchedule, newSchedule: added });
  }

  return cases;
}

async function main() {
  const cachePath = timetableIndexer.resolveDiskCachePath();
  if (!fs.existsSync(cachePath)) {
    console.error(`❌ Timetable cache not found at ${cachePath}`);
    process.exit(1);
  }

  console.log('📊 Running Baseline Benchmark & Generating Rust Parity Fixtures...\n');
  console.log(`📁 Cache file: ${cachePath} (${toMB(fs.statSync(cachePath).size)} MB)`);

  const memBefore = captureMemory();
  const tRead0 = performance.now();
  const rawContent = fs.readFileSync(cachePath, 'utf8');
  const tParse0 = performance.now();
  const rawJson = JSON.parse(rawContent);
  const tParseEnd = performance.now();

  const tIndex0 = performance.now();
  const db = timetableIndexer.buildIndexedDatabase(rawJson, rawJson._defaultNum || '94');
  const tIndexEnd = performance.now();
  const memAfterIndex = captureMemory();

  const indexStats = {
    readMs: Number((tParse0 - tRead0).toFixed(2)),
    jsonParseMs: Number((tParseEnd - tParse0).toFixed(2)),
    buildIndexedMs: Number((tIndexEnd - tIndex0).toFixed(2)),
    totalLoadAndIndexMs: Number((tIndexEnd - tRead0).toFixed(2)),
    classesCount: db._classCount,
    cardsCount: db._cardCount,
    lessonsCount: db._lessonCount,
    indexedSchedulesCount: db.schedulesByClassId.size,
    memBefore,
    memAfterIndex,
  };

  console.log('⏱️  Indexing Benchmark:');
  console.log(`   - File Read:       ${indexStats.readMs} ms`);
  console.log(`   - JSON.parse:      ${indexStats.jsonParseMs} ms`);
  console.log(`   - buildIndexedDb:  ${indexStats.buildIndexedMs} ms`);
  console.log(`   - Total:           ${indexStats.totalLoadAndIndexMs} ms`);
  console.log(`   - Memory Before:   RSS=${memBefore.rssMB}MB, Heap=${memBefore.heapUsedMB}MB, Ext=${memBefore.externalMB}MB`);
  console.log(`   - Memory After:    RSS=${memAfterIndex.rssMB}MB, Heap=${memAfterIndex.heapUsedMB}MB, Ext=${memAfterIndex.externalMB}MB\n`);

  // Pick 5 real groups (prefer BHA-56/24i if available, plus 4 varied groups)
  const preferred = ['BHA-56/24i', 'BHA-51k/24', 'MMT-20/23', 'MO-900/26'];
  const selectedGroups = [];
  const seenIds = new Set();

  for (const name of preferred) {
    const cid = timetableIndexer.findClassId(db, name);
    if (cid && !seenIds.has(cid) && db.schedulesByClassId.has(cid)) {
      const cls = db.classesById.get(cid);
      selectedGroups.push({ classId: cid, className: cls.name || cls.short || name });
      seenIds.add(cid);
    }
  }

  for (const [cid, sched] of db.schedulesByClassId.entries()) {
    if (selectedGroups.length >= 5) break;
    if (seenIds.has(cid)) continue;
    const cls = db.classesById.get(cid);
    const name = (cls?.name || cls?.short || '').trim();
    if (!name || name.includes('FAKULTET') || name.includes('KURS')) continue;
    if (Object.keys(sched).length >= 3) {
      selectedGroups.push({ classId: cid, className: name });
      seenIds.add(cid);
    }
  }

  // Image benchmark across 3 themes for the 5 real groups
  const themes = ['dark', 'light', 'vibrant'];
  const imageBenchmark = {};
  for (const theme of themes) {
    const times = [];
    const sizesKB = [];
    for (const grp of selectedGroups) {
      const sched = db.schedulesByClassId.get(grp.classId);
      const t0 = performance.now();
      const buf = await imageService.generateScheduleImage(grp.className, sched, theme);
      const dt = performance.now() - t0;
      times.push(dt);
      sizesKB.push(buf.length / 1024);
    }
    const avgMs = times.reduce((a, b) => a + b, 0) / times.length;
    const avgKB = sizesKB.reduce((a, b) => a + b, 0) / sizesKB.length;
    imageBenchmark[theme] = {
      samples: times.length,
      avgMs: Number(avgMs.toFixed(2)),
      minMs: Number(Math.min(...times).toFixed(2)),
      maxMs: Number(Math.max(...times).toFixed(2)),
      avgSizeKB: Number(avgKB.toFixed(2)),
    };
  }
  const memAfterImages = captureMemory();

  console.log('🖼️  Image Generation Benchmark (Sharp 1080p):');
  for (const theme of themes) {
    const b = imageBenchmark[theme];
    console.log(`   - ${theme.padEnd(7)}: avg=${b.avgMs} ms (min=${b.minMs}, max=${b.maxMs}), avgSize=${b.avgSizeKB} KB`);
  }
  console.log(`   - Memory After Images: RSS=${memAfterImages.rssMB}MB, Heap=${memAfterImages.heapUsedMB}MB, Ext=${memAfterImages.externalMB}MB\n`);

  // Build parity fixtures for 5 real groups
  const groupsFixture = selectedGroups.map((grp, idx) => {
    const rawSchedule = db.schedulesByClassId.get(grp.classId);
    const simplifiedSchedule = scheduleWatcherService.getSimplifiedSchedule(rawSchedule);
    const scheduleHash = scheduleWatcherService.computeScheduleHash(simplifiedSchedule, true);
    const buildings = db.buildingsByClassId.get(grp.classId) || [];

    // Include synthetic diff cases for the first group + cross-group diff
    const diffCases = idx === 0 ? buildDiffTestCases(rawSchedule) : [];
    const diffResults = diffCases.map(dc => ({
      scenario: dc.scenario,
      oldSchedule: dc.oldSchedule,
      newSchedule: dc.newSchedule,
      expectedDiffs: scheduleWatcherService.diffGroupSchedules(dc.oldSchedule, dc.newSchedule),
    }));

    return {
      classId: grp.classId,
      className: grp.className,
      buildings,
      rawSchedule,
      simplifiedSchedule,
      scheduleHash,
      diffCases: diffResults,
    };
  });

  // Cross-group diff case (group 0 vs group 1)
  let crossGroupDiff = null;
  if (selectedGroups.length >= 2) {
    const s0 = db.schedulesByClassId.get(selectedGroups[0].classId);
    const s1 = db.schedulesByClassId.get(selectedGroups[1].classId);
    crossGroupDiff = {
      fromGroup: selectedGroups[0].className,
      toGroup: selectedGroups[1].className,
      expectedDiffs: scheduleWatcherService.diffGroupSchedules(s0, s1),
    };
  }

  // Empty rooms matrix snapshot for parity verification
  const emptyRoomsSample = {};
  for (const [slotKey, list] of db.emptyRoomsMatrix.entries()) {
    emptyRoomsSample[slotKey] = list;
  }

  const fixturePath = path.resolve(__dirname, '../tests/fixtures/rust_parity_fixture.json');
  fs.mkdirSync(path.dirname(fixturePath), { recursive: true });
  const fixtureData = {
    generatedAt: new Date().toISOString(),
    defaultNum: db.defaultNum,
    counts: {
      classes: db._classCount,
      cards: db._cardCount,
      lessons: db._lessonCount,
      schedules: db.schedulesByClassId.size,
      emptySlots: db.emptyRoomsMatrix.size,
    },
    baselineBenchmark: {
      indexing: indexStats,
      images: imageBenchmark,
      memAfterImages,
    },
    groups: groupsFixture,
    crossGroupDiff,
    emptyRoomsMatrix: emptyRoomsSample,
  };

  fs.writeFileSync(fixturePath, JSON.stringify(fixtureData, null, 2), 'utf8');
  console.log(`✅ Parity fixture written to: ${fixturePath}`);
  console.log(`   - Groups included: ${groupsFixture.map(g => g.className).join(', ')}`);
  console.log(`   - Diff scenarios: ${groupsFixture[0]?.diffCases?.map(d => d.scenario).join(', ')}`);
}

main().catch((err) => {
  console.error('❌ Benchmark failed:', err);
  process.exit(1);
});
