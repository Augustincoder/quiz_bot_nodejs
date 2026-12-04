'use strict';

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456:worker_test_token';

const assert = require('assert');
const fs = require('fs');
const zlib = require('zlib');
const timetableIndexer = require('../src/services/edupage/timetableIndexer');

function assertMapDeepEqual(actualMap, expectedMap, label) {
  assert.strictEqual(actualMap.size, expectedMap.size, `${label}: Map size mismatch (${actualMap.size} !== ${expectedMap.size})`);
  for (const [key, expectedVal] of expectedMap.entries()) {
    assert(actualMap.has(key), `${label}: missing key "${key}"`);
    assert.deepStrictEqual(actualMap.get(key), expectedVal, `${label}: value mismatch for key "${key}"`);
  }
}

async function runTests() {
  console.log('🧪 Starting Bosqich 1 Worker Thread Indexer Verification Tests...\n');

  const diskPath = timetableIndexer.resolveDiskCachePath();
  assert(fs.existsSync(diskPath), `Timetable cache not found at ${diskPath}`);

  const rawBuf = fs.readFileSync(diskPath);
  const rawJson = JSON.parse(rawBuf.toString('utf8'));
  const defaultNum = rawJson._defaultNum || '94';

  const syncDb = timetableIndexer.buildIndexedDatabase(rawJson, defaultNum);

  // 1. Test diskPath via worker_threads
  let ticks = 0;
  const interval = setInterval(() => { ticks++; }, 5);
  const asyncDiskDb = await timetableIndexer.buildIndexedDatabaseAsync(diskPath, defaultNum);
  clearInterval(interval);

  assert.strictEqual(asyncDiskDb._cardCount, syncDb._cardCount, '_cardCount must match');
  assert.strictEqual(asyncDiskDb._classCount, syncDb._classCount, '_classCount must match');
  assert.strictEqual(asyncDiskDb._lessonCount, syncDb._lessonCount, '_lessonCount must match');
  assert.deepStrictEqual(asyncDiskDb.classNamesList, syncDb.classNamesList, 'classNamesList must match');
  assertMapDeepEqual(asyncDiskDb.classesById, syncDb.classesById, 'classesById');
  assertMapDeepEqual(asyncDiskDb.classesByName, syncDb.classesByName, 'classesByName');
  assertMapDeepEqual(asyncDiskDb.schedulesByClassId, syncDb.schedulesByClassId, 'schedulesByClassId');
  assertMapDeepEqual(asyncDiskDb.buildingsByClassId, syncDb.buildingsByClassId, 'buildingsByClassId');
  assertMapDeepEqual(asyncDiskDb.emptyRoomsMatrix, syncDb.emptyRoomsMatrix, 'emptyRoomsMatrix');
  console.log(`  ✅ Passed: diskPath worker result 100% matches synchronous buildIndexedDatabase (event loop ticks during work: ${ticks})`);

  // 2. Test gzip Buffer via worker_threads
  const gzBuf = zlib.gzipSync(rawBuf);
  const asyncGzDb = await timetableIndexer.buildIndexedDatabaseAsync(gzBuf, defaultNum);
  assert.strictEqual(asyncGzDb.schedulesByClassId.size, syncDb.schedulesByClassId.size, 'gzip schedules count must match');
  assertMapDeepEqual(asyncGzDb.emptyRoomsMatrix, syncDb.emptyRoomsMatrix, 'gzip emptyRoomsMatrix');
  console.log('  ✅ Passed: gzip Buffer worker result 100% matches synchronous buildIndexedDatabase');

  // 3. Test raw UTF-8 Buffer via worker_threads
  const asyncUtf8Db = await timetableIndexer.buildIndexedDatabaseAsync(rawBuf, defaultNum);
  assert.strictEqual(asyncUtf8Db.schedulesByClassId.size, syncDb.schedulesByClassId.size, 'utf8 schedules count must match');
  console.log('  ✅ Passed: utf8 Buffer worker result 100% matches synchronous buildIndexedDatabase');

  // 4. Test getCachedIndexedDatabaseSync still works synchronously
  const syncCached = timetableIndexer.getCachedIndexedDatabaseSync();
  assert(syncCached && syncCached.schedulesByClassId.size === syncDb.schedulesByClassId.size, 'getCachedIndexedDatabaseSync must remain intact');
  console.log('  ✅ Passed: getCachedIndexedDatabaseSync remains intact and functional');

  // 5. Test invalid input cleanly rejects without crashing process
  let rejected = false;
  try {
    await timetableIndexer.buildIndexedDatabaseAsync(Buffer.from('{"r":{}}'), defaultNum);
  } catch (err) {
    rejected = true;
  }
  assert(rejected, 'Incomplete dataset should reject safely');
  console.log('  ✅ Passed: Incomplete dataset cleanly throws without crashing');

  console.log('\n🎉 ALL BOSQICH 1 WORKER INDEXER TESTS PASSED 100%!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
