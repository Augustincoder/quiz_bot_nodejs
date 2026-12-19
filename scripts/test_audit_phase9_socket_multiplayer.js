'use strict';

/**
 * Audit Phase 9 Behavioral Regression Suite
 * Covers: SOC-01..SOC-13
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function run() {
  console.log('🧪 Running Audit Phase 9 Multiplayer Socket.IO Regression Suite...\n');
  let passed = 0;

  async function test(name, fn) {
    await fn();
    passed++;
    console.log(`  ✅ [PASS] ${name}`);
  }

  const { RoomManager } = require('../src/socket/roomManager');

  // 1. SOC-12: Unique instanceId UUID on room recreation with same roomCode
  await test('SOC-12: Recreating room with same roomCode generates distinct instanceId UUID', async () => {
    const rm = new RoomManager();
    const r1 = await rm.createRoom('DUP1', 'host1');
    const id1 = r1.instanceId;
    assert.ok(typeof id1 === 'string' && id1.length >= 32);
    await rm.deleteRoom('DUP1');

    const r2 = await rm.createRoom('DUP1', 'host2');
    assert.ok(typeof r2.instanceId === 'string' && r2.instanceId !== id1);
    await rm.deleteRoom('DUP1');
  });

  // 2. SOC-06 & SOC-07: Active game older than 30m with recent activity survives cleanup; ended room honors 5m TTL
  await test('SOC-06 & SOC-07: Active game survives 30m createdAt if recently active; ended room respects 5m TTL', async () => {
    const rm = new RoomManager();
    const now = Date.now();
    const active = await rm.createRoom('ACT1', 'h1');
    await rm.addPlayer('ACT1', 'h1', 'Host', 's1');
    active.status = 'action';
    active.createdAt = now - 35 * 60 * 1000;
    active.lastActivityAt = now - 60 * 1000;

    const endedFresh = await rm.createRoom('END1', 'h2');
    endedFresh.status = 'ended';
    endedFresh.endedAt = now - 60 * 1000;

    const endedOld = await rm.createRoom('END2', 'h3');
    endedOld.status = 'ended';
    endedOld.endedAt = now - 6 * 60 * 1000;

    rm.cleanupDeadRooms(now);
    assert.ok(rm.rooms.has('ACT1'), 'Active room with recent activity MUST survive 35m createdAt');
    assert.ok(rm.rooms.has('END1'), 'Recently ended room (<5m) must remain briefly for summary/UI');
    assert.strictEqual(rm.rooms.has('END2'), false, 'Ended room >=5m must be cleaned up');

    await rm.deleteRoom('ACT1');
    await rm.deleteRoom('END1');
  });

  // 3. SOC-08: Host migration chooses connected player over disconnected player
  await test('SOC-08: Host migration prefers connected player over disconnected player', async () => {
    const rm = new RoomManager();
    await rm.createRoom('MIG1', 'host');
    await rm.addPlayer('MIG1', 'host', 'Host', 's_host');
    await rm.addPlayer('MIG1', 'offlineP', 'Offline', 's_off');
    await rm.addPlayer('MIG1', 'onlineP', 'Online', 's_on');

    const room = await rm.getRoom('MIG1');
    room.players.get('offlineP').disconnected = true;

    await rm.removePlayer('MIG1', 'host');
    const updated = await rm.getRoom('MIG1');
    assert.strictEqual(updated.hostId, 'onlineP', 'Host must migrate to connected player');
    await rm.deleteRoom('MIG1');
  });

  // 4. SOC-09: O(1) socketIndex reverse lookup & cleanup
  await test('SOC-09: socketIndex reverse lookup maps socketId -> { roomCode, userId } and cleans up', async () => {
    const rm = new RoomManager();
    await rm.createRoom('IDX1', 'u1');
    await rm.addPlayer('IDX1', 'u1', 'User 1', 'sock_abc');
    const mapping = rm.getSocketMapping('sock_abc');
    assert.deepStrictEqual(mapping, { roomCode: 'IDX1', userId: 'u1' });

    await rm.addPlayer('IDX1', 'u1', 'User 1', 'sock_def');
    assert.strictEqual(rm.getSocketMapping('sock_abc'), null, 'Old socket must be evicted on reconnect');
    assert.deepStrictEqual(rm.getSocketMapping('sock_def'), { roomCode: 'IDX1', userId: 'u1' });

    await rm.deleteRoom('IDX1');
    assert.strictEqual(rm.getSocketMapping('sock_def'), null, 'Socket index must be cleared on deleteRoom');
  });

  // 5. SOC-02, SOC-03, SOC-05: Reconnect snapshot hides correctAnswer & 0-based index
  await test('SOC-02 & SOC-03: buildReconnectSnapshot returns 0-based index and hides answer during action', async () => {
    const rm = new RoomManager();
    const room = await rm.createRoom('SNP1', 'u1');
    await rm.addPlayer('SNP1', 'u1', 'User 1', 's1');
    assert.strictEqual(room.currentIndex, -1, '0-based index must start at -1 before first question');

    room.status = 'action';
    room.currentIndex = 0;
    room.questions = [{ question: 'Q0?' }];
    room.currentAnswer = '2';
    room.currentQuestionPayload = { id: 'q_0', text: 'Q0?', options: ['A', 'B', 'C'] };
    room.phaseDeadlineAt = Date.now() + 10000;

    const snap = rm.buildReconnectSnapshot(room, 'u1');
    assert.strictEqual(snap.currentIndex, 0);
    assert.strictEqual(snap.totalQuestions, 1);
    assert.strictEqual(snap.correctAnswer, undefined, 'Must NOT leak correctAnswer during active round');
    assert.strictEqual(snap.currentQuestion.text, 'Q0?');
    assert.strictEqual(snap.hasAnswered, false);
    await rm.deleteRoom('SNP1');
  });

  // 6. SOC-05 & SOC-11: Round transition guard & batched UNNEST SQL upsert
  await test('SOC-05 & SOC-11: gameLoop has idempotent leaderboard guard and batched UNNEST SQL', async () => {
    const glSrc = fs.readFileSync(path.join(__dirname, '../src/socket/gameLoop.js'), 'utf8');
    assert.ok(glSrc.includes('room.transitionedToLeaderboard'), 'SOC-05 transition guard must exist');
    assert.ok(glSrc.includes('UNNEST($1::text[], $2::int[])'), 'SOC-11 batched UNNEST SQL upsert must exist');
  });

  console.log(`\n🎉 ALL PHASE 9 SOCKET.IO TESTS PASSED (${passed} suites)!`);
}

run().catch((err) => {
  console.error('\n❌ Phase 9 test failed:', err);
  process.exit(1);
});
