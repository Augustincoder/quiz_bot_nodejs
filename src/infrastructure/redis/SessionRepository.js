'use strict';

const redisConnection = require('../../services/redisService');
const mutex = require('../../core/mutex');
const logger = require('../../core/logger');

const SESSION_TTL_SEC = 86400;
const MAX_CAS_RETRIES = 5;

const CAS_SESSION_LUA = `
local cur = redis.call('GET', KEYS[1])
if (not cur and ARGV[1] == '') or (cur == ARGV[1]) then
  redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
  return 1
end
return 0
`;

function createEmptySession() {
  return { state: null, data: {}, _v: 0 };
}

function normalizeSession(raw) {
  let parsed = null;
  if (typeof raw === 'string' && raw.length > 0) {
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
  } else if (raw && typeof raw === 'object') {
    parsed = raw;
  }
  if (!parsed || typeof parsed !== 'object') return createEmptySession();
  return {
    ...parsed,
    state: parsed.state ?? null,
    data: parsed.data && typeof parsed.data === 'object' ? { ...parsed.data } : {},
    _v: Number(parsed._v) || 0,
  };
}

function getSessionKey(userId) {
  return `tg_session:${userId}`;
}

/**
 * Reads current session snapshot from Redis without mutating anything.
 */
async function get(userId) {
  if (!userId) return createEmptySession();
  const key = getSessionKey(userId);
  try {
    const raw = await redisConnection.get(key);
    return normalizeSession(raw);
  } catch (err) {
    logger.error('SessionRepository.get failed:', { userId, error: err.message });
    return createEmptySession();
  }
}

/**
 * Authoritative single writer for `tg_session:${userId}` (CON-003).
 * Uses local mutex + Redis Lua CAS with monotonic revision `_v` and bounded retries.
 * If `mutatorFn(session)` returns `false`, the write is skipped cleanly.
 */
async function mutate(userId, mutatorFn, options = {}) {
  if (!userId || typeof mutatorFn !== 'function') return null;
  const key = getSessionKey(userId);
  const ttlSec = options.ttlSec || SESSION_TTL_SEC;

  return mutex.runExclusive(key, async (lockCtx) => {
    const execCas = async () => {
      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
        if (lockCtx?.assertActive) lockCtx.assertActive();
        const raw = await redisConnection.get(key);
        const expectedRaw = raw || '';
        const session = normalizeSession(raw);

        const result = await mutatorFn(session);
        if (result === false) return session;
        if (lockCtx?.assertActive) lockCtx.assertActive();

        const isEmpty = !session.state && (!session.data || Object.keys(session.data).length === 0);
        if (isEmpty && options.deleteIfEmpty) {
          await redisConnection.del(key);
          return createEmptySession();
        }

        session._v = (Number(session._v) || 0) + 1;
        const nextRaw = JSON.stringify(session);

        if (!redisConnection.isDummy && typeof redisConnection.eval === 'function') {
          const ok = Number(await redisConnection.eval(CAS_SESSION_LUA, 1, key, expectedRaw, nextRaw, ttlSec));
          if (ok === 1) return session;
          // CAS conflict with another instance -> retry with fresh state
          continue;
        }
        await redisConnection.set(key, nextRaw, 'EX', ttlSec);
        return session;
      }
      throw new Error(`SessionRepository CAS retry limit exceeded for key: ${key}`);
    };

    if (!redisConnection.isDummy && typeof mutex.runDistributedExclusive === 'function') {
      return await mutex.runDistributedExclusive(redisConnection, key, execCas, 10000);
    }
    return await execCas();
  });
}

/**
 * Atomically patches `session.data` with optional `expectedDraftId` guard to prevent
 * stale background timers/debounces from reviving abandoned drafts (CON-004).
 */
async function patchData(userId, patch, options = {}) {
  if (!userId || !patch || typeof patch !== 'object') {
    return { applied: false, stale: false, session: null };
  }
  const expectedDraftId = options.expectedDraftId || null;
  let stale = false;
  let applied = false;

  const session = await mutate(userId, (sess) => {
    if (expectedDraftId && sess.data?.draftId && sess.data.draftId !== expectedDraftId) {
      stale = true;
      return false;
    }
    sess.data = { ...(sess.data || {}), ...patch };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete sess.data[k];
    }
    applied = true;
    return true;
  }, options);

  return { applied, stale, session };
}

/**
 * Atomically clears `tg_session:${userId}` under session mutex.
 */
async function clear(userId) {
  if (!userId) return;
  const key = getSessionKey(userId);
  return mutex.runExclusive(key, async () => {
    try {
      await redisConnection.del(key);
    } catch (err) {
      logger.error('SessionRepository.clear failed:', { userId, error: err.message });
    }
  });
}

module.exports = {
  SESSION_TTL_SEC,
  CAS_SESSION_LUA,
  createEmptySession,
  normalizeSession,
  get,
  mutate,
  patchData,
  clear,
};
