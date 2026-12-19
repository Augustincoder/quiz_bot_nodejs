'use strict';

require('dotenv').config();
const Redis = require('ioredis');
const logger = require('../core/logger');

/**
 * Resolves Redis TLS configuration with strict verification by default for rediss:// (SEC-01).
 * @param {string} redisUrl
 * @param {object} [env]
 * @returns {object|undefined}
 */
function resolveRedisTlsConfig(redisUrl, env = process.env) {
  if (!String(redisUrl || '').startsWith('rediss://')) return undefined;
  const rejectUnauthorized = env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false';
  return {
    rejectUnauthorized,
    ca: env.REDIS_TLS_CA || undefined,
  };
}

let redisConnection;

if (!process.env.REDIS_URL) {
  const EventEmitter = require('events');
  const dummy = new EventEmitter();
  dummy.isDummy = true;
  const inMemoryStore = new Map();
  const inMemoryTimers = new Map();

  const clearKeyTimer = (k) => {
    const t = inMemoryTimers.get(k);
    if (t) {
      clearTimeout(t);
      inMemoryTimers.delete(k);
    }
  };

  const evictIfFull = (k) => {
    if (!inMemoryStore.has(k) && inMemoryStore.size >= 5000) {
      const oldestKey = inMemoryStore.keys().next().value;
      if (oldestKey !== undefined) {
        clearKeyTimer(oldestKey);
        inMemoryStore.delete(oldestKey);
      }
    }
  };

  dummy.get = async (k) => inMemoryStore.get(k) ?? null;
  dummy.getBuffer = async (k) => inMemoryStore.get(k) ?? null;
  dummy.ttl = async (k) => (inMemoryStore.has(k) ? 3600 : -2);
  dummy.set = async (k, v, ...args) => {
    clearKeyTimer(k);
    evictIfFull(k);
    inMemoryStore.set(k, String(v));
    if (args.length >= 2) {
      const mode = String(args[0]).toUpperCase();
      const val = Number(args[1]);
      if (mode === 'EX' && val > 0) {
        dummy.expire(k, val);
      } else if (mode === 'PX' && val > 0) {
        dummy.pexpire(k, val);
      }
    }
    return 'OK';
  };
  dummy.del = async (...keys) => {
    const flat = Array.isArray(keys[0]) ? keys[0] : keys;
    let count = 0;
    for (const k of flat) {
      if (!k) continue;
      clearKeyTimer(k);
      if (inMemoryStore.delete(k)) count++;
    }
    return count;
  };
  dummy.pipeline = dummy.multi = () => {
    const queue = [];
    const chain = {
      get: (k) => { queue.push(async () => [null, await dummy.get(k)]); return chain; },
      set: (k, v, ...args) => { queue.push(async () => [null, await dummy.set(k, v, ...args)]); return chain; },
      del: (...k) => { queue.push(async () => [null, await dummy.del(...k)]); return chain; },
      incr: (k) => { queue.push(async () => [null, await dummy.incr(k)]); return chain; },
      pexpire: (k, ms) => { queue.push(async () => [null, await dummy.pexpire(k, ms)]); return chain; },
      expire: (k, sec) => { queue.push(async () => [null, await dummy.expire(k, sec)]); return chain; },
      ttl: (k) => { queue.push(async () => [null, await dummy.ttl(k)]); return chain; },
      exec: async () => {
        const results = [];
        for (const op of queue) {
          results.push(await op());
        }
        return results;
      }
    };
    return chain;
  };
  dummy.keys = async (pattern = '*') => {
    const all = Array.from(inMemoryStore.keys());
    if (pattern === '*' || !pattern) return all;
    const escaped = String(pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const regex = new RegExp(`^${escaped}$`);
    return all.filter(k => regex.test(k));
  };
  dummy.scanStream = (options = {}) => {
    const stream = new EventEmitter();
    const match = options.match || '*';
    const chunkSize = Number(options.count) > 0 ? Number(options.count) : 100;
    let paused = false;
    let cursor = 0;
    let matched = null;

    const flushNext = () => {
      if (paused || !matched) return;
      if (cursor >= matched.length) {
        stream.emit('end');
        return;
      }
      const batch = matched.slice(cursor, cursor + chunkSize);
      cursor += chunkSize;
      stream.emit('data', batch);
      if (!paused) {
        setImmediate(flushNext);
      }
    };

    setImmediate(async () => {
      try {
        matched = await dummy.keys(match);
        flushNext();
      } catch (err) {
        stream.emit('error', err);
      }
    });
    stream.pause = () => { paused = true; };
    stream.resume = () => {
      if (paused) {
        paused = false;
        setImmediate(flushNext);
      }
    };
    return stream;
  };
  dummy.incr = async (k) => {
    evictIfFull(k);
    const val = (Number(inMemoryStore.get(k)) || 0) + 1;
    inMemoryStore.set(k, String(val));
    return val;
  };
  dummy.pexpire = async (k, ms) => {
    clearKeyTimer(k);
    if (ms > 0 && inMemoryStore.has(k)) {
      const t = setTimeout(() => {
        inMemoryStore.delete(k);
        inMemoryTimers.delete(k);
      }, ms);
      if (t.unref) t.unref();
      inMemoryTimers.set(k, t);
    }
    return 1;
  };
  dummy.expire = async (k, sec) => dummy.pexpire(k, Number(sec) * 1000);
  dummy.exists = async (k) => inMemoryStore.has(k) ? 1 : 0;
  dummy.sadd = async (k, ...members) => {
    let set = inMemoryStore.get(k);
    if (!(set instanceof Set)) {
      evictIfFull(k);
      set = new Set();
      inMemoryStore.set(k, set);
    }
    let added = 0;
    for (const m of members) {
      if (!set.has(String(m))) {
        set.add(String(m));
        added++;
      }
    }
    return added;
  };
  dummy.sismember = async (k, member) => {
    const set = inMemoryStore.get(k);
    return (set instanceof Set && set.has(String(member))) ? 1 : 0;
  };
  dummy.srem = async (k, ...members) => {
    const set = inMemoryStore.get(k);
    if (!(set instanceof Set)) return 0;
    let removed = 0;
    for (const m of members) {
      if (set.delete(String(m))) removed++;
    }
    return removed;
  };
  dummy.scard = async (k) => {
    const set = inMemoryStore.get(k);
    return set instanceof Set ? set.size : 0;
  };
  dummy.smembers = async (k) => {
    const set = inMemoryStore.get(k);
    return set instanceof Set ? Array.from(set) : [];
  };
  dummy.mget = async (...keys) => {
    const flat = Array.isArray(keys[0]) ? keys[0] : keys;
    return flat.map(k => inMemoryStore.get(k) ?? null);
  };
  dummy.quit = async () => 'OK';
  dummy.ping = async () => 'PONG';
  dummy.createWorkerConnection = () => null;
  dummy.createProducerConnection = () => null;
  redisConnection = dummy;
} else {
  const isSecureRedis = process.env.REDIS_URL.startsWith('rediss://');

  const isTransientNetworkError = (err) => {
    const msg = (err?.message || '').toLowerCase();
    const code = (err?.code || '').toUpperCase();
    return ['EPIPE', 'ECONNRESET', 'ETIMEDOUT'].some((target) => code === target || msg.includes(target.toLowerCase())) ||
      msg.includes('connection is closed');
  };

  const baseOptions = {
    family: 4, // Force IPv4 (avoids IPv6 connection timeouts on Render and cloud hosts)
    connectTimeout: 10000,
    keepAlive: 10000, // 10s TCP keep-alive
    autoResendUnfulfilledCommands: true,
    retryStrategy(times) {
      return Math.min(times * 150, 3000);
    },
    reconnectOnError(err) {
      const targetErrors = ['READONLY', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'];
      if (targetErrors.some((code) => err?.message?.includes(code) || err?.code === code)) {
        return 2; // Reconnect and resend failed command
      }
      return false;
    },
  };

  if (isSecureRedis) {
    const tlsConfig = resolveRedisTlsConfig(process.env.REDIS_URL, process.env);
    baseOptions.tls = tlsConfig;
    if (!tlsConfig.rejectUnauthorized) {
      logger.warn('⚠️ SECURITY WARNING: REDIS_TLS_REJECT_UNAUTHORIZED=false. Redis TLS certificate verification is bypassed.');
    }
  }

  // Primary connection for caching, sessions, and rate-limiting
  redisConnection = new Redis(process.env.REDIS_URL, {
    ...baseOptions,
    maxRetriesPerRequest: 3,
  });

  redisConnection.on('error', (err) => {
    if (isTransientNetworkError(err)) {
      logger.warn('⚠️ Redis vaqtinchalik uzilish (qayta ulanmoqda):', { error: err.message });
    } else {
      logger.error('❌ Redis Xatosi:', { error: err.message });
    }
  });

  redisConnection.on('connect', () => {
    logger.info(`✅ Redis muvaffaqiyatli ulandi! (SSL: ${isSecureRedis ? 'Yoniq' : "O'chiq"})`);
  });

  // Application-level Heartbeat: Ping every 30s to keep cloud proxies and Redis server timeouts active
  let _heartbeatTimer = setInterval(() => {
    if (redisConnection && redisConnection.status === 'ready') {
      redisConnection.ping().catch(() => {});
    }
  }, 30000);
  if (_heartbeatTimer.unref) _heartbeatTimer.unref();

  const originalQuit = redisConnection.quit.bind(redisConnection);
  redisConnection.quit = async () => {
    if (_heartbeatTimer) {
      clearInterval(_heartbeatTimer);
      _heartbeatTimer = null;
    }
    return originalQuit();
  };

  // Dedicated producer connection factory for BullMQ Queue (QUE-11: fail fast instead of hanging)
  redisConnection.createProducerConnection = () => {
    const producerClient = new Redis(process.env.REDIS_URL, {
      ...baseOptions,
      maxRetriesPerRequest: 3,
    });

    producerClient.on('error', (err) => {
      if (isTransientNetworkError(err)) {
        logger.warn('⚠️ Redis Producer vaqtinchalik uzilish (qayta ulanmoqda):', { error: err.message });
      } else {
        logger.error('❌ Redis Producer Xatosi:', { error: err.message });
      }
    });

    return producerClient;
  };

  // Dedicated worker connection factory for BullMQ (requires maxRetriesPerRequest: null)
  redisConnection.createWorkerConnection = () => {
    const workerClient = new Redis(process.env.REDIS_URL, {
      ...baseOptions,
      maxRetriesPerRequest: null,
    });

    workerClient.on('error', (err) => {
      if (isTransientNetworkError(err)) {
        logger.warn('⚠️ Redis Worker vaqtinchalik uzilish (qayta ulanmoqda):', { error: err.message });
      } else {
        logger.error('❌ Redis Worker Xatosi:', { error: err.message });
      }
    });

    return workerClient;
  };
}

redisConnection.resolveRedisTlsConfig = resolveRedisTlsConfig;

module.exports = redisConnection;