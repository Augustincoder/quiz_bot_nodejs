'use strict';

const express = require('express');
const postgres = require('../lib/postgres');
const redisConnection = require('../services/redisService');
const rustBridge = require('../services/rustBridge');

async function evaluateReadiness() {
  const isProd = process.env.NODE_ENV === 'production';
  const hasDbUrl = Boolean(process.env.DATABASE_URL && String(process.env.DATABASE_URL).trim());
  const hasRedisUrl = Boolean(process.env.REDIS_URL && String(process.env.REDIS_URL).trim());

  let pgOk = false;
  let pgError = null;
  if (hasDbUrl && postgres.isPostgresAvailable()) {
    try {
      await postgres.query('SELECT 1 AS ready_probe');
      pgOk = true;
    } catch (err) {
      pgError = err.message;
    }
  } else if (!hasDbUrl) {
    pgError = 'DATABASE_URL not configured';
  } else {
    pgError = `PostgreSQL circuit breaker is ${postgres.postgresBreaker?.getState?.().state || 'OPEN'}`;
  }

  let redisOk = false;
  let redisMode = 'disabled';
  if (hasRedisUrl && redisConnection && !redisConnection.isDummy) {
    try {
      if (typeof redisConnection.ping === 'function') {
        const pong = await redisConnection.ping();
        redisOk = pong === 'PONG' || Boolean(pong);
        redisMode = redisOk ? 'connected' : 'unresponsive';
      } else {
        redisOk = redisConnection.status === 'ready';
        redisMode = redisConnection.status || 'unknown';
      }
    } catch (err) {
      redisMode = `error: ${err.message}`;
    }
  } else {
    redisMode = hasRedisUrl ? 'dummy_fallback' : 'standalone_no_redis';
  }

  const requireRedis = process.env.STRICT_INFRA_CHECKS === 'true' || (isProd && process.env.REQUIRE_REDIS === 'true');
  const requirePg = Boolean(hasDbUrl) || isProd;

  const ready = (!requirePg || pgOk) && (!requireRedis || redisOk);
  const degraded = !pgOk || (hasRedisUrl && !redisOk) || (isProd && !hasRedisUrl);

  return {
    ready,
    degraded,
    checks: {
      postgres: { ok: pgOk, configured: hasDbUrl, breaker: postgres.postgresBreaker?.getState?.().state || 'UNKNOWN', error: pgError },
      redis: { ok: redisOk, configured: hasRedisUrl, mode: redisMode },
      rustCore: { available: Boolean(rustBridge?.isAvailable?.()) },
    },
  };
}

function createHealthRouter() {
  const router = express.Router();

  // Liveness: process & Express event loop are alive
  router.get('/health/live', (_, res) => {
    return res.status(200).json({
      status: 'live',
      uptimeSec: Math.floor(process.uptime()),
    });
  });

  // Readiness: external dependencies (PostgreSQL, Redis) verified
  router.get('/health/ready', async (_, res) => {
    const state = await evaluateReadiness();
    return res.status(state.ready ? 200 : 503).json({
      status: state.ready ? 'ready' : 'not_ready',
      degraded: state.degraded,
      uptimeSec: Math.floor(process.uptime()),
      checks: state.checks,
    });
  });

  // Backward-compatible summary health endpoint
  router.get('/health', async (_, res) => {
    const state = await evaluateReadiness();
    return res.status(200).json({
      status: 'ok',
      degraded: state.degraded,
      ready: state.ready,
    });
  });

  return router;
}

module.exports = {
  createHealthRouter,
  evaluateReadiness,
};
