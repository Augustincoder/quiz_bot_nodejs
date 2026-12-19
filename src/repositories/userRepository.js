'use strict';

/**
 * User Repository
 * Handles all user profile, statistics, ranking, ban/block, and preferences persistence.
 */

const crypto = require('crypto');
function getPg() {
  return require('../lib/postgres');
}
const pgQuery = (sql, params) => getPg().query(sql, params);
const withTransaction = (fn) => getPg().withTransaction(fn);
const isPostgresAvailable = () => getPg().isPostgresAvailable();
const { TTLMap } = require('../core/utils');
const redis = require('../services/redisService');
const logger = require('../core/logger');
const { recordDbError, clearDbError } = require('./dbHelper');

const STATS_FETCH_STATUS = Object.freeze({
  SUCCESS: 'Success',
  NOT_FOUND: 'NotFound',
  UNAVAILABLE: 'Unavailable',
});

const STATS_PERSIST_OUTCOME = Object.freeze({
  COMMITTED: 'COMMITTED',
  PENDING: 'PENDING',
  FAILED: 'FAILED',
  DUPLICATE: 'DUPLICATE',
});

const STATS_OUTBOX_KEY = 'stats:retry_outbox';

// Bounded in-memory caches (24-hour TTL, max 5,000 users)
const localUserClasses = new TTLMap(24 * 60 * 60 * 1000, 5000);
const localUserThemes = new TTLMap(24 * 60 * 60 * 1000, 5000);
const userBannedL1Cache = new TTLMap(30 * 1000, 2000);
const localBlockedUsers = new TTLMap(7 * 24 * 60 * 60 * 1000, 2000);

// In-memory per-user update serialization queue to prevent lost updates on concurrent completions
const userStatsQueues = new Map();

let _botStatusColumnsAvailable = true;
let _userRepoInitialized = false;

const BLOCKED_STATUS_REASONS = new Set(['blocked', 'deactivated', 'chat_not_found']);

async function init() {
  if (_userRepoInitialized) return true;
  if (isPostgresAvailable()) {
    try {
      await pgQuery(`
        ALTER TABLE public.users ADD COLUMN IF NOT EXISTS bot_blocked BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE public.users ADD COLUMN IF NOT EXISTS bot_status TEXT NOT NULL DEFAULT 'active';
        ALTER TABLE public.users ADD COLUMN IF NOT EXISTS bot_status_updated_at TIMESTAMPTZ;
        CREATE INDEX IF NOT EXISTS idx_users_bot_blocked ON public.users (bot_blocked) WHERE bot_blocked = TRUE;
      `);
      _botStatusColumnsAvailable = true;
    } catch (err) {
      logger.debug('userRepository.init DDL skipped', { error: err.message });
    }
  }
  _userRepoInitialized = true;
  return true;
}

function formatBotStatusMeta(state) {
  switch (state) {
    case 'banned':
      return { state: 'banned', label: '⛔ Ban qilingan (Admin)', shortLabel: '⛔ Ban', badge: '⛔' };
    case 'blocked':
      return { state: 'blocked', label: '🚫 Botni bloklagan', shortLabel: '🚫 Bloklagan', badge: '🚫' };
    case 'deactivated':
      return { state: 'deactivated', label: '💀 Akkaunt o‘chirilgan', shortLabel: '💀 O‘chirilgan', badge: '💀' };
    case 'chat_not_found':
      return { state: 'chat_not_found', label: '❓ Chat topilmadi', shortLabel: '❓ Chat yo‘q', badge: '❓' };
    default:
      return { state: 'active', label: '✅ Faol (bot bilan aloqada)', shortLabel: '✅ Faol', badge: '✅' };
  }
}

function sweepUserCaches() {
  try {
    localUserClasses.sweep();
    localUserThemes.sweep();
    userBannedL1Cache.sweep();
    localBlockedUsers.sweep();
  } catch {}
}

function buildEmptyStatsRecord(uid, status) {
  const isUnavailable = status === STATS_FETCH_STATUS.UNAVAILABLE;
  const isNotFound = status === STATS_FETCH_STATUS.NOT_FOUND;
  return {
    user_id: uid,
    tests_completed: 0,
    total_correct: 0,
    total_wrong: 0,
    history: [],
    shelf: {},
    _status: status,
    _notFound: isNotFound,
    _unavailable: isUnavailable,
    _fetchFailed: isUnavailable,
  };
}

function stripInternalStatsFlags(statsObj) {
  if (!statsObj || typeof statsObj !== 'object') return statsObj;
  const clean = { ...statsObj };
  delete clean._status;
  delete clean._notFound;
  delete clean._unavailable;
  delete clean._fetchFailed;
  return clean;
}

/**
 * Fetches user statistics with explicit tri-state discrimination:
 * - Success: Found in Redis cache or PostgreSQL
 * - NotFound: PostgreSQL reachable and confirmed user has no stats row yet
 * - Unavailable: Redis miss AND PostgreSQL offline, circuit-broken, or errored
 */
async function getUserStatsResult(userId) {
  const uid = String(userId);
  const cacheKey = `cache:user_stats:${uid}`;
  try {
    // DB-11: Isolate Redis read error so PostgreSQL fallback always runs
    if (redis && typeof redis.get === 'function') {
      try {
        const cached = await redis.get(cacheKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (parsed && !parsed._unavailable && !parsed._fetchFailed) {
            return {
              status: STATS_FETCH_STATUS.SUCCESS,
              data: {
                ...parsed,
                history: Array.isArray(parsed.history) ? parsed.history : [],
                shelf: parsed.shelf || {},
                _status: STATS_FETCH_STATUS.SUCCESS,
                _notFound: false,
                _unavailable: false,
                _fetchFailed: false,
              },
            };
          }
        }
      } catch (redisErr) {
        logger.warn('getUserStats Redis read failed, falling back to PG', { userId: uid, error: redisErr.message });
      }
    }

    if (isPostgresAvailable()) {
      try {
        const res = await pgQuery('SELECT * FROM user_stats WHERE user_id = $1 LIMIT 1', [uid]);
        clearDbError();
        if (res.rows.length > 0) {
          const data = res.rows[0];
          if (typeof data.history === 'string') {
            try { data.history = JSON.parse(data.history); } catch { data.history = []; }
          }
          if (typeof data.shelf === 'string') {
            try { data.shelf = JSON.parse(data.shelf); } catch { data.shelf = {}; }
          }
          if (!Array.isArray(data.history)) data.history = [];
          if (!data.shelf) data.shelf = {};
          if (redis && typeof redis.set === 'function') {
            await redis.set(cacheKey, JSON.stringify(data), 'EX', 86400).catch(() => {});
          }
          return {
            status: STATS_FETCH_STATUS.SUCCESS,
            data: {
              ...data,
              _status: STATS_FETCH_STATUS.SUCCESS,
              _notFound: false,
              _unavailable: false,
              _fetchFailed: false,
            },
          };
        }
        return { status: STATS_FETCH_STATUS.NOT_FOUND, data: null };
      } catch (pgErr) {
        logger.error('getUserStats pg error:', { userId: uid, error: pgErr.message });
        recordDbError(pgErr);
        return { status: STATS_FETCH_STATUS.UNAVAILABLE, data: null };
      }
    }

    logger.warn('getUserStats: PostgreSQL unavailable and Redis cache missed', { userId: uid });
    return { status: STATS_FETCH_STATUS.UNAVAILABLE, data: null };
  } catch (err) {
    logger.error('getUserStats error:', { userId: uid, error: err.message });
    recordDbError(err);
    return { status: STATS_FETCH_STATUS.UNAVAILABLE, data: null };
  }
}

async function getUserStats(userId) {
  const uid = String(userId);
  const { status, data } = await getUserStatsResult(uid);
  if (status === STATS_FETCH_STATUS.SUCCESS && data) {
    return data;
  }
  return buildEmptyStatsRecord(uid, status);
}

async function getUsersStatsSummaryByIds(userIds) {
  if (!Array.isArray(userIds) || userIds.length === 0) return new Map();
  const stringIds = userIds.map(id => String(id));
  const resultMap = new Map();

  const missingIds = [];
  await Promise.all(
    stringIds.map(async (uid) => {
      try {
        if (redis) {
          const cached = await redis.get(`cache:user_stats:${uid}`) || await redis.get(`cache:user_stats_summary:${uid}`);
          if (cached) {
            const parsed = JSON.parse(cached);
            resultMap.set(uid, {
              user_id: uid,
              tests_completed: parsed.tests_completed || 0,
              total_correct: parsed.total_correct || 0,
              total_wrong: parsed.total_wrong || 0,
              history: parsed.history || [],
            });
            return;
          }
        }
      } catch {}
      missingIds.push(uid);
    })
  );

  let summaryFetchUnavailable = false;
  if (missingIds.length > 0) {
    if (isPostgresAvailable()) {
      try {
        // DB-12: Fetch only latest history entry for summary views to minimize RAM & wire payload
        let res;
        try {
          res = await pgQuery(
            `SELECT user_id, tests_completed, total_correct, total_wrong,
               CASE
                 WHEN history IS NOT NULL AND history::text != '' AND history::text != 'null'
                      AND jsonb_typeof(history::jsonb) = 'array' AND jsonb_array_length(history::jsonb) > 0
                 THEN jsonb_build_array(history::jsonb->0)
                 ELSE '[]'::jsonb
               END AS history
             FROM user_stats WHERE user_id = ANY($1)`,
            [missingIds]
          );
        } catch {
          res = await pgQuery(
            'SELECT user_id, tests_completed, total_correct, total_wrong, history FROM user_stats WHERE user_id = ANY($1)',
            [missingIds]
          );
        }
        clearDbError();
        for (const row of res.rows) {
          let history = row.history;
          if (typeof history === 'string') {
            try { history = JSON.parse(history); } catch { history = []; }
          }
          resultMap.set(String(row.user_id), {
            user_id: String(row.user_id),
            tests_completed: row.tests_completed || 0,
            total_correct: row.total_correct || 0,
            total_wrong: row.total_wrong || 0,
            history: Array.isArray(history) ? history : [],
            _status: STATS_FETCH_STATUS.SUCCESS,
          });
          if (redis) {
            redis.set(`cache:user_stats_summary:${row.user_id}`, JSON.stringify(row), 'EX', 300).catch(() => {});
          }
        }
      } catch (pgErr) {
        summaryFetchUnavailable = true;
        logger.error('getUsersStatsSummaryByIds pg error:', { error: pgErr.message, missingIds });
      }
    } else {
      summaryFetchUnavailable = true;
    }
  }

  for (const uid of stringIds) {
    if (!resultMap.has(uid)) {
      resultMap.set(uid, {
        user_id: uid,
        tests_completed: 0,
        total_correct: 0,
        total_wrong: 0,
        history: [],
        _status: summaryFetchUnavailable ? STATS_FETCH_STATUS.UNAVAILABLE : STATS_FETCH_STATUS.NOT_FOUND,
        _unavailable: summaryFetchUnavailable,
      });
    }
  }

  return resultMap;
}

async function updateUserStats(userId, correct, wrong, subjectKey, testId, mistakes, options = {}) {
  const uid = String(userId);
  const prevPromise = userStatsQueues.get(uid) || Promise.resolve();
  const explicitEventId = options?.eventId ? String(options.eventId) : null;
  const eventId = explicitEventId || crypto.randomUUID();
  const incCorrect = Number(correct) || 0;
  const incWrong = Number(wrong) || 0;

  const currentPromise = (async () => {
    try {
      await prevPromise;
    } catch {}

    const stats = await getUserStats(uid);
    if (stats._unavailable || stats._fetchFailed || stats._status === STATS_FETCH_STATUS.UNAVAILABLE) {
      logger.error('updateUserStats aborted: stats Unavailable due to DB outage. Historical data protected.', { userId: uid });
      return { updated: false, status: STATS_FETCH_STATUS.UNAVAILABLE };
    }

    const totalQ = incCorrect + incWrong;
    const percent = totalQ > 0 ? Math.round((incCorrect / totalQ) * 100) : 0;
    const entry = {
      event_id: eventId,
      date: new Date().toISOString().slice(0, 16).replace('T', ' '),
      timestamp: Date.now(),
      subject: subjectKey,
      subjectKey: options.subjectKey ?? (typeof subjectKey === 'string' ? subjectKey : null),
      subjectId: options.subjectId ?? null,
      sourceType: options.sourceType || null,
      test_id: testId,
      correct: incCorrect,
      wrong: incWrong,
      percent,
      mistakes,
    };

    try {
      let updatedCleanStats = null;

      if (isPostgresAvailable()) {
        try {
          const txResult = await withTransaction(async (client) => {
            // Optional persistent event deduplication when user_test_events table exists
            if (explicitEventId) {
              try {
                await client.query('SAVEPOINT sp_user_test_event');
                const evtRes = await client.query(
                  `INSERT INTO public.user_test_events (event_id, user_id, subject, test_id, correct, wrong, percent, mistakes)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                   ON CONFLICT (event_id) DO NOTHING
                   RETURNING id`,
                  [eventId, uid, String(subjectKey || ''), String(testId ?? ''), incCorrect, incWrong, percent, JSON.stringify(mistakes || [])]
                );
                await client.query('RELEASE SAVEPOINT sp_user_test_event');
                if (evtRes.rows.length === 0) {
                  return { duplicate: true };
                }
              } catch {
                await client.query('ROLLBACK TO SAVEPOINT sp_user_test_event').catch(() => {});
              }
            }

            // Lock existing row (if any) and perform atomic SQL increment inside transaction
            const existingRes = await client.query(
              'SELECT history FROM public.user_stats WHERE user_id = $1 FOR UPDATE',
              [uid]
            );
            let dbHistory = [];
            if (existingRes.rows.length > 0 && existingRes.rows[0].history) {
              const rawHist = existingRes.rows[0].history;
              if (typeof rawHist === 'string') {
                try { dbHistory = JSON.parse(rawHist); } catch { dbHistory = []; }
              } else if (Array.isArray(rawHist)) {
                dbHistory = [...rawHist];
              }
            }
            if (explicitEventId && dbHistory.some(h => h && h.event_id === explicitEventId)) {
              return { duplicate: true };
            }
            const nextHistory = [entry, ...dbHistory].slice(0, 15);

            const initTests = (stats.tests_completed || 0) + 1;
            const initCorrect = (stats.total_correct || 0) + incCorrect;
            const initWrong = (stats.total_wrong || 0) + incWrong;

            const upsertRes = await client.query(`
              INSERT INTO user_stats (user_id, tests_completed, total_correct, total_wrong, history)
              VALUES ($1, $2, $3, $4, $5)
              ON CONFLICT (user_id)
              DO UPDATE SET
                tests_completed = user_stats.tests_completed + 1,
                total_correct = user_stats.total_correct + $6,
                total_wrong = user_stats.total_wrong + $7,
                history = EXCLUDED.history
              RETURNING user_id, tests_completed, total_correct, total_wrong, history, shelf;
            `, [uid, initTests, initCorrect, initWrong, JSON.stringify(nextHistory), incCorrect, incWrong]);
            return { duplicate: false, row: upsertRes.rows[0] };
          });
          clearDbError();

          if (txResult?.duplicate) {
            return {
              updated: false,
              persisted: true,
              duplicate: true,
              outcome: STATS_PERSIST_OUTCOME.DUPLICATE,
              eventId,
              status: STATS_FETCH_STATUS.SUCCESS,
            };
          }
          if (txResult?.row) {
            const row = txResult.row;
            let h = row.history;
            if (typeof h === 'string') { try { h = JSON.parse(h); } catch { h = nextHistoryFallback(entry, stats); } }
            let sh = row.shelf;
            if (typeof sh === 'string') { try { sh = JSON.parse(sh); } catch { sh = {}; } }
            updatedCleanStats = stripInternalStatsFlags({
              user_id: uid,
              tests_completed: Number(row.tests_completed) || 0,
              total_correct: Number(row.total_correct) || 0,
              total_wrong: Number(row.total_wrong) || 0,
              history: Array.isArray(h) ? h : [],
              shelf: sh || {},
            });
          }
        } catch (pgErr) {
          logger.error('updateUserStats pg error:', { userId: uid, error: pgErr.message });
          recordDbError(pgErr);
          if (redis && typeof redis.del === 'function') {
            await redis.del(`cache:user_stats:${uid}`).catch(() => {});
          }
        }
      }

      // BUG-002: NEVER return SUCCESS from a Redis-only ephemeral write!
      if (!updatedCleanStats) {
        if (redis && typeof redis.del === 'function') {
          await redis.del(`cache:user_stats:${uid}`).catch(() => {});
        }
        const canQueueOutbox = redis && !redis.isDummy && typeof redis.rpush === 'function';
        if (canQueueOutbox) {
          try {
            await redis.rpush(
              STATS_OUTBOX_KEY,
              JSON.stringify({
                eventId,
                userId: uid,
                correct: incCorrect,
                wrong: incWrong,
                subjectKey,
                testId,
                mistakes,
                options: { ...options, eventId },
                enqueuedAt: Date.now(),
              })
            );
            return {
              updated: false,
              persisted: false,
              outcome: STATS_PERSIST_OUTCOME.PENDING,
              eventId,
              status: 'Pending',
            };
          } catch (queueErr) {
            logger.error('updateUserStats outbox enqueue failed:', { userId: uid, error: queueErr.message });
          }
        }
        return {
          updated: false,
          persisted: false,
          outcome: STATS_PERSIST_OUTCOME.FAILED,
          eventId,
          status: 'Failed',
        };
      }

      if (redis && typeof redis.set === 'function') {
        await redis.set(`cache:user_stats:${uid}`, JSON.stringify(updatedCleanStats), 'EX', 300).catch(() => {});
      }
      if (redis && typeof redis.del === 'function') {
        await redis.del(`cache:user_stats_summary:${uid}`).catch(() => {});
        if (incCorrect > 0) {
          await redis.del('cache:leaderboard:top10').catch(() => {});
        }
      }
      return {
        updated: true,
        persisted: true,
        outcome: STATS_PERSIST_OUTCOME.COMMITTED,
        eventId,
        status: STATS_FETCH_STATUS.SUCCESS,
      };
    } catch (e) {
      logger.error('Stats saqlashda xato:', { userId: uid, error: e.message });
      return {
        updated: false,
        persisted: false,
        outcome: STATS_PERSIST_OUTCOME.FAILED,
        eventId,
        status: 'Failed',
      };
    }
  })();

  userStatsQueues.set(uid, currentPromise);
  try {
    return await currentPromise;
  } finally {
    if (userStatsQueues.get(uid) === currentPromise) {
      userStatsQueues.delete(uid);
    }
  }
}

async function flushPendingStatsOutbox(limit = 50) {
  if (!isPostgresAvailable() || !redis || redis.isDummy || typeof redis.lpop !== 'function') {
    return { flushed: 0, requeued: 0 };
  }
  let flushed = 0;
  let requeued = 0;
  const maxItems = Math.max(1, Math.min(200, Number(limit) || 50));
  for (let i = 0; i < maxItems; i++) {
    let raw;
    try {
      raw = await redis.lpop(STATS_OUTBOX_KEY);
    } catch {
      break;
    }
    if (!raw) break;
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      continue;
    }
    const res = await updateUserStats(
      payload.userId,
      payload.correct,
      payload.wrong,
      payload.subjectKey,
      payload.testId,
      payload.mistakes,
      { ...(payload.options || {}), eventId: payload.eventId }
    );
    if (res?.outcome === STATS_PERSIST_OUTCOME.COMMITTED || res?.outcome === STATS_PERSIST_OUTCOME.DUPLICATE) {
      flushed++;
    } else {
      requeued++;
      if (typeof redis.rpush === 'function') {
        await redis.rpush(STATS_OUTBOX_KEY, raw).catch(() => {});
      }
      break;
    }
  }
  return { flushed, requeued };
}

function nextHistoryFallback(entry, stats) {
  return [entry, ...(Array.isArray(stats?.history) ? stats.history : [])].slice(0, 15);
}

async function getUserRank(userId, knownTotalCorrect = null) {
  try {
    const uid = String(userId);
    let correct = knownTotalCorrect;
    if (correct === null || correct === undefined) {
      const stats = await getUserStats(uid);
      if (stats?._unavailable || stats?._fetchFailed || stats?._status === STATS_FETCH_STATUS.UNAVAILABLE) {
        return 'N/A';
      }
      correct = stats?.total_correct ?? 0;
    }
    const numCorrect = parseInt(correct, 10);
    if (isNaN(numCorrect) || numCorrect <= 0) return 'N/A';

    if (isPostgresAvailable()) {
      try {
        const res = await pgQuery('SELECT COUNT(*) as count FROM user_stats WHERE total_correct > $1', [numCorrect]);
        clearDbError();
        return parseInt(res.rows[0].count, 10) + 1;
      } catch (pgErr) {
        logger.error('getUserRank pg error:', { error: pgErr.message });
        recordDbError(pgErr);
      }
    }
    return 'N/A';
  } catch (err) {
    logger.error('getUserRank error:', { userId, error: err.message });
    return 'N/A';
  }
}

async function getTopUsers(limit = 10) {
  try {
    const numLimit = Math.max(1, parseInt(limit, 10) || 10);
    if (isPostgresAvailable()) {
      try {
        const res = await pgQuery(
          'SELECT user_id, total_correct, tests_completed FROM user_stats WHERE total_correct > 0 ORDER BY total_correct DESC LIMIT $1',
          [numLimit]
        );
        clearDbError();
        return res.rows.map(s => ({
          user_id: s.user_id,
          correct: s.total_correct,
          completed: s.tests_completed,
        }));
      } catch (pgErr) {
        logger.error('getTopUsers pg error:', { error: pgErr.message });
        recordDbError(pgErr);
      }
    }
    return [];
  } catch (e) {
    logger.error('getTopUsers error:', { error: e.message });
    return [];
  }
}

async function getAllUserStats(options = {}) {
  const includeHistory = options.includeHistory !== false;
  const selectFields = includeHistory
    ? 'user_id, total_correct, total_wrong, tests_completed, history'
    : 'user_id, total_correct, total_wrong, tests_completed';

  if (isPostgresAvailable()) {
    try {
      // DB-13: Cursor pagination + bounded default limit (500, max 2000) unless explicitly opted out
      const allowUnbounded = options.allowUnbounded === true;
      const limitVal = allowUnbounded
        ? null
        : Math.min(2000, Math.max(1, Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 500));
      const offsetVal = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
      const afterUserId = options.afterUserId != null ? String(options.afterUserId) : null;

      let sql = `SELECT ${selectFields} FROM user_stats`;
      const params = [];
      if (afterUserId) {
        params.push(afterUserId);
        sql += ` WHERE user_id > $${params.length}`;
      }
      sql += ' ORDER BY user_id ASC';
      if (limitVal) {
        params.push(limitVal);
        sql += ` LIMIT $${params.length}`;
        if (!afterUserId && offsetVal > 0) {
          params.push(offsetVal);
          sql += ` OFFSET $${params.length}`;
        }
      }
      const res = await pgQuery(sql, params);
      clearDbError();
      return res.rows;
    } catch (pgErr) {
      logger.error('getAllUserStats pg error:', { error: pgErr.message });
      recordDbError(pgErr);
    }
  }
  return [];
}

async function getAggregatedAdminStats() {
  const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const todayStart = new Date().setHours(0, 0, 0, 0);

  const defaults = {
    totalUsers  : 0,
    activeUsers : 0,
    totalTests  : 0,
    todayTests  : 0,
    avgScore    : 0,
    totalCorrect: 0,
    totalWrong  : 0,
  };

  if (isPostgresAvailable()) {
    try {
      // Xavfsiz SQL: sevenDaysAgo va todayStart asosida active_users va todayTests aniq hisoblanadi
      const sql = `
        SELECT 
          (SELECT COUNT(*) FROM users) AS total_users,
          COUNT(*) FILTER (
            WHERE jsonb_typeof(
              CASE 
                WHEN history IS NOT NULL AND history::text != '' AND history::text != 'null' THEN history::jsonb 
                ELSE '[]'::jsonb 
              END
            ) = 'array'
              AND jsonb_array_length(
                CASE 
                  WHEN history IS NOT NULL AND history::text != '' AND history::text != 'null' THEN history::jsonb 
                  ELSE '[]'::jsonb 
                END
              ) > 0
              AND COALESCE(
                (
                  (CASE 
                    WHEN history IS NOT NULL AND history::text != '' AND history::text != 'null' THEN history::jsonb 
                    ELSE '[]'::jsonb 
                  END)->0->>'timestamp'
                )::bigint, 
                0
              ) >= $1
          ) AS active_users,
          COALESCE(SUM(tests_completed), 0) AS total_tests,
          COALESCE(SUM(total_correct), 0) AS total_correct,
          COALESCE(SUM(total_wrong), 0) AS total_wrong
        FROM user_stats;
      `;
      const res = await pgQuery(sql, [sevenDaysAgo]);
      clearDbError();
      const row = res.rows[0] || {};
      const totalUsers = parseInt(row.total_users || 0, 10);
      const activeUsers = parseInt(row.active_users || 0, 10);
      const totalTests = parseInt(row.total_tests || 0, 10);
      const totalCorrect = parseInt(row.total_correct || 0, 10);
      const totalWrong = parseInt(row.total_wrong || 0, 10);
      const totalAnswers = totalCorrect + totalWrong;
      const avgScore = totalAnswers > 0 ? Math.round((totalCorrect / totalAnswers) * 100) : 0;

      let bySubject = null;
      let todayTestsCount = 0;
      let gotTodayFromEvents = false;
      // DB-17: Prefer authoritative user_test_events count over capped 15-item history array
      try {
        const evtRes = await pgQuery(
          'SELECT COUNT(*) AS today_cnt FROM public.user_test_events WHERE created_at >= to_timestamp($1 / 1000.0)',
          [todayStart]
        );
        if (evtRes.rows && evtRes.rows[0]) {
          todayTestsCount = parseInt(evtRes.rows[0].today_cnt || 0, 10);
          gotTodayFromEvents = true;
        }
      } catch {}
      try {
        const subjSql = `
          SELECT 
            elem->>'subject' AS subject,
            COUNT(*) AS cnt,
            COUNT(*) FILTER (WHERE COALESCE((elem->>'timestamp')::bigint, 0) >= $1) AS today_cnt,
            COALESCE(SUM( NULLIF(elem->>'correct', '')::int ), 0) AS corr,
            COALESCE(SUM( NULLIF(elem->>'wrong', '')::int ), 0) AS wrng
          FROM user_stats,
          LATERAL jsonb_array_elements(
            CASE 
              WHEN history IS NOT NULL AND history::text != '' AND history::text != 'null' AND jsonb_typeof(history::jsonb) = 'array' THEN history::jsonb 
              ELSE '[]'::jsonb 
            END
          ) AS elem
          WHERE elem->>'subject' IS NOT NULL
          GROUP BY elem->>'subject';
        `;
        const subjRes = await pgQuery(subjSql, [todayStart]);
        bySubject = {};
        let historyTodaySum = 0;
        for (const r of subjRes.rows) {
          const s = r.subject;
          historyTodaySum += parseInt(r.today_cnt || 0, 10);
          bySubject[s] = {
            count: parseInt(r.cnt || 0, 10),
            correct: parseInt(r.corr || 0, 10),
            wrong: parseInt(r.wrng || 0, 10),
          };
        }
        if (!gotTodayFromEvents) todayTestsCount = historyTodaySum;
      } catch (subjErr) {
        logger.debug('bySubject SQL aggregation fallback:', { error: subjErr.message });
      }

      return {
        totalUsers,
        activeUsers,
        totalTests,
        todayTests: todayTestsCount,
        avgScore,
        totalCorrect,
        totalWrong,
        bySubject,
      };
    } catch (pgErr) {
      logger.error('getAggregatedAdminStats pg error:', { error: pgErr.message });
      recordDbError(pgErr);
    }
  }

  // Graceful fallback for offline / memory mode
  try {
    const totalUsers = await getUserCount();
    if (!totalUsers) return defaults;

    const allStats = await getAllUserStats();
    let activeUsers  = 0;
    let totalTests   = 0;
    let todayTests   = 0;
    let totalCorrect = 0;
    let totalWrong   = 0;

    for (const stat of allStats) {
      const history = Array.isArray(stat.history) ? stat.history : [];
      totalCorrect += Number(stat.total_correct) || 0;
      totalWrong   += Number(stat.total_wrong)   || 0;
      totalTests   += Math.max(Number(stat.tests_completed) || 0, history.length);

      let isActive    = false;
      let todayCount  = 0;

      for (const h of history) {
        const ts = h.timestamp ? (typeof h.timestamp === 'string' ? new Date(h.timestamp).getTime() : h.timestamp) : 0;
        if (!isActive && ts > sevenDaysAgo) isActive = true;
        if (ts > todayStart) todayCount++;
      }

      if (isActive) activeUsers++;
      todayTests += todayCount;
    }

    const totalAnswers = totalCorrect + totalWrong;
    return {
      totalUsers,
      activeUsers,
      totalTests,
      todayTests,
      avgScore    : totalAnswers ? Math.round((totalCorrect / totalAnswers) * 100) : 0,
      totalCorrect,
      totalWrong,
    };
  } catch (err) {
    logger.error('getAggregatedAdminStats fallback error:', { error: err.message });
    return defaults;
  }
}

async function registerUser(userId, fullName, username) {
  const uid = String(userId);
  try {
    localBlockedUsers.delete(uid);
    if (redis) {
      await redis.del(`user_blocked:${uid}`).catch(() => {});
    }

    const seenKey = `user_registered:${uid}`;
    const alreadyRegistered = await redis.get(seenKey);
    if (alreadyRegistered) return;

    if (isPostgresAvailable()) {
      try {
        await pgQuery(`
          INSERT INTO users (telegram_id, full_name, username, joined_at)
          VALUES ($1, $2, $3, $4)
          ON CONFLICT (telegram_id) DO NOTHING
        `, [uid, fullName || 'Ismsiz', username || "yo'q", new Date().toISOString().slice(0, 16).replace('T', ' ')]);
        clearDbError();
        await redis.set(seenKey, '1', 'EX', 86400 * 7).catch(() => {});
        return;
      } catch (pgErr) {
        logger.error('registerUser pg error:', { error: pgErr.message });
      }
    }
  } catch (err) {
    logger.error('registerUser error:', { userId: uid, error: err.message });
  }
}

async function getUserCount() {
  if (isPostgresAvailable()) {
    try {
      const res = await pgQuery('SELECT COUNT(*) as count FROM users');
      clearDbError();
      return parseInt(res.rows[0].count, 10);
    } catch (pgErr) {
      logger.error('getUserCount pg error:', { error: pgErr.message });
    }
  }

  try {
    const storage = require('../core/storage');
    const stats = await storage.getUsersStats();
    return Object.keys(stats || {}).length;
  } catch {
    return 0;
  }
}

async function getUserByTelegramId(userId) {
  const uid = String(userId);
  if (isPostgresAvailable()) {
    try {
      const res = await pgQuery('SELECT * FROM users WHERE telegram_id = $1 LIMIT 1', [uid]);
      clearDbError();
      return res.rows[0] || null;
    } catch (pgErr) {
      logger.error('getUserByTelegramId pg error:', { userId, error: pgErr.message });
    }
  }
  return null;
}

async function getUsersByIds(userIds) {
  if (!userIds || !userIds.length) return [];
  const stringIds = userIds.map(String);

  if (isPostgresAvailable()) {
    try {
      const res = await pgQuery(
        'SELECT telegram_id, full_name, username, class_name FROM users WHERE telegram_id = ANY($1)',
        [stringIds]
      );
      clearDbError();
      return res.rows;
    } catch (pgErr) {
      logger.error('getUsersByIds pg error:', { error: pgErr.message });
    }
  }
  return [];
}

async function getUsersPaginated(page = 0, limit = 10) {
  const from = page * limit;
  const to = from + limit - 1;

  if (isPostgresAvailable()) {
    try {
      const [dataRes, countRes] = await Promise.all([
        pgQuery('SELECT * FROM users ORDER BY created_at DESC LIMIT $1 OFFSET $2', [limit, from]),
        pgQuery('SELECT COUNT(*) as count FROM users')
      ]);
      clearDbError();
      const total = parseInt(countRes.rows[0].count, 10);
      return { users: dataRes.rows, total };
    } catch (pgErr) {
      logger.error('getUsersPaginated pg error:', { error: pgErr.message });
    }
  }

  try {
    const storage = require('../core/storage');
    const stats = await storage.getUsersStats();
    const userIds = Object.keys(stats || {});
    const total = userIds.length;
    const pagedIds = userIds.slice(from, to + 1);
    const users = pagedIds.map(uid => ({
      telegram_id: uid,
      full_name: stats[uid]?.name || stats[uid]?.full_name || 'Foydalanuvchi',
      username: stats[uid]?.username || "yo'q",
      joined_at: stats[uid]?.joined_at || new Date().toISOString(),
    }));
    return { users, total };
  } catch {
    return { users: [], total: 0 };
  }
}

async function searchUsers(query, limit = 20) {
  const cleanQuery = String(query)
    .trim()
    .replace(/[^\p{L}\p{N}_\s-]/gu, '')
    .substring(0, 50);
  if (!cleanQuery) return [];

  if (isPostgresAvailable()) {
    try {
      const isNumeric = /^\d+$/.test(cleanQuery);
      if (isNumeric) {
        const exact = await pgQuery('SELECT * FROM users WHERE telegram_id = $1 LIMIT 1', [cleanQuery]);
        if (exact.rows.length) return exact.rows;
      }
      const res = await pgQuery(
        'SELECT * FROM users WHERE username ILIKE $1 OR full_name ILIKE $1 LIMIT $2',
        [`%${cleanQuery}%`, limit]
      );
      clearDbError();
      return res.rows;
    } catch (pgErr) {
      logger.error('searchUsers pg error:', { error: pgErr.message });
    }
  }
  return [];
}

async function getBroadcastRecipients(filter = null) {
  const mode = filter?.mode || 'all';
  if (isPostgresAvailable()) {
    try {
      if (mode === 'with_group') {
        const res = await pgQuery(
          "SELECT telegram_id FROM users WHERE is_banned IS NOT TRUE AND class_name IS NOT NULL AND BTRIM(class_name) <> ''"
        );
        clearDbError();
        return res.rows.map(r => r.telegram_id);
      }
      if (mode === 'without_group') {
        const res = await pgQuery(
          "SELECT telegram_id FROM users WHERE is_banned IS NOT TRUE AND (class_name IS NULL OR BTRIM(class_name) = '')"
        );
        clearDbError();
        return res.rows.map(r => r.telegram_id);
      }
      if (mode === 'group') {
        const rawGroup = String(filter?.groupName || '').trim();
        if (!rawGroup) return [];
        const edupageService = require('../services/edupageService');
        const canonical = edupageService.getCanonicalGroupName(rawGroup) || rawGroup;
        const normCanon = edupageService.normalizeGroupName(canonical);
        const normRaw = edupageService.normalizeGroupName(rawGroup);

        const res = await pgQuery(
          "SELECT telegram_id, class_name FROM users WHERE is_banned IS NOT TRUE AND class_name IS NOT NULL AND BTRIM(class_name) <> ''"
        );
        clearDbError();
        const matchedIds = new Set();
        for (const r of res.rows) {
          if (!r?.telegram_id || !r.class_name) continue;
          const uNorm = edupageService.normalizeGroupName(r.class_name);
          const uCanon = edupageService.getCanonicalGroupName(r.class_name);
          const uCanonNorm = uCanon ? edupageService.normalizeGroupName(uCanon) : '';
          if (
            (normCanon && (uNorm === normCanon || uCanonNorm === normCanon)) ||
            (normRaw && (uNorm === normRaw || uCanonNorm === normRaw))
          ) {
            matchedIds.add(r.telegram_id);
          }
        }
        return Array.from(matchedIds);
      }

      const res = await pgQuery('SELECT telegram_id FROM users WHERE is_banned IS NOT TRUE');
      clearDbError();
      return res.rows.map(r => r.telegram_id);
    } catch (pgErr) {
      logger.error('getBroadcastRecipients pg error:', { mode, error: pgErr.message });
    }
  }
  return [];
}

async function getBroadcastAudienceCounts() {
  if (isPostgresAvailable()) {
    try {
      const res = await pgQuery(`
        SELECT
          COUNT(*) FILTER (WHERE is_banned IS NOT TRUE) AS total_all,
          COUNT(*) FILTER (WHERE is_banned IS NOT TRUE AND class_name IS NOT NULL AND BTRIM(class_name) <> '') AS with_group,
          COUNT(*) FILTER (WHERE is_banned IS NOT TRUE AND (class_name IS NULL OR BTRIM(class_name) = '')) AS without_group
        FROM users
      `);
      clearDbError();
      const row = res.rows[0] || {};
      return {
        totalAll: parseInt(row.total_all || 0, 10),
        withGroup: parseInt(row.with_group || 0, 10),
        withoutGroup: parseInt(row.without_group || 0, 10),
      };
    } catch (pgErr) {
      logger.error('getBroadcastAudienceCounts pg error:', { error: pgErr.message });
    }
  }
  return { totalAll: 0, withGroup: 0, withoutGroup: 0 };
}

async function getAllUserNames() {
  if (isPostgresAvailable()) {
    try {
      const res = await pgQuery('SELECT telegram_id, full_name FROM users ORDER BY created_at DESC LIMIT 2000');
      clearDbError();
      return res.rows;
    } catch (pgErr) {
      logger.error('getAllUserNames pg error:', { error: pgErr.message });
    }
  }
  return [];
}

async function getAllUsers(options = {}) {
  if (isPostgresAvailable()) {
    try {
      const limitVal = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : null;
      const offsetVal = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
      const sql = limitVal
        ? 'SELECT * FROM users ORDER BY created_at DESC LIMIT $1 OFFSET $2'
        : 'SELECT * FROM users ORDER BY created_at DESC';
      const params = limitVal ? [limitVal, offsetVal] : [];
      const res = await pgQuery(sql, params);
      clearDbError();
      return res.rows;
    } catch (pgErr) {
      logger.error('getAllUsers pg error:', { error: pgErr.message });
    }
  }
  return [];
}

async function getUsersByClassName(className) {
  if (!className) return [];

  if (isPostgresAvailable()) {
    try {
      const res = await pgQuery('SELECT telegram_id, full_name, class_name FROM users WHERE class_name ILIKE $1', [className]);
      clearDbError();
      return res.rows.map(u => ({ ...u, name: u.full_name || '' }));
    } catch (pgErr) {
      logger.error('getUsersByClassName pg error:', { error: pgErr.message });
    }
  }
  return [];
}

async function updateUserClass(telegramId, className) {
  const uid = String(telegramId);
  const edupageService = require('../services/edupageService');
  const canonical = className ? (edupageService.getCanonicalGroupName(className) || className.trim()) : null;

  // DB-07 & DB-08: DB-first write inside a single transaction; return false on failure without mutating cache
  if (!isPostgresAvailable()) {
    logger.warn('updateUserClass aborted: PostgreSQL unavailable', { userId: uid });
    return false;
  }

  try {
    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO users (telegram_id, full_name, class_name)
         VALUES ($2, 'Foydalanuvchi', $1)
         ON CONFLICT (telegram_id) DO UPDATE SET class_name = EXCLUDED.class_name
         RETURNING telegram_id`,
        [canonical, uid]
      );
      const tidNum = parseInt(uid, 10);
      if (!isNaN(tidNum)) {
        await client.query(
          'UPDATE user_schedule_settings SET group_name = $1 WHERE telegram_id = $2',
          [canonical, tidNum]
        );
      }
    });
    clearDbError();
  } catch (pgErr) {
    logger.error('updateUserClass pg transaction error:', { userId: uid, error: pgErr.message });
    recordDbError(pgErr);
    return false;
  }

  localUserClasses.set(uid, canonical);
  if (redis && typeof redis.set === 'function') {
    try {
      if (canonical) {
        await redis.set(`user_class:${uid}`, canonical, 'EX', 86400 * 30);
      } else {
        await redis.del(`user_class:${uid}`);
      }
    } catch (e) {
      logger.debug('Redis updateUserClass cache sync skipped', { error: e.message });
    }
  }

  return true;
}

async function getUserClass(telegramId) {
  const uid = String(telegramId);
  const edupageService = require('../services/edupageService');

  if (localUserClasses.has(uid)) {
    const raw = localUserClasses.get(uid);
    return raw ? (edupageService.getCanonicalGroupName(raw) || raw) : null;
  }

  if (redis) {
    try {
      const cached = await redis.get(`user_class:${uid}`);
      if (cached) {
        const canonical = edupageService.getCanonicalGroupName(cached) || cached;
        localUserClasses.set(uid, canonical);
        return canonical;
      }
    } catch (e) {
      logger.debug('Redis getUserClass read skipped', { error: e.message });
    }
  }

  if (isPostgresAvailable()) {
    try {
      const res = await pgQuery('SELECT class_name FROM users WHERE telegram_id = $1 LIMIT 1', [uid]);
      clearDbError();
      if (res.rows.length && res.rows[0].class_name) {
        const canonical = edupageService.getCanonicalGroupName(res.rows[0].class_name) || res.rows[0].class_name;
        localUserClasses.set(uid, canonical);
        if (redis) {
          redis.set(`user_class:${uid}`, canonical, 'EX', 86400 * 30).catch(() => {});
        }
        return canonical;
      }
    } catch (pgErr) {
      logger.error('getUserClass pg error:', { error: pgErr.message });
    }
  }

  const fallback = localUserClasses.get(uid);
  return fallback ? (edupageService.getCanonicalGroupName(fallback) || fallback) : null;
}

async function getUserScheduleTheme(telegramId) {
  const uid = String(telegramId);
  if (localUserThemes.has(uid)) {
    return localUserThemes.get(uid);
  }

  if (redis) {
    try {
      const cached = await redis.get(`user_theme:${uid}`);
      if (cached && ['dark', 'light', 'vibrant'].includes(cached)) {
        localUserThemes.set(uid, cached);
        return cached;
      }
    } catch (e) {
      logger.debug('Redis getUserScheduleTheme read skipped', { error: e.message });
    }
  }

  return 'dark';
}

async function setUserScheduleTheme(telegramId, theme) {
  const uid = String(telegramId);
  const valid = ['dark', 'light', 'vibrant'].includes(theme) ? theme : 'dark';
  localUserThemes.set(uid, valid);

  if (redis) {
    try {
      await redis.set(`user_theme:${uid}`, valid, 'EX', 86400 * 90);
    } catch (e) {
      logger.debug('Redis setUserScheduleTheme write skipped', { error: e.message });
    }
  }
  return true;
}

async function banUser(userId) {
  const uid = String(userId);
  userBannedL1Cache.set(uid, true);
  try {
    if (isPostgresAvailable()) {
      try {
        await pgQuery('UPDATE users SET is_banned = TRUE WHERE telegram_id = $1', [uid]);
        clearDbError();
      } catch (pgErr) {
        logger.error('PostgreSQL banUser error:', { error: pgErr.message });
      }
    }
    if (redis) {
      await redis.set(`user_banned:${uid}`, '1', 'EX', 300).catch(() => {});
    }
    return true;
  } catch (e) {
    logger.error('banUser xatosi:', { userId: uid, error: e.message });
    return false;
  }
}

async function unbanUser(userId) {
  const uid = String(userId);
  userBannedL1Cache.set(uid, false);
  localBlockedUsers.delete(uid);
  try {
    if (isPostgresAvailable()) {
      try {
        await pgQuery('UPDATE users SET is_banned = FALSE WHERE telegram_id = $1', [uid]);
        clearDbError();
      } catch (pgErr) {
        logger.error('PostgreSQL unbanUser error:', { error: pgErr.message });
      }
    }
    if (redis) {
      await redis.del(`user_banned:${uid}`).catch(() => {});
      await redis.del(`user_blocked:${uid}`).catch(() => {});
    }
    return true;
  } catch (e) {
    logger.error('unbanUser xatosi:', { userId: uid, error: e.message });
    return false;
  }
}

async function isUserBanned(userId, forceRefresh = false) {
  const uid = String(userId);
  if (!forceRefresh && userBannedL1Cache.has(uid)) {
    return userBannedL1Cache.get(uid);
  }
  try {
    if (!forceRefresh && redis) {
      const cached = await redis.get(`user_banned:${uid}`);
      if (cached !== null) {
        const isBanned = cached === '1';
        userBannedL1Cache.set(uid, isBanned);
        return isBanned;
      }
    }

    if (isPostgresAvailable()) {
      try {
        const res = await pgQuery('SELECT is_banned FROM users WHERE telegram_id = $1 LIMIT 1', [uid]);
        clearDbError();
        const isBanned = res.rows.length ? (res.rows[0].is_banned === true) : false;
        userBannedL1Cache.set(uid, isBanned);
        if (redis) {
          if (isBanned) {
            await redis.set(`user_banned:${uid}`, '1', 'EX', 300).catch(() => {});
          } else {
            await redis.del(`user_banned:${uid}`).catch(() => {});
          }
        }
        return isBanned;
      } catch (pgErr) {
        logger.error('PostgreSQL isUserBanned error:', { error: pgErr.message });
      }
    }

    return false;
  } catch {
    return false;
  }
}

async function markUserBlocked(userId, isBlocked = true, reason = null) {
  const uid = String(userId);
  const statusVal = isBlocked
    ? (BLOCKED_STATUS_REASONS.has(reason) ? reason : 'blocked')
    : 'active';

  if (isBlocked) {
    localBlockedUsers.set(uid, statusVal);
  } else {
    localBlockedUsers.delete(uid);
  }

  try {
    if (redis) {
      if (isBlocked) {
        await redis.set(`user_blocked:${uid}`, statusVal, 'EX', 86400 * 21).catch(() => {});
      } else {
        await redis.del(`user_blocked:${uid}`).catch(() => {});
      }
    }

    if (isPostgresAvailable() && _botStatusColumnsAvailable) {
      try {
        await pgQuery(
          'UPDATE users SET bot_blocked = $1, bot_status = $2, bot_status_updated_at = NOW() WHERE telegram_id = $3',
          [Boolean(isBlocked), statusVal, uid]
        );
        clearDbError();
      } catch (pgErr) {
        if (pgErr?.code === '42703') {
          _botStatusColumnsAvailable = false;
        } else {
          logger.debug('markUserBlocked pg update skipped', { userId: uid, error: pgErr.message });
        }
      }
    }
    logger.debug('Updated user blocked status', { userId: uid, isBlocked, statusVal });
  } catch (err) {
    logger.warn('markUserBlocked error:', { userId: uid, error: err.message });
  }
}

function normalizeBlockedValue(val) {
  if (!val) return null;
  if (val === true || val === '1' || val === 'true') return 'blocked';
  if (BLOCKED_STATUS_REASONS.has(val)) return val;
  return null;
}

async function isUserBlocked(userId) {
  const uid = String(userId);
  try {
    if (redis) {
      const cached = await redis.get(`user_blocked:${uid}`);
      if (cached !== null) return Boolean(normalizeBlockedValue(cached));
    }
    if (localBlockedUsers.has(uid)) {
      return Boolean(normalizeBlockedValue(localBlockedUsers.get(uid)));
    }
    return false;
  } catch {
    return Boolean(normalizeBlockedValue(localBlockedUsers.get(uid)));
  }
}

function resolveBotStatusFromSources(userRow, redisVal, localVal) {
  const blockedState =
    normalizeBlockedValue(localVal) ||
    normalizeBlockedValue(redisVal) ||
    normalizeBlockedValue(userRow?.bot_status) ||
    (userRow?.bot_blocked === true ? 'blocked' : null);

  if (userRow?.is_banned === true) {
    return {
      ...formatBotStatusMeta('banned'),
      isBotBlocked: Boolean(blockedState),
      blockedReason: blockedState,
    };
  }

  const meta = formatBotStatusMeta(blockedState || 'active');
  return {
    ...meta,
    isBotBlocked: Boolean(blockedState),
    blockedReason: blockedState,
  };
}

async function getUserBotStatus(userId, userRow = null) {
  const uid = String(userId);
  const localVal = localBlockedUsers.has(uid) ? localBlockedUsers.get(uid) : null;
  let redisVal = null;
  if (redis) {
    try {
      redisVal = await redis.get(`user_blocked:${uid}`);
    } catch {}
  }

  let row = userRow;
  if (!row && isPostgresAvailable()) {
    try {
      const res = await pgQuery('SELECT * FROM users WHERE telegram_id = $1 LIMIT 1', [uid]);
      clearDbError();
      row = res.rows[0] || null;
    } catch {}
  }

  return resolveBotStatusFromSources(row, redisVal, localVal);
}

async function getUsersBotStatusMap(users = []) {
  const resultMap = new Map();
  if (!Array.isArray(users) || users.length === 0) return resultMap;

  const ids = users.map((u) => String(typeof u === 'object' ? u.telegram_id : u));
  let redisVals = new Array(ids.length).fill(null);

  if (redis && typeof redis.mget === 'function') {
    try {
      const keys = ids.map((id) => `user_blocked:${id}`);
      const fetched = await redis.mget(keys);
      if (Array.isArray(fetched)) redisVals = fetched;
    } catch {}
  } else if (redis && typeof redis.get === 'function') {
    redisVals = await Promise.all(ids.map((id) => redis.get(`user_blocked:${id}`).catch(() => null)));
  }

  users.forEach((u, idx) => {
    const uid = ids[idx];
    const row = typeof u === 'object' ? u : null;
    const localVal = localBlockedUsers.has(uid) ? localBlockedUsers.get(uid) : null;
    resultMap.set(uid, resolveBotStatusFromSources(row, redisVals[idx], localVal));
  });

  return resultMap;
}

async function getUserNotificationPreference(userId) {
  if (!userId) return 'both';
  if (redis) {
    try {
      const pref = await redis.get(`user:notify_pref:${userId}`);
      if (pref) return pref;
    } catch (e) {
      logger.debug('Redis read error for notification preference', { userId, error: e.message });
    }
  }
  return 'both';
}

async function getUserNotificationPreferences(userIds) {
  if (!Array.isArray(userIds) || userIds.length === 0) return [];
  if (redis && typeof redis.mget === 'function') {
    try {
      const keys = userIds.map(id => `user:notify_pref:${id}`);
      const results = [];
      const CHUNK = 500;
      for (let i = 0; i < keys.length; i += CHUNK) {
        const slice = keys.slice(i, i + CHUNK);
        const res = await redis.mget(slice);
        results.push(...(res || []));
      }
      return results.map(r => r || 'both');
    } catch (e) {
      logger.debug('Redis mget failed for notification preferences', { error: e.message });
    }
  }
  return userIds.map(() => 'both');
}

async function setUserNotificationPreference(userId, preference) {
  if (!userId) return false;
  const valid = ['both', 'morning', 'evening', 'silent'];
  const cleanPref = valid.includes(preference) ? preference : 'both';
  if (redis) {
    try {
      await redis.set(`user:notify_pref:${userId}`, cleanPref, 'EX', 86400 * 90);
    } catch (e) {
      logger.warn('Failed to set notification preference in Redis', { userId, error: e.message });
      return false;
    }
  }
  return true;
}

module.exports = {
  STATS_FETCH_STATUS,
  STATS_PERSIST_OUTCOME,
  flushPendingStatsOutbox,
  getUserStatsResult,
  getUserStats,
  getUsersStatsSummaryByIds,
  updateUserStats,
  getUserRank,
  getTopUsers,
  getAllUserStats,
  getAggregatedAdminStats,
  registerUser,
  getUserCount,
  getUserByTelegramId,
  getUsersByIds,
  getUsersPaginated,
  searchUsers,
  getBroadcastRecipients,
  getBroadcastAudienceCounts,
  getAllUserNames,
  getAllUsers,
  getUsersByClassName,
  updateUserClass,
  getUserClass,
  getUserScheduleTheme,
  setUserScheduleTheme,
  banUser,
  unbanUser,
  isUserBanned,
  markUserBlocked,
  isUserBlocked,
  init,
  formatBotStatusMeta,
  getUserBotStatus,
  getUsersBotStatusMap,
  getUserNotificationPreference,
  getUserNotificationPreferences,
  setUserNotificationPreference,
  userStatsQueues,
  localBlockedUsers,
  userBannedL1Cache,
  localUserClasses,
  localUserThemes,
  sweepUserCaches,
};
