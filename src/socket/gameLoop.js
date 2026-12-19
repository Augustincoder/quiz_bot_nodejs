'use strict';

const roomManager = require("./roomManager");
const { isPostgresAvailable, query: pgQuery } = require('../lib/postgres');

function getIoInstance() {
  return require("./index").getIo();
}

async function advanceQuestion(roomCode) {
  const io = getIoInstance();
  const room = await roomManager.getRoom(roomCode);
  if (!room || room.status === 'ended') return;

  // Clear all timers (Bug 38 fix: ensure timers are cleared and nulled)
  if (room.readTimer) { clearTimeout(room.readTimer); room.readTimer = null; }
  if (room.actionTimer) { clearTimeout(room.actionTimer); room.actionTimer = null; }
  if (room.cooldownTimer) { clearTimeout(room.cooldownTimer); room.cooldownTimer = null; }
  if (room.leaderboardTimer) { clearTimeout(room.leaderboardTimer); room.leaderboardTimer = null; }

  // Reset room state for new question
  room.lockedPlayers = new Set();
  room.kahootAnswers = new Map();
  room.leaderboardAcks = new Set();
  room.answeredCount = 0;
  room.transitionedToLeaderboard = false;

  // SOC-03: Unified 0-based currentIndex (initialized to -1 before Q0)
  room.currentIndex = (Number.isInteger(room.currentIndex) ? room.currentIndex : -1) + 1;

  // End of game check
  if (room.currentIndex >= room.questions.length) {
    return handleGameEnd(roomCode, room);
  }

  const qIndex = room.currentIndex;
  const q = room.questions[qIndex];
  if (!q) return;

  // SOC-12: Capture generation UUID & round sequence to neutralize stale timers
  const expectedInstanceId = room.instanceId;
  const roundSeq = (room.roundSeq || 0) + 1;
  room.roundSeq = roundSeq;

  // SOC-04: Snapshot connected participants at round start
  room.roundParticipantIds = new Set();
  if (room.players) {
    for (const [pid, p] of room.players.entries()) {
      if (!p.disconnected) room.roundParticipantIds.add(String(pid));
    }
  }

  room.status = 'reading';
  room.lastActivityAt = Date.now();
  
  // Prepare Kahoot Question
  const subQ = Array.isArray(q.questions) ? q.questions[0] : q;
  const text = subQ.question || q.question || subQ.title || q.title || "";
  let options = subQ.options || q.options;
  if (typeof options === 'string') {
    try { options = JSON.parse(options); } catch {}
  }
  const rawAns = subQ.correct_index ?? q.correct_index ?? subQ.correct_option ?? q.correct_option ?? q.answer ?? "";
  room.currentAnswer = String(rawAns);
  room.currentExplanation = subQ.explanation || q.explanation;
  room.currentPointValue = 10; // Default Kahoot points

  const questionPayload = {
    id: `q_${qIndex}`,
    text,
    points: room.currentPointValue,
    options,
    timeLimit: subQ.time_limit || q.time_limit || 20
  };
  room.currentQuestionPayload = questionPayload;
  
  const readTimerMs = Math.min(text.length * 100, 15000);
  room.phaseDeadlineAt = Date.now() + readTimerMs;
  
  io.to(roomCode).emit('game:question', {
    index: qIndex,
    total: room.questions.length,
    question: questionPayload,
    readTimerMs,
    phaseDeadlineAt: room.phaseDeadlineAt,
    mode: 'kahoot'
  });

  const actionTimeoutMs = Math.max(5, Number(questionPayload.timeLimit) || 20) * 1000;
  room.readTimer = setTimeout(() => {
    const liveRoom = roomManager.rooms.get(roomCode);
    if (!liveRoom || liveRoom.instanceId !== expectedInstanceId || liveRoom.roundSeq !== roundSeq) return;
    liveRoom.readTimer = null;
    liveRoom.status = 'action';
    liveRoom.phaseDeadlineAt = Date.now() + actionTimeoutMs;
    liveRoom.lastActivityAt = Date.now();
    io.to(roomCode).emit('game:phase_action', { index: qIndex, phaseDeadlineAt: liveRoom.phaseDeadlineAt });
    
    // Action timer handles timeout
    liveRoom.actionTimer = setTimeout(() => {
      const activeRoom = roomManager.rooms.get(roomCode);
      if (
        activeRoom &&
        activeRoom.instanceId === expectedInstanceId &&
        activeRoom.roundSeq === roundSeq &&
        activeRoom.status === 'action' &&
        activeRoom.currentIndex === qIndex
      ) {
        showLeaderboard(roomCode, activeRoom);
      }
    }, actionTimeoutMs);
    if (liveRoom.actionTimer.unref) liveRoom.actionTimer.unref();
  }, readTimerMs);
  if (room.readTimer.unref) room.readTimer.unref();
}

function showLeaderboard(roomCode, room) {
  // SOC-05: Idempotent round transition guard prevents double leaderboard/advance
  if (!room || room.status === 'ended' || room.status === 'leaderboard' || room.transitionedToLeaderboard) return;
  room.transitionedToLeaderboard = true;
  room.status = 'leaderboard';
  room.lastActivityAt = Date.now();
  room.phaseDeadlineAt = Date.now() + 8000;

  if (room.actionTimer) { clearTimeout(room.actionTimer); room.actionTimer = null; }
  if (room.readTimer) { clearTimeout(room.readTimer); room.readTimer = null; }
  if (room.leaderboardTimer) { clearTimeout(room.leaderboardTimer); room.leaderboardTimer = null; }

  const expectedInstanceId = room.instanceId;
  const expectedRoundSeq = room.roundSeq;
  const io = getIoInstance();
  const serializedLeaderboard = roomManager.serializePlayers(room).sort((a,b) => b.score - a.score);
  io.to(roomCode).emit('game:leaderboard', { 
    correctAnswer: room.currentAnswer,
    explanation: room.currentExplanation,
    leaderboard: serializedLeaderboard
  });

  // Auto-advance fallback (prevents game freeze if an AFK/disconnected player never sends ack)
  const autoAdvanceTimer = setTimeout(() => {
    const liveRoom = roomManager.rooms.get(roomCode);
    if (!liveRoom || liveRoom.instanceId !== expectedInstanceId || liveRoom.roundSeq !== expectedRoundSeq) return;
    liveRoom.leaderboardTimer = null;
    if (liveRoom.status === 'leaderboard') {
      liveRoom.status = 'advancing';
      advanceQuestion(roomCode).catch(console.error);
    }
  }, 8000);
  if (autoAdvanceTimer.unref) autoAdvanceTimer.unref();
  room.leaderboardTimer = autoAdvanceTimer;
}

async function handleGameEnd(roomCode, room) {
    const io = getIoInstance();
    room.status = 'ended';
    room.endedAt = Date.now();
    room.lastActivityAt = room.endedAt;
    const expectedInstanceId = room.instanceId;
    const finalLeaderboard = roomManager.serializePlayers(room).sort((a,b) => b.score - a.score);
    
    // SOC-11: Single batched SQL upsert via UNNEST instead of N per-player queries
    if (isPostgresAvailable() && finalLeaderboard.length > 0) {
      const userIds = finalLeaderboard.map((p) => String(p.userId));
      const scores = finalLeaderboard.map((p) => Math.max(0, parseInt(p.score, 10) || 0));
      try {
        await pgQuery(`
          INSERT INTO user_profiles (user_id, kahoot_score)
          SELECT u, s FROM UNNEST($1::text[], $2::int[]) AS t(u, s)
          ON CONFLICT (user_id) DO UPDATE SET
            kahoot_score = COALESCE(user_profiles.kahoot_score, 0) + EXCLUDED.kahoot_score
        `, [userIds, scores]);
      } catch (e) {
        console.error('Postgres batch Kahoot stats persist error:', e);
      }
    }

    io.to(roomCode).emit('game:end', { finalLeaderboard, mmrDelta: [] });

    // 5 daqiqadan so'ng yakunlangan xonani xotiradan avtomatik tozalaymiz (SOC-07, SOC-12)
    const endTimer = setTimeout(() => {
      const liveRoom = roomManager.rooms.get(roomCode);
      if (liveRoom && liveRoom.instanceId === expectedInstanceId) {
        roomManager.deleteRoom(roomCode);
      }
    }, 5 * 60 * 1000);
    if (endTimer.unref) endTimer.unref();
    room.endTimer = endTimer;
}

module.exports = { advanceQuestion, showLeaderboard };


