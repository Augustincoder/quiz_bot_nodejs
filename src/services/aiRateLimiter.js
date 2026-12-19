'use strict';

/**
 * Unified AI Rate Limiter & Quota Service
 *
 * Centralized multi-tier rate limiting for all AI features:
 * - Global quotas in Redis (`ai:quota:global:daily`, `ai:quota:global:monthly`)
 * - Per-function quotas in Redis (`ai:quota:fn:<name>:daily`)
 * - User quotas in Redis (`ai:quota:daily:<userId>`, `ai:quota:hourly:<userId>`)
 * - Admin quotas + cooldown in Redis (`ai:quota:admin:<id>:hourly`, `:daily`, `:cooldown`)
 * - Bounded L1 TTLMap / in-memory fallbacks for zero-downtime offline execution
 */

const redis = require('./redisService');
const { TTLMap } = require('../core/utils');
const logger = require('../core/logger');

const USER_LIMITS = {
  FREE_USER_DAILY: 10,
  FREE_USER_HOURLY: 5,
  PREMIUM_USER_DAILY: 50,
  ADMIN_UNLIMITED: true,
};

const ADMIN_AI_LIMITS = {
  HOURLY_LIMIT: 250,
  DAILY_LIMIT: 1000,
  COOLDOWN_SECONDS: 5,
};

const GLOBAL_LIMITS = {
  DAILY: 500,
  MONTHLY: 1000,
};

const FUNCTION_LIMITS = {
  explainMistakes: { daily: 100 },
  generateQuiz: { daily: 100 },
  analyzeEssay: { daily: 100 },
  generateFromImage: { daily: 100 },
  adaptiveQuiz: { daily: 100 },
};

const TASHKENT_OFFSET_MS = 5 * 60 * 60 * 1000;

function getTashkentNow(nowMs = Date.now()) {
  return new Date(nowMs + TASHKENT_OFFSET_MS);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function getTashkentDateKey(nowMs = Date.now()) {
  const d = getTashkentNow(nowMs);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function getTashkentMonthKey(nowMs = Date.now()) {
  const d = getTashkentNow(nowMs);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`;
}

function getTashkentHourKey(nowMs = Date.now()) {
  const d = getTashkentNow(nowMs);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}`;
}

function getSecondsUntilTashkentMidnight(nowMs = Date.now()) {
  const d = getTashkentNow(nowMs);
  const nextMidnightShifted = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
  const diffSec = Math.ceil((nextMidnightShifted - d.getTime()) / 1000);
  return Math.max(60, diffSec);
}

function getSecondsUntilTashkentNextMonth(nowMs = Date.now()) {
  const d = getTashkentNow(nowMs);
  const nextMonthShifted = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0);
  const diffSec = Math.ceil((nextMonthShifted - d.getTime()) / 1000);
  return Math.max(300, diffSec);
}

function getSecondsUntilNextHour(nowMs = Date.now()) {
  const d = getTashkentNow(nowMs);
  const nextHourShifted = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours() + 1, 0, 0);
  const diffSec = Math.ceil((nextHourShifted - d.getTime()) / 1000);
  return Math.max(60, diffSec);
}

function getGlobalDailyKey(nowMs = Date.now()) {
  return `ai:quota:global:daily:${getTashkentDateKey(nowMs)}`;
}

function getGlobalMonthlyKey(nowMs = Date.now()) {
  return `ai:quota:global:monthly:${getTashkentMonthKey(nowMs)}`;
}

function getFunctionDailyKey(functionName, nowMs = Date.now()) {
  return `ai:quota:fn:${functionName}:daily:${getTashkentDateKey(nowMs)}`;
}

function getUserDailyKey(userId, nowMs = Date.now()) {
  return `ai:quota:user:${userId}:daily:${getTashkentDateKey(nowMs)}`;
}

function getUserHourlyKey(userId, nowMs = Date.now()) {
  return `ai:quota:user:${userId}:hourly:${getTashkentHourKey(nowMs)}`;
}

const RESERVE_THREE_LUA = `
local dKey = KEYS[1]
local mKey = KEYS[2]
local fKey = KEYS[3]
local maxD = tonumber(ARGV[1])
local maxM = tonumber(ARGV[2])
local maxF = tonumber(ARGV[3])
local ttlD = tonumber(ARGV[4])
local ttlM = tonumber(ARGV[5])

local dVal = tonumber(redis.call('GET', dKey) or '0')
local mVal = tonumber(redis.call('GET', mKey) or '0')
local fVal = tonumber(redis.call('GET', fKey) or '0')

if dVal >= maxD then
  return {0, 'daily_limit', dVal}
end
if mVal >= maxM then
  return {0, 'monthly_limit', mVal}
end
if maxF > 0 and fVal >= maxF then
  return {0, 'function_daily_limit', fVal}
end

local newD = redis.call('INCR', dKey)
if newD == 1 or redis.call('TTL', dKey) < 0 then redis.call('EXPIRE', dKey, ttlD) end
local newM = redis.call('INCR', mKey)
if newM == 1 or redis.call('TTL', mKey) < 0 then redis.call('EXPIRE', mKey, ttlM) end
local newF = 0
if maxF > 0 then
  newF = redis.call('INCR', fKey)
  if newF == 1 or redis.call('TTL', fKey) < 0 then redis.call('EXPIRE', fKey, ttlD) end
end
return {1, newD, newM, newF}
`;

const RESERVE_USER_LUA = `
local hKey = KEYS[1]
local dKey = KEYS[2]
local maxH = tonumber(ARGV[1])
local maxD = tonumber(ARGV[2])
local ttlH = tonumber(ARGV[3])
local ttlD = tonumber(ARGV[4])

local hVal = tonumber(redis.call('GET', hKey) or '0')
local dVal = tonumber(redis.call('GET', dKey) or '0')

if hVal >= maxH then
  return {0, 'hourly_limit', hVal, redis.call('TTL', hKey)}
end
if dVal >= maxD then
  return {0, 'daily_user_limit', dVal, redis.call('TTL', dKey)}
end

local newH = redis.call('INCR', hKey)
if newH == 1 or redis.call('TTL', hKey) < 0 then redis.call('EXPIRE', hKey, ttlH) end
local newD = redis.call('INCR', dKey)
if newD == 1 or redis.call('TTL', dKey) < 0 then redis.call('EXPIRE', dKey, ttlD) end
return {1, newH, newD, redis.call('TTL', dKey)}
`;

const REFUND_KEY_LUA = `
local v = tonumber(redis.call('GET', KEYS[1]) or '0')
if v > 0 then
  return redis.call('DECR', KEYS[1])
end
return 0
`;

// Bounded local L1 fallback caches
const localUserLimits = new TTLMap(24 * 60 * 60 * 1000, 2000);
const localAdminLimits = new TTLMap(24 * 60 * 60 * 1000, 500);

const _initTashkentNow = getTashkentNow();
const localGlobalState = {
  daily: { count: 0, date: getTashkentDateKey(), maxDaily: GLOBAL_LIMITS.DAILY },
  monthly: { count: 0, monthKey: getTashkentMonthKey(), month: _initTashkentNow.getUTCMonth(), year: _initTashkentNow.getUTCFullYear(), maxMonthly: GLOBAL_LIMITS.MONTHLY },
  byFunction: {
    explainMistakes: 0,
    generateQuiz: 0,
    analyzeEssay: 0,
    generateFromImage: 0,
    adaptiveQuiz: 0,
  },
};

function syncLocalCalendarResets(nowMs = Date.now()) {
  const tNow = getTashkentNow(nowMs);
  const today = getTashkentDateKey(nowMs);
  const monthKey = getTashkentMonthKey(nowMs);
  const currentMonth = tNow.getUTCMonth();
  const currentYear = tNow.getUTCFullYear();

  if (localGlobalState.daily.date !== today) {
    localGlobalState.daily = { count: 0, date: today, maxDaily: GLOBAL_LIMITS.DAILY };
    for (const key of Object.keys(localGlobalState.byFunction)) {
      localGlobalState.byFunction[key] = 0;
    }
  }

  if (localGlobalState.monthly.monthKey !== monthKey) {
    localGlobalState.monthly = {
      count: 0,
      monthKey,
      month: currentMonth,
      year: currentYear,
      maxMonthly: GLOBAL_LIMITS.MONTHLY,
    };
  }
}

async function checkGlobalLimit(options = {}) {
  syncLocalCalendarResets();
  const maxDaily = options.maxDaily || GLOBAL_LIMITS.DAILY;
  const maxMonthly = options.maxMonthly || GLOBAL_LIMITS.MONTHLY;

  let dailyCount = localGlobalState.daily.count;
  let monthlyCount = localGlobalState.monthly.count;

  try {
    if (redis && typeof redis.get === 'function') {
      const [dVal, mVal] = await Promise.all([
        redis.get(getGlobalDailyKey()),
        redis.get(getGlobalMonthlyKey()),
      ]);
      if (dVal !== null && dVal !== undefined) dailyCount = parseInt(dVal, 10) || 0;
      if (mVal !== null && mVal !== undefined) monthlyCount = parseInt(mVal, 10) || 0;
    }
  } catch (err) {
    logger.debug('aiRateLimiter: global Redis read failed, using L1', { error: err.message });
  }

  if (dailyCount >= maxDaily) {
    logger.warn('ai:limit_reached', { type: 'daily_global', count: dailyCount });
    return {
      allowed: false,
      reason: 'daily_limit',
      message: "⚠️ AI xizmati kunlik limitga yetdi. Ertaga qayta urinib ko'ring.",
    };
  }

  if (monthlyCount >= maxMonthly) {
    logger.error('ai:limit_reached', { type: 'monthly_global', count: monthlyCount });
    return {
      allowed: false,
      reason: 'monthly_limit',
      message: "⚠️ AI xizmati oylik limitga yetdi. Admin bilan bog'laning: @AvazovM",
    };
  }

  return { allowed: true, dailyUsed: dailyCount, monthlyUsed: monthlyCount };
}

async function recordGlobalUsage() {
  syncLocalCalendarResets();
  localGlobalState.daily.count++;
  localGlobalState.monthly.count++;

  try {
    if (redis && typeof redis.incr === 'function') {
      const dKey = getGlobalDailyKey();
      const mKey = getGlobalMonthlyKey();
      const [dCount, mCount] = await Promise.all([
        redis.incr(dKey),
        redis.incr(mKey),
      ]);
      if (dCount === 1) await redis.expire(dKey, getSecondsUntilTashkentMidnight() + 60);
      if (mCount === 1) await redis.expire(mKey, getSecondsUntilTashkentNextMonth() + 300);
    }
  } catch (err) {
    logger.debug('aiRateLimiter: failed to record global Redis usage', { error: err.message });
  }
}

async function checkFunctionLimit(functionName) {
  syncLocalCalendarResets();
  const limitCfg = FUNCTION_LIMITS[functionName];
  if (!limitCfg || !limitCfg.daily) return { allowed: true };

  let fnCount = localGlobalState.byFunction[functionName] || 0;
  try {
    if (redis && typeof redis.get === 'function') {
      const val = await redis.get(getFunctionDailyKey(functionName));
      if (val !== null && val !== undefined) fnCount = parseInt(val, 10) || 0;
    }
  } catch (err) {
    logger.debug('aiRateLimiter: function Redis read failed, using L1', { error: err.message });
  }

  if (fnCount >= limitCfg.daily) {
    logger.warn('ai:function_limit', { function: functionName, count: fnCount });
    return {
      allowed: false,
      reason: 'function_daily_limit',
      message: `⚠️ "${functionName}" funksiyasi kunlik limitga yetdi.`,
    };
  }

  return { allowed: true };
}

async function recordFunctionUsage(functionName) {
  syncLocalCalendarResets();
  if (functionName && Object.prototype.hasOwnProperty.call(localGlobalState.byFunction, functionName)) {
    localGlobalState.byFunction[functionName]++;
  }

  if (!functionName) return;
  try {
    if (redis && typeof redis.incr === 'function') {
      const key = getFunctionDailyKey(functionName);
      const count = await redis.incr(key);
      if (count === 1) await redis.expire(key, getSecondsUntilTashkentMidnight() + 60);
    }
  } catch (err) {
    logger.debug('aiRateLimiter: failed to record function Redis usage', { error: err.message });
  }
}

async function checkAIServiceLimit(functionName) {
  const globalCheck = await checkGlobalLimit();
  if (!globalCheck.allowed) return globalCheck;
  return checkFunctionLimit(functionName);
}

/**
 * Atomically checks and reserves global daily, global monthly, and per-function daily quotas (AI-05).
 * Uses Redis Lua when available, with atomic synchronous L1 fallback when Redis is unavailable.
 */
async function reserveAIServiceQuota(functionName, options = {}) {
  const nowMs = options.nowMs || Date.now();
  syncLocalCalendarResets(nowMs);
  const maxDaily = options.maxDaily || GLOBAL_LIMITS.DAILY;
  const maxMonthly = options.maxMonthly || GLOBAL_LIMITS.MONTHLY;
  const fnCfg = FUNCTION_LIMITS[functionName];
  const maxFnDaily = options.maxFunctionDaily || (fnCfg?.daily || 0);

  const dKey = getGlobalDailyKey(nowMs);
  const mKey = getGlobalMonthlyKey(nowMs);
  const fKey = getFunctionDailyKey(functionName || 'unknown', nowMs);
  const ttlD = getSecondsUntilTashkentMidnight(nowMs) + 60;
  const ttlM = getSecondsUntilTashkentNextMonth(nowMs) + 300;

  if (redis && typeof redis.eval === 'function') {
    try {
      const res = await redis.eval(
        RESERVE_THREE_LUA,
        3,
        dKey,
        mKey,
        fKey,
        String(maxDaily),
        String(maxMonthly),
        String(maxFnDaily),
        String(ttlD),
        String(ttlM)
      );
      if (Array.isArray(res) && Number(res[0]) === 1) {
        return {
          allowed: true,
          dailyUsed: Number(res[1]) || 0,
          monthlyUsed: Number(res[2]) || 0,
          functionUsed: Number(res[3]) || 0,
          reservation: {
            kind: 'service',
            backend: 'redis',
            functionName,
            dKey,
            mKey,
            fKey: maxFnDaily > 0 ? fKey : null,
            refunded: false,
          },
        };
      }
      if (Array.isArray(res) && Number(res[0]) === 0) {
        const reason = String(res[1] || 'daily_limit');
        const message = reason === 'monthly_limit'
          ? "⚠️ AI xizmati oylik limitga yetdi. Admin bilan bog'laning: @AvazovM"
          : (reason === 'function_daily_limit'
            ? `⚠️ "${functionName}" funksiyasi kunlik limitga yetdi.`
            : "⚠️ AI xizmati kunlik limitga yetdi. Ertaga qayta urinib ko'ring.");
        return { allowed: false, reason, message, reservation: null };
      }
    } catch (err) {
      logger.debug('aiRateLimiter: reserveAIServiceQuota Lua failed, using L1', { error: err.message });
    }
  }

  // Atomic synchronous L1 fallback (Node single-threaded event loop)
  if (localGlobalState.daily.count >= maxDaily) {
    return {
      allowed: false,
      reason: 'daily_limit',
      message: "⚠️ AI xizmati kunlik limitga yetdi. Ertaga qayta urinib ko'ring.",
      reservation: null,
    };
  }
  if (localGlobalState.monthly.count >= maxMonthly) {
    return {
      allowed: false,
      reason: 'monthly_limit',
      message: "⚠️ AI xizmati oylik limitga yetdi. Admin bilan bog'laning: @AvazovM",
      reservation: null,
    };
  }
  const fnCount = localGlobalState.byFunction[functionName] || 0;
  if (maxFnDaily > 0 && fnCount >= maxFnDaily) {
    return {
      allowed: false,
      reason: 'function_daily_limit',
      message: `⚠️ "${functionName}" funksiyasi kunlik limitga yetdi.`,
      reservation: null,
    };
  }

  localGlobalState.daily.count++;
  localGlobalState.monthly.count++;
  if (functionName && maxFnDaily > 0) {
    localGlobalState.byFunction[functionName] = fnCount + 1;
  }

  return {
    allowed: true,
    dailyUsed: localGlobalState.daily.count,
    monthlyUsed: localGlobalState.monthly.count,
    functionUsed: maxFnDaily > 0 ? localGlobalState.byFunction[functionName] : 0,
    reservation: {
      kind: 'service',
      backend: 'local',
      functionName,
      hasFn: Boolean(functionName && maxFnDaily > 0),
      refunded: false,
    },
  };
}

async function refundAIServiceQuota(reservation) {
  if (!reservation || reservation.kind !== 'service' || reservation.refunded) return;
  reservation.refunded = true;

  if (reservation.backend === 'redis' && redis && typeof redis.eval === 'function') {
    const ops = [
      redis.eval(REFUND_KEY_LUA, 1, reservation.dKey).catch(() => {}),
      redis.eval(REFUND_KEY_LUA, 1, reservation.mKey).catch(() => {}),
    ];
    if (reservation.fKey) {
      ops.push(redis.eval(REFUND_KEY_LUA, 1, reservation.fKey).catch(() => {}));
    }
    await Promise.all(ops);
    return;
  }

  if (reservation.backend === 'local') {
    localGlobalState.daily.count = Math.max(0, localGlobalState.daily.count - 1);
    localGlobalState.monthly.count = Math.max(0, localGlobalState.monthly.count - 1);
    if (reservation.hasFn && reservation.functionName) {
      localGlobalState.byFunction[reservation.functionName] = Math.max(
        0,
        (localGlobalState.byFunction[reservation.functionName] || 0) - 1
      );
    }
  }
}

async function reserveUserQuota(userId, isPremium = false, isAdmin = false, options = {}) {
  if (isAdmin && USER_LIMITS.ADMIN_UNLIMITED) {
    return { allowed: true, remaining: 9999, reservation: null };
  }
  const nowMs = options.nowMs || Date.now();
  const dailyMax = isPremium ? USER_LIMITS.PREMIUM_USER_DAILY : USER_LIMITS.FREE_USER_DAILY;
  const hourlyMax = USER_LIMITS.FREE_USER_HOURLY;
  const hKey = getUserHourlyKey(userId, nowMs);
  const dKey = getUserDailyKey(userId, nowMs);
  const ttlH = getSecondsUntilNextHour(nowMs) + 30;
  const ttlD = getSecondsUntilTashkentMidnight(nowMs) + 60;

  if (redis && typeof redis.eval === 'function') {
    try {
      const res = await redis.eval(
        RESERVE_USER_LUA,
        2,
        hKey,
        dKey,
        String(hourlyMax),
        String(dailyMax),
        String(ttlH),
        String(ttlD)
      );
      if (Array.isArray(res) && Number(res[0]) === 1) {
        const newD = Number(res[2]) || 0;
        return {
          allowed: true,
          remaining: Math.max(0, dailyMax - newD),
          reservation: { kind: 'user', backend: 'redis', userId, hKey, dKey, refunded: false },
        };
      }
      if (Array.isArray(res) && Number(res[0]) === 0) {
        const reason = String(res[1] || 'daily_user_limit');
        const ttl = Number(res[3]) || (reason === 'hourly_limit' ? 3600 : 86400);
        if (reason === 'hourly_limit') {
          return { allowed: false, reason, minutesLeft: Math.ceil(ttl / 60) || 1, remaining: 0, reservation: null };
        }
        return { allowed: false, reason, hoursLeft: Math.ceil(ttl / 3600) || 1, remaining: 0, reservation: null };
      }
    } catch (err) {
      logger.debug('aiRateLimiter: reserveUserQuota Lua failed, using L1', { error: err.message });
    }
  }

  let userLimit = localUserLimits.get(userId);
  if (!userLimit) {
    userLimit = {
      dailyCount: 0,
      hourlyCount: 0,
      dailyResetTime: nowMs + ttlD * 1000,
      hourlyResetTime: nowMs + ttlH * 1000,
    };
  }
  if (nowMs > userLimit.hourlyResetTime) {
    userLimit.hourlyCount = 0;
    userLimit.hourlyResetTime = nowMs + ttlH * 1000;
  }
  if (nowMs > userLimit.dailyResetTime) {
    userLimit.dailyCount = 0;
    userLimit.dailyResetTime = nowMs + ttlD * 1000;
  }
  if (userLimit.hourlyCount >= hourlyMax) {
    return { allowed: false, reason: 'hourly_limit', minutesLeft: Math.ceil((userLimit.hourlyResetTime - nowMs) / 60000) || 1, remaining: 0, reservation: null };
  }
  if (userLimit.dailyCount >= dailyMax) {
    return { allowed: false, reason: 'daily_user_limit', hoursLeft: Math.ceil((userLimit.dailyResetTime - nowMs) / 3600000) || 1, remaining: 0, reservation: null };
  }
  userLimit.hourlyCount++;
  userLimit.dailyCount++;
  localUserLimits.set(userId, userLimit);
  return {
    allowed: true,
    remaining: Math.max(0, dailyMax - userLimit.dailyCount),
    reservation: { kind: 'user', backend: 'local', userId, refunded: false },
  };
}

async function refundUserQuota(reservation) {
  if (!reservation || reservation.kind !== 'user' || reservation.refunded) return;
  reservation.refunded = true;
  if (reservation.backend === 'redis' && redis && typeof redis.eval === 'function') {
    await Promise.all([
      redis.eval(REFUND_KEY_LUA, 1, reservation.hKey).catch(() => {}),
      redis.eval(REFUND_KEY_LUA, 1, reservation.dKey).catch(() => {}),
    ]);
    return;
  }
  if (reservation.backend === 'local') {
    const userLimit = localUserLimits.get(reservation.userId);
    if (userLimit) {
      userLimit.hourlyCount = Math.max(0, userLimit.hourlyCount - 1);
      userLimit.dailyCount = Math.max(0, userLimit.dailyCount - 1);
      localUserLimits.set(reservation.userId, userLimit);
    }
  }
}

async function incrementAIUsage(functionName, success = true) {
  if (!success) return;
  await Promise.all([
    recordGlobalUsage(),
    recordFunctionUsage(functionName),
  ]);
  logger.info('ai:usage_increment', {
    function: functionName,
    dailyTotal: localGlobalState.daily.count,
    monthlyTotal: localGlobalState.monthly.count,
  });
}

function getAIUsageStats() {
  syncLocalCalendarResets();
  return {
    daily: {
      used: localGlobalState.daily.count,
      limit: localGlobalState.daily.maxDaily,
      remaining: Math.max(0, localGlobalState.daily.maxDaily - localGlobalState.daily.count),
      date: localGlobalState.daily.date,
    },
    monthly: {
      used: localGlobalState.monthly.count,
      limit: localGlobalState.monthly.maxMonthly,
      remaining: Math.max(0, localGlobalState.monthly.maxMonthly - localGlobalState.monthly.count),
      month: localGlobalState.monthly.month + 1,
      year: localGlobalState.monthly.year,
    },
    byFunction: { ...localGlobalState.byFunction },
  };
}

/**
 * Checks if a standard user has available AI quota.
 */
async function checkUserLimit(userId, isPremium = false, isAdmin = false) {
  if (isAdmin && USER_LIMITS.ADMIN_UNLIMITED) {
    return { allowed: true, remaining: 9999 };
  }

  const dailyMax = isPremium ? USER_LIMITS.PREMIUM_USER_DAILY : USER_LIMITS.FREE_USER_DAILY;
  const hourlyMax = USER_LIMITS.FREE_USER_HOURLY;
  const now = Date.now();

  try {
    if (redis && typeof redis.get === 'function') {
      const dailyKey = getUserDailyKey(userId);
      const hourlyKey = getUserHourlyKey(userId);

      const [dailyVal, hourlyVal] = await Promise.all([
        redis.get(dailyKey),
        redis.get(hourlyKey),
      ]);

      const dailyCount = parseInt(dailyVal || '0', 10);
      const hourlyCount = parseInt(hourlyVal || '0', 10);

      if (hourlyCount >= hourlyMax) {
        let ttlSeconds = 3600;
        try {
          if (typeof redis.ttl === 'function') {
            const ttl = await redis.ttl(hourlyKey);
            if (ttl > 0) ttlSeconds = ttl;
          }
        } catch {}
        return {
          allowed: false,
          reason: 'hourly_limit',
          minutesLeft: Math.ceil(ttlSeconds / 60) || 1,
          remaining: 0,
        };
      }

      if (dailyCount >= dailyMax) {
        let ttlSeconds = 86400;
        try {
          if (typeof redis.ttl === 'function') {
            const ttl = await redis.ttl(dailyKey);
            if (ttl > 0) ttlSeconds = ttl;
          }
        } catch {}
        return {
          allowed: false,
          reason: 'daily_user_limit',
          hoursLeft: Math.ceil(ttlSeconds / 3600) || 1,
          remaining: 0,
        };
      }

      return {
        allowed: true,
        remaining: Math.max(0, dailyMax - dailyCount),
      };
    }
  } catch (err) {
    logger.debug('aiRateLimiter: Redis error, falling back to L1 TTLMap', { error: err.message });
  }

  let userLimit = localUserLimits.get(userId);
  if (!userLimit) {
    return { allowed: true, remaining: dailyMax };
  }

  if (now > userLimit.hourlyResetTime) {
    userLimit.hourlyCount = 0;
    userLimit.hourlyResetTime = now + 60 * 60 * 1000;
  }
  if (now > userLimit.dailyResetTime) {
    userLimit.dailyCount = 0;
    userLimit.dailyResetTime = now + 24 * 60 * 60 * 1000;
  }

  if (userLimit.hourlyCount >= hourlyMax) {
    const minutesLeft = Math.ceil((userLimit.hourlyResetTime - now) / 60000);
    return { allowed: false, reason: 'hourly_limit', minutesLeft, remaining: 0 };
  }

  if (userLimit.dailyCount >= dailyMax) {
    const hoursLeft = Math.ceil((userLimit.dailyResetTime - now) / 3600000);
    return { allowed: false, reason: 'daily_user_limit', hoursLeft, remaining: 0 };
  }

  return {
    allowed: true,
    remaining: Math.max(0, dailyMax - userLimit.dailyCount),
  };
}

/**
 * Records a successful AI call by a user.
 */
async function recordUserUsage(userId) {
  const now = Date.now();

  let userLimit = localUserLimits.get(userId);
  if (!userLimit) {
    userLimit = {
      dailyCount: 0,
      hourlyCount: 0,
      dailyResetTime: now + 24 * 60 * 60 * 1000,
      hourlyResetTime: now + 60 * 60 * 1000,
    };
  }
  userLimit.dailyCount++;
  userLimit.hourlyCount++;
  localUserLimits.set(userId, userLimit);

  try {
    if (redis && typeof redis.incr === 'function') {
      const dailyKey = getUserDailyKey(userId);
      const hourlyKey = getUserHourlyKey(userId);

      const [dCount, hCount] = await Promise.all([
        redis.incr(dailyKey),
        redis.incr(hourlyKey),
      ]);

      if (dCount === 1) await redis.expire(dailyKey, getSecondsUntilTashkentMidnight() + 60);
      if (hCount === 1) await redis.expire(hourlyKey, getSecondsUntilNextHour() + 30);
    }
  } catch (err) {
    logger.debug('aiRateLimiter: failed to record Redis usage', { error: err.message });
  }
}

/**
 * Checks admin rate limit and cooldown (Redis-backed with L1 TTLMap fallback).
 */
async function checkAdminAILimit(adminId) {
  const now = Date.now();

  try {
    if (redis && typeof redis.get === 'function') {
      const hourlyKey = `ai:quota:admin:${adminId}:hourly`;
      const dailyKey = `ai:quota:admin:${adminId}:daily`;
      const cooldownKey = `ai:quota:admin:${adminId}:cooldown`;

      const [cooldownVal, hourlyVal, dailyVal] = await Promise.all([
        redis.get(cooldownKey),
        redis.get(hourlyKey),
        redis.get(dailyKey),
      ]);

      if (cooldownVal) {
        let waitTime = ADMIN_AI_LIMITS.COOLDOWN_SECONDS;
        try {
          if (typeof redis.ttl === 'function') {
            const ttl = await redis.ttl(cooldownKey);
            if (ttl > 0 && ttl <= ADMIN_AI_LIMITS.COOLDOWN_SECONDS) waitTime = ttl;
          }
        } catch {}
        return {
          allowed: false,
          reason: 'cooldown',
          waitTime,
          message: `⏳ Iltimos, ${waitTime} soniya kuting (so'rovlar oralig'i).`,
        };
      }

      const hourlyCount = parseInt(hourlyVal || '0', 10);
      const dailyCount = parseInt(dailyVal || '0', 10);

      if (hourlyCount >= ADMIN_AI_LIMITS.HOURLY_LIMIT) {
        let minutesLeft = 60;
        try {
          if (typeof redis.ttl === 'function') {
            const ttl = await redis.ttl(hourlyKey);
            if (ttl > 0) minutesLeft = Math.ceil(ttl / 60);
          }
        } catch {}
        return {
          allowed: false,
          reason: 'hourly_limit',
          minutesLeft,
          message: `⚠️ Soatlik limit tugadi (${ADMIN_AI_LIMITS.HOURLY_LIMIT} ta). ${minutesLeft} daqiqadan keyin qayta urinib ko'ring.`,
        };
      }

      if (dailyCount >= ADMIN_AI_LIMITS.DAILY_LIMIT) {
        let hoursLeft = 24;
        try {
          if (typeof redis.ttl === 'function') {
            const ttl = await redis.ttl(dailyKey);
            if (ttl > 0) hoursLeft = Math.ceil(ttl / 3600);
          }
        } catch {}
        return {
          allowed: false,
          reason: 'daily_limit',
          hoursLeft,
          message: `⚠️ Kunlik limit tugadi (${ADMIN_AI_LIMITS.DAILY_LIMIT} ta). Ertaga qayta urinib ko'ring.`,
        };
      }

      return {
        allowed: true,
        remaining: Math.max(0, ADMIN_AI_LIMITS.DAILY_LIMIT - dailyCount),
      };
    }
  } catch (err) {
    logger.debug('aiRateLimiter: admin Redis read error, using L1', { error: err.message });
  }

  const limitState = localAdminLimits.get(adminId) || {
    hourlyCount: 0,
    dailyCount: 0,
    lastRequestTime: 0,
    hourlyResetTime: now + 60 * 60 * 1000,
    dailyResetTime: now + 24 * 60 * 60 * 1000,
  };

  if (now > limitState.hourlyResetTime) {
    limitState.hourlyCount = 0;
    limitState.hourlyResetTime = now + 60 * 60 * 1000;
  }
  if (now > limitState.dailyResetTime) {
    limitState.dailyCount = 0;
    limitState.dailyResetTime = now + 24 * 60 * 60 * 1000;
  }

  const timeSinceLast = (now - limitState.lastRequestTime) / 1000;
  if (timeSinceLast < ADMIN_AI_LIMITS.COOLDOWN_SECONDS) {
    const waitTime = Math.ceil(ADMIN_AI_LIMITS.COOLDOWN_SECONDS - timeSinceLast);
    return {
      allowed: false,
      reason: 'cooldown',
      waitTime,
      message: `⏳ Iltimos, ${waitTime} soniya kuting (so'rovlar oralig'i).`,
    };
  }

  if (limitState.hourlyCount >= ADMIN_AI_LIMITS.HOURLY_LIMIT) {
    const minutesLeft = Math.ceil((limitState.hourlyResetTime - now) / 60000);
    return {
      allowed: false,
      reason: 'hourly_limit',
      minutesLeft,
      message: `⚠️ Soatlik limit tugadi (${ADMIN_AI_LIMITS.HOURLY_LIMIT} ta). ${minutesLeft} daqiqadan keyin qayta urinib ko'ring.`,
    };
  }

  if (limitState.dailyCount >= ADMIN_AI_LIMITS.DAILY_LIMIT) {
    const hoursLeft = Math.ceil((limitState.dailyResetTime - now) / 3600000);
    return {
      allowed: false,
      reason: 'daily_limit',
      hoursLeft,
      message: `⚠️ Kunlik limit tugadi (${ADMIN_AI_LIMITS.DAILY_LIMIT} ta). Ertaga qayta urinib ko'ring.`,
    };
  }

  return {
    allowed: true,
    remaining: Math.max(0, ADMIN_AI_LIMITS.DAILY_LIMIT - limitState.dailyCount),
  };
}

/**
 * Records admin AI usage in both L1 cache and Redis.
 */
async function recordAdminAIUsage(adminId) {
  const now = Date.now();
  let limitState = localAdminLimits.get(adminId);
  if (!limitState) {
    limitState = {
      hourlyCount: 0,
      dailyCount: 0,
      lastRequestTime: now,
      hourlyResetTime: now + 60 * 60 * 1000,
      dailyResetTime: now + 24 * 60 * 60 * 1000,
    };
  }
  limitState.hourlyCount++;
  limitState.dailyCount++;
  limitState.lastRequestTime = now;
  localAdminLimits.set(adminId, limitState);

  try {
    if (redis && typeof redis.incr === 'function') {
      const hourlyKey = `ai:quota:admin:${adminId}:hourly`;
      const dailyKey = `ai:quota:admin:${adminId}:daily`;
      const cooldownKey = `ai:quota:admin:${adminId}:cooldown`;

      const [hCount, dCount] = await Promise.all([
        redis.incr(hourlyKey),
        redis.incr(dailyKey),
        redis.set(cooldownKey, '1', 'EX', ADMIN_AI_LIMITS.COOLDOWN_SECONDS),
      ]);
      if (hCount === 1) await redis.expire(hourlyKey, 3600);
      if (dCount === 1) await redis.expire(dailyKey, 86400);
    }
  } catch (err) {
    logger.debug('aiRateLimiter: failed to record admin Redis usage', { error: err.message });
  }
}

/**
 * Returns admin AI quota statistics.
 */
async function getAdminAIStats(adminId) {
  const now = Date.now();
  const local = localAdminLimits.get(adminId) || {
    hourlyCount: 0,
    dailyCount: 0,
    lastRequestTime: 0,
    hourlyResetTime: now + 60 * 60 * 1000,
    dailyResetTime: now + 24 * 60 * 60 * 1000,
  };

  let hourlyUsed = local.hourlyCount;
  let dailyUsed = local.dailyCount;

  try {
    if (redis && typeof redis.get === 'function') {
      const [hVal, dVal] = await Promise.all([
        redis.get(`ai:quota:admin:${adminId}:hourly`),
        redis.get(`ai:quota:admin:${adminId}:daily`),
      ]);
      if (hVal !== null && hVal !== undefined) hourlyUsed = parseInt(hVal, 10) || 0;
      if (dVal !== null && dVal !== undefined) dailyUsed = parseInt(dVal, 10) || 0;
    }
  } catch {}

  return {
    hourly: {
      used: hourlyUsed,
      limit: ADMIN_AI_LIMITS.HOURLY_LIMIT,
      remaining: Math.max(0, ADMIN_AI_LIMITS.HOURLY_LIMIT - hourlyUsed),
    },
    daily: {
      used: dailyUsed,
      limit: ADMIN_AI_LIMITS.DAILY_LIMIT,
      remaining: Math.max(0, ADMIN_AI_LIMITS.DAILY_LIMIT - dailyUsed),
    },
  };
}

module.exports = {
  USER_LIMITS,
  ADMIN_AI_LIMITS,
  GLOBAL_LIMITS,
  FUNCTION_LIMITS,
  getTashkentNow,
  getTashkentDateKey,
  getTashkentMonthKey,
  getTashkentHourKey,
  getSecondsUntilTashkentMidnight,
  getSecondsUntilTashkentNextMonth,
  getSecondsUntilNextHour,
  checkGlobalLimit,
  recordGlobalUsage,
  checkFunctionLimit,
  recordFunctionUsage,
  checkAIServiceLimit,
  reserveAIServiceQuota,
  refundAIServiceQuota,
  incrementAIUsage,
  getAIUsageStats,
  checkUserLimit,
  recordUserUsage,
  reserveUserQuota,
  refundUserQuota,
  checkAdminAILimit,
  recordAdminAIUsage,
  getAdminAIStats,
};
