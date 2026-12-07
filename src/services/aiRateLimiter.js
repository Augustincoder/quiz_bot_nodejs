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

// Bounded local L1 fallback caches
const localUserLimits = new TTLMap(24 * 60 * 60 * 1000, 2000);
const localAdminLimits = new TTLMap(24 * 60 * 60 * 1000, 500);

const localGlobalState = {
  daily: { count: 0, date: new Date().toDateString(), maxDaily: GLOBAL_LIMITS.DAILY },
  monthly: { count: 0, month: new Date().getMonth(), year: new Date().getFullYear(), maxMonthly: GLOBAL_LIMITS.MONTHLY },
  byFunction: {
    explainMistakes: 0,
    generateQuiz: 0,
    analyzeEssay: 0,
    generateFromImage: 0,
    adaptiveQuiz: 0,
  },
};

function syncLocalCalendarResets() {
  const now = new Date();
  const today = now.toDateString();
  const currentMonth = now.getMonth();
  const currentYear = now.getFullYear();

  if (localGlobalState.daily.date !== today) {
    localGlobalState.daily = { count: 0, date: today, maxDaily: GLOBAL_LIMITS.DAILY };
    for (const key of Object.keys(localGlobalState.byFunction)) {
      localGlobalState.byFunction[key] = 0;
    }
  }

  if (localGlobalState.monthly.month !== currentMonth || localGlobalState.monthly.year !== currentYear) {
    localGlobalState.monthly = {
      count: 0,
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
        redis.get('ai:quota:global:daily'),
        redis.get('ai:quota:global:monthly'),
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
      const [dCount, mCount] = await Promise.all([
        redis.incr('ai:quota:global:daily'),
        redis.incr('ai:quota:global:monthly'),
      ]);
      if (dCount === 1) await redis.expire('ai:quota:global:daily', 86400);
      if (mCount === 1) await redis.expire('ai:quota:global:monthly', 30 * 86400);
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
      const val = await redis.get(`ai:quota:fn:${functionName}:daily`);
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
      const key = `ai:quota:fn:${functionName}:daily`;
      const count = await redis.incr(key);
      if (count === 1) await redis.expire(key, 86400);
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
      const dailyKey = `ai:quota:daily:${userId}`;
      const hourlyKey = `ai:quota:hourly:${userId}`;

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
      const dailyKey = `ai:quota:daily:${userId}`;
      const hourlyKey = `ai:quota:hourly:${userId}`;

      const [dCount, hCount] = await Promise.all([
        redis.incr(dailyKey),
        redis.incr(hourlyKey),
      ]);

      if (dCount === 1) await redis.expire(dailyKey, 24 * 3600);
      if (hCount === 1) await redis.expire(hourlyKey, 3600);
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
  checkGlobalLimit,
  recordGlobalUsage,
  checkFunctionLimit,
  recordFunctionUsage,
  checkAIServiceLimit,
  incrementAIUsage,
  getAIUsageStats,
  checkUserLimit,
  recordUserUsage,
  checkAdminAILimit,
  recordAdminAIUsage,
  getAdminAIStats,
};
