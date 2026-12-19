'use strict';

const redisConnection = require('../../services/redisService');
const { TTLMap } = require('../../core/utils');

const SCORE_TTL_SEC = 3600;
const VOTE_TTL_SEC = 600;

// Bounded local fallbacks for offline Redis / unit tests
const localPollVoters = new TTLMap(15 * 60 * 1000, 5000);
const localReadyVoters = new TTLMap(15 * 60 * 1000, 5000);
const localAttemptScores = new TTLMap(60 * 60 * 1000, 1000);

function getAttemptKey(attemptId, chatId) {
  return attemptId ? String(attemptId) : `chat_${chatId}`;
}

function getOrCreateLocalSet(map, key) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  return set;
}

/**
 * Atomically claims a vote for (pollId, userId).
 * Returns true ONLY on the first vote; false on duplicates (BUG-008).
 */
async function claimVote(pollId, userId) {
  const pid = String(pollId);
  const uid = String(userId);
  const localSet = getOrCreateLocalSet(localPollVoters, pid);

  if (typeof redisConnection?.sadd === 'function') {
    try {
      const added = await redisConnection.sadd(`poll_voters:${pid}`, uid);
      if (typeof redisConnection.expire === 'function') {
        redisConnection.expire(`poll_voters:${pid}`, VOTE_TTL_SEC).catch(() => {});
      }
      if (added === 0) return false;
      localSet.add(uid);
      return true;
    } catch {
      // Fall back to local Set if Redis is temporarily unavailable
    }
  }

  if (localSet.has(uid)) return false;
  localSet.add(uid);
  return true;
}

/**
 * Records a ready-participant vote for auto-advance tracking.
 */
async function recordReadyVote(pollId, userId) {
  const pid = String(pollId);
  const uid = String(userId);
  const localSet = getOrCreateLocalSet(localReadyVoters, pid);
  localSet.add(uid);

  if (typeof redisConnection?.sadd === 'function') {
    try {
      await redisConnection.sadd(`poll_ready_voters:${pid}`, uid);
      if (typeof redisConnection.expire === 'function') {
        redisConnection.expire(`poll_ready_voters:${pid}`, VOTE_TTL_SEC).catch(() => {});
      }
    } catch {}
  }
}

async function getVoterCount(pollId) {
  const pid = String(pollId);
  if (typeof redisConnection?.scard === 'function') {
    try {
      const count = await redisConnection.scard(`poll_voters:${pid}`);
      if (typeof count === 'number' && !Number.isNaN(count)) {
        return count;
      }
    } catch {}
  }
  const localSet = localPollVoters.get(pid);
  return localSet ? localSet.size : 0;
}

async function getReadyVoterCount(pollId) {
  const pid = String(pollId);
  if (typeof redisConnection?.scard === 'function') {
    try {
      const count = await redisConnection.scard(`poll_ready_voters:${pid}`);
      if (typeof count === 'number' && !Number.isNaN(count)) {
        return count;
      }
    } catch {}
  }
  const localSet = localReadyVoters.get(pid);
  return localSet ? localSet.size : 0;
}

/**
 * Atomically records a single group quiz answer using Redis Hash/Set/List primitives
 * (avoiding lost updates across multiple Node.js instances during rolling deploys)
 * while maintaining a bounded local copy for zero-downtime fallback (BUG-008).
 */
async function recordGroupAnswer({
  attemptId = null,
  chatId,
  userId,
  userName,
  isCorrect,
  responseTimeMs = 0,
  mistake = null,
}) {
  const attemptKey = getAttemptKey(attemptId, chatId);
  const uId = String(userId);
  const safeName = String(userName || 'Talaba');
  const deltaMs = Math.max(0, Math.round(Number(responseTimeMs) || 0));

  // Always update local fallback map
  let scoresMap = localAttemptScores.get(attemptKey);
  if (!scoresMap) {
    scoresMap = {};
    localAttemptScores.set(attemptKey, scoresMap);
  }
  if (!scoresMap[uId]) {
    scoresMap[uId] = {
      userId: userId,
      name: safeName,
      correct: 0,
      wrong: 0,
      totalTimeMs: 0,
      mistakes: [],
    };
  }
  const entry = scoresMap[uId];
  entry.name = safeName;
  entry.totalTimeMs = (Number(entry.totalTimeMs) || 0) + deltaMs;
  if (isCorrect) {
    entry.correct += 1;
  } else {
    entry.wrong += 1;
    if (mistake) entry.mistakes.push(mistake);
  }

  // Atomic Redis write when client supports Hash/Set operations
  const canUseRedisAtomic =
    typeof redisConnection?.sadd === 'function' &&
    typeof redisConnection?.hset === 'function' &&
    typeof redisConnection?.hincrby === 'function';

  if (canUseRedisAtomic) {
    const participantsKey = `quiz:${attemptKey}:participants`;
    const scoreKey = `quiz:${attemptKey}:score:${uId}`;
    const mistakesKey = `quiz:${attemptKey}:mistakes:${uId}`;
    try {
      await redisConnection.sadd(participantsKey, uId);
      await redisConnection.hset(scoreKey, { userId: uId, name: safeName });
      await redisConnection.hincrby(scoreKey, isCorrect ? 'correct' : 'wrong', 1);
      if (deltaMs > 0) {
        await redisConnection.hincrby(scoreKey, 'totalTimeMs', deltaMs);
      }
      if (typeof redisConnection.expire === 'function') {
        redisConnection.expire(participantsKey, SCORE_TTL_SEC).catch(() => {});
        redisConnection.expire(scoreKey, SCORE_TTL_SEC).catch(() => {});
      }
      if (!isCorrect && mistake && typeof redisConnection.rpush === 'function') {
        await redisConnection.rpush(mistakesKey, JSON.stringify(mistake));
        if (typeof redisConnection.expire === 'function') {
          redisConnection.expire(mistakesKey, SCORE_TTL_SEC).catch(() => {});
        }
      }
    } catch {
      // Local fallback already updated
    }
  }

  return entry;
}

/**
 * Loads reconstructed group scores map from Redis atomic structures when available,
 * falling back cleanly to local store.
 */
async function loadGroupScores({ attemptId = null, chatId }) {
  const attemptKey = getAttemptKey(attemptId, chatId);
  const canReadRedis =
    typeof redisConnection?.smembers === 'function' &&
    typeof redisConnection?.hgetall === 'function';

  if (canReadRedis) {
    try {
      const participantsKey = `quiz:${attemptKey}:participants`;
      const memberIds = await redisConnection.smembers(participantsKey);
      if (Array.isArray(memberIds) && memberIds.length > 0) {
        const result = {};
        for (const uId of memberIds) {
          const raw = await redisConnection.hgetall(`quiz:${attemptKey}:score:${uId}`);
          if (!raw || typeof raw !== 'object') continue;
          let mistakes = [];
          if (typeof redisConnection.lrange === 'function') {
            try {
              const mList = await redisConnection.lrange(`quiz:${attemptKey}:mistakes:${uId}`, 0, -1);
              if (Array.isArray(mList)) {
                mistakes = mList.map((item) => {
                  try { return JSON.parse(item); } catch { return null; }
                }).filter(Boolean);
              }
            } catch {}
          }
          result[uId] = {
            userId: raw.userId || uId,
            name: raw.name || 'Talaba',
            correct: Number(raw.correct) || 0,
            wrong: Number(raw.wrong) || 0,
            totalTimeMs: Number(raw.totalTimeMs) || 0,
            mistakes,
          };
        }
        return result;
      }
    } catch {}
  }

  const local = localAttemptScores.get(attemptKey);
  if (local && typeof local === 'object') {
    return local;
  }
  return null;
}

/**
 * Clears atomic score keys and local caches for a finished/cancelled attempt.
 */
async function clearGroupScores({ attemptId = null, chatId }) {
  const attemptKey = getAttemptKey(attemptId, chatId);
  localAttemptScores.delete(attemptKey);

  if (typeof redisConnection?.smembers === 'function' && typeof redisConnection?.del === 'function') {
    try {
      const participantsKey = `quiz:${attemptKey}:participants`;
      const memberIds = await redisConnection.smembers(participantsKey).catch(() => []);
      const keysToDel = [participantsKey];
      if (Array.isArray(memberIds)) {
        for (const uId of memberIds) {
          keysToDel.push(`quiz:${attemptKey}:score:${uId}`);
          keysToDel.push(`quiz:${attemptKey}:mistakes:${uId}`);
        }
      }
      await redisConnection.del(...keysToDel).catch(() => {});
    } catch {}
  }
}

function sweepGroupScoreCaches() {
  try { localPollVoters.sweep(); } catch {}
  try { localReadyVoters.sweep(); } catch {}
  try { localAttemptScores.sweep(); } catch {}
}

module.exports = {
  claimVote,
  recordReadyVote,
  getVoterCount,
  getReadyVoterCount,
  recordGroupAnswer,
  loadGroupScores,
  clearGroupScores,
  sweepGroupScoreCaches,
};
