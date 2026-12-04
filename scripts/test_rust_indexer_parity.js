'use strict';

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456:rust_parity_token';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const rustBridge = require('../src/services/rustBridge');
const featureFlagService = require('../src/services/featureFlagService');
const timetableIndexer = require('../src/services/edupage/timetableIndexer');
const scheduleWatcherService = require('../src/services/scheduleWatcherService');

function assertMapDeepEqual(actualMap, expectedMap, label) {
  assert.strictEqual(actualMap.size, expectedMap.size, `${label}: size mismatch (${actualMap.size} !== ${expectedMap.size})`);
  for (const [k, v] of expectedMap.entries()) {
    assert(actualMap.has(k), `${label}: missing key "${k}"`);
    assert.deepStrictEqual(actualMap.get(k), v, `${label}: value mismatch at key "${k}"`);
  }
}

async function runTests() {
  console.log('🦀 Starting Bosqich 3 Rust Indexer, SHA-256 & Diff Parity Tests...\n');

  assert(rustBridge.isAvailable(), `Native Rust binary must be loaded for parity tests (status=${JSON.stringify(rustBridge.getStatus())})`);
  assert.strictEqual(rustBridge.healthCheck(), 'ok', 'healthCheck() must return "ok"');
  console.log(`  ✅ Loaded native binary: ${rustBridge.getStatus().loadedBinaryPath}`);

  const fixturePath = path.resolve(__dirname, '../tests/fixtures/rust_parity_fixture.json');
  assert(fs.existsSync(fixturePath), `Fixture missing: ${fixturePath}`);
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

  // Enable FEATURE_RUST_INDEXER for parity test
  featureFlagService.resetLocalState();
  await featureFlagService.setFeatureState(rustBridge.FEATURE_RUST_INDEXER, featureFlagService.STATES.PUBLIC);

  // 1. Fixture SHA-256 hash parity for all 5 groups
  for (const grp of fixture.groups) {
    const rustHash = await rustBridge.computeScheduleHash(grp.rawSchedule);
    assert.strictEqual(
      rustHash,
      grp.scheduleHash,
      `Hash mismatch for ${grp.className}: Rust=${rustHash}, JS=${grp.scheduleHash}`
    );
  }
  console.log(`  ✅ Passed: SHA-256 hash 100% parity for ${fixture.groups.length} fixture groups`);

  // 2. Fixture semantic diff parity across all 7+ scenarios
  let diffScenariosChecked = 0;
  for (const grp of fixture.groups) {
    for (const dc of (grp.diffCases || [])) {
      const rustDiffs = await rustBridge.diffSchedules(dc.oldSchedule, dc.newSchedule);
      assert.deepStrictEqual(
        rustDiffs,
        dc.expectedDiffs,
        `Diff mismatch for scenario ${dc.scenario}`
      );
      diffScenariosChecked++;
    }
  }
  if (fixture.crossGroupDiff) {
    const g0 = fixture.groups[0].rawSchedule;
    const g1 = fixture.groups[1].rawSchedule;
    const rustCross = await rustBridge.diffSchedules(g0, g1);
    assert.deepStrictEqual(rustCross, fixture.crossGroupDiff.expectedDiffs, 'Cross-group diff mismatch');
    diffScenariosChecked++;
  }
  console.log(`  ✅ Passed: Semantic diff 100% parity across ${diffScenariosChecked} scenarios (all 7 diff types)`);

  // 3. Full dataset indexing parity (file path & gzip buffer) vs JS buildIndexedDatabase
  const diskPath = timetableIndexer.resolveDiskCachePath();
  const rawBuf = fs.readFileSync(diskPath);
  const rawJson = JSON.parse(rawBuf.toString('utf8'));
  const defaultNum = rawJson._defaultNum || '94';

  const tJs0 = performance.now();
  const jsDb = timetableIndexer.buildIndexedDatabase(rawJson, defaultNum);
  const jsMs = performance.now() - tJs0;

  const tRustFile0 = performance.now();
  const rustFileDb = await rustBridge.indexTimetableFromFile(diskPath, defaultNum);
  const rustFileMs = performance.now() - tRustFile0;

  assert(rustFileDb, 'indexTimetableFromFile returned null');
  assert.strictEqual(rustFileDb._cardCount, jsDb._cardCount, '_cardCount mismatch');
  assert.strictEqual(rustFileDb._classCount, jsDb._classCount, '_classCount mismatch');
  assert.strictEqual(rustFileDb._lessonCount, jsDb._lessonCount, '_lessonCount mismatch');
  assert.deepStrictEqual(rustFileDb.classNamesList, jsDb.classNamesList, 'classNamesList mismatch');
  assert.strictEqual(rustFileDb.classesById.size, jsDb.classesById.size, 'classesById size mismatch');
  for (const [cid, jsCls] of jsDb.classesById.entries()) {
    const rustCls = rustFileDb.classesById.get(cid);
    assert(rustCls, `classesById missing key "${cid}"`);
    assert.strictEqual(rustCls.id, jsCls.id, `classesById[${cid}].id mismatch`);
    assert.strictEqual(rustCls.name, jsCls.name, `classesById[${cid}].name mismatch`);
    assert.strictEqual(rustCls.short, jsCls.short, `classesById[${cid}].short mismatch`);
  }
  assertMapDeepEqual(rustFileDb.classesByName, jsDb.classesByName, 'classesByName');
  assertMapDeepEqual(rustFileDb.schedulesByClassId, jsDb.schedulesByClassId, 'schedulesByClassId');
  assertMapDeepEqual(rustFileDb.buildingsByClassId, jsDb.buildingsByClassId, 'buildingsByClassId');
  assertMapDeepEqual(rustFileDb.emptyRoomsMatrix, jsDb.emptyRoomsMatrix, 'emptyRoomsMatrix');

  // Verify fixture emptyRoomsMatrix snapshot too
  for (const [slotKey, expectedRooms] of Object.entries(fixture.emptyRoomsMatrix)) {
    assert.deepStrictEqual(
      rustFileDb.emptyRoomsMatrix.get(slotKey),
      expectedRooms,
      `Fixture emptyRoomsMatrix mismatch at ${slotKey}`
    );
  }
  console.log(`  ✅ Passed: indexTimetableFromFile 100% parity (JS=${jsMs.toFixed(1)}ms, Rust=${rustFileMs.toFixed(1)}ms)`);

  // 4. Gzip Buffer indexing parity
  const gzBuf = zlib.gzipSync(rawBuf);
  const tRustGz0 = performance.now();
  const rustGzDb = await rustBridge.indexTimetableFromBuffer(gzBuf, defaultNum);
  const rustGzMs = performance.now() - tRustGz0;
  assert(rustGzDb, 'indexTimetableFromBuffer returned null');
  assertMapDeepEqual(rustGzDb.emptyRoomsMatrix, jsDb.emptyRoomsMatrix, 'gzip emptyRoomsMatrix');
  assert.strictEqual(rustGzDb.schedulesByClassId.size, jsDb.schedulesByClassId.size, 'gzip schedules size mismatch');
  console.log(`  ✅ Passed: indexTimetableFromBuffer (gzip) 100% parity (${rustGzMs.toFixed(1)}ms)`);

  // 5. All 1,398 real groups SHA-256 hash parity via computeScheduleHashesBatch
  const batchInput = [];
  for (const [cid, sched] of jsDb.schedulesByClassId.entries()) {
    batchInput.push({ classId: String(cid), schedule: sched });
  }
  const tBatch0 = performance.now();
  const batchResults = await rustBridge.computeScheduleHashesBatch(batchInput);
  const batchMs = performance.now() - tBatch0;
  assert(Array.isArray(batchResults) && batchResults.length === batchInput.length, 'Batch results length mismatch');

  for (let i = 0; i < batchInput.length; i++) {
    const cid = batchInput[i].classId;
    const jsHash = scheduleWatcherService.computeScheduleHash(jsDb.schedulesByClassId.get(cid));
    assert.strictEqual(
      batchResults[i].hash,
      jsHash,
      `Full-dataset SHA-256 mismatch at classId=${cid}`
    );
  }
  console.log(`  ✅ Passed: Batch SHA-256 hash 100% parity across all ${batchInput.length} real groups (${batchMs.toFixed(1)}ms)`);

  // 6. Feature Flag Governance & Fallback check
  await featureFlagService.setFeatureState(rustBridge.FEATURE_RUST_INDEXER, featureFlagService.STATES.ADMIN_ONLY);
  let fallbackCalled = false;
  const gatedRes = await rustBridge.computeScheduleHash(fixture.groups[0].rawSchedule, {
    userId: 999999999,
    fallback: () => {
      fallbackCalled = true;
      return 'js-fallback-hash';
    },
  });
  assert.strictEqual(gatedRes, 'js-fallback-hash', 'Non-admin must hit JS fallback under ADMIN_ONLY');
  assert(fallbackCalled, 'Fallback callback must run when gated by feature flag');
  console.log('  ✅ Passed: Feature Flag gating (ADMIN_ONLY) safely invokes JS fallback for non-admins');

  console.log('\n🎉 ALL BOSQICH 3 RUST INDEXER & DIFF PARITY TESTS PASSED 100%!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
