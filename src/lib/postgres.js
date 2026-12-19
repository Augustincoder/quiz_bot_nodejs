'use strict';

require('dotenv').config();
const { Pool } = require('pg');
const { CircuitBreaker } = require('../core/circuitBreaker');
const logger = require('../core/logger');

const databaseUrl = process.env.DATABASE_URL ? String(process.env.DATABASE_URL).trim() : '';

let pool = null;

const postgresBreaker = new CircuitBreaker({
  name: 'postgres',
  failureThreshold: 4,
  resetTimeoutMs: 30000,
});

const TRANSIENT_NET_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

const TRANSIENT_PG_CODES = new Set(['57P01', '57P02', '57P03', '53300', '53400']);

/**
 * Determines whether a PostgreSQL error represents a transient connection/infrastructure
 * failure rather than an application-level SQL/constraint error (e.g. 23505, 22P02, 42P01).
 */
function isTransientPgError(err) {
  if (!err) return false;
  const code = String(err.code || err.cause?.code || '').trim();
  if (TRANSIENT_NET_CODES.has(code)) return true;
  if (code.startsWith('08') || TRANSIENT_PG_CODES.has(code)) return true;

  const msg = String(err.message || '');
  if (
    /timeout/i.test(msg) ||
    msg.includes('Connection terminated') ||
    msg.includes('Client has encountered a connection error')
  ) {
    return true;
  }
  return false;
}

function isPostgresAvailable() {
  if (!pool || !databaseUrl) return false;
  return postgresBreaker.isAvailable();
}

/**
 * Resolves PostgreSQL SSL configuration with strict defaults in production (SEC-01).
 * @param {string} connectionString
 * @param {object} [env]
 * @returns {object|false}
 */
function resolvePostgresSslConfig(connectionString, env = process.env) {
  const url = String(connectionString || '');
  const needsSsl =
    url.includes('sslmode=require') ||
    url.includes('sslmode=verify-full') ||
    url.includes('addon.code.run') ||
    url.includes('northflank.app') ||
    env.DB_SSL === 'true';

  if (!needsSsl) return false;

  const isProd = env.NODE_ENV === 'production';
  const rejectUnauthorized = env.DB_SSL_REJECT_UNAUTHORIZED !== undefined
    ? env.DB_SSL_REJECT_UNAUTHORIZED !== 'false'
    : isProd;

  return {
    rejectUnauthorized,
    ca: env.DB_SSL_CA || undefined,
  };
}

if (!databaseUrl) {
  logger.warn('DATABASE_URL is not set in environment. PostgreSQL disabled; running in offline/in-memory mode.');
} else {
  try {
    let normalizedUrl = databaseUrl;
    if (normalizedUrl.includes('sslmode=require') && !normalizedUrl.includes('uselibpqcompat=true')) {
      normalizedUrl += (normalizedUrl.includes('?') ? '&' : '?') + 'uselibpqcompat=true';
    }

    const sslConfig = resolvePostgresSslConfig(normalizedUrl, process.env);
    if (sslConfig && !sslConfig.rejectUnauthorized) {
      logger.warn('SECURITY WARNING: PostgreSQL SSL enabled with rejectUnauthorized=false (set DB_SSL_REJECT_UNAUTHORIZED=true and DB_SSL_CA to enforce strict certificate verification).');
    }

    pool = new Pool({
      connectionString: normalizedUrl,
      ssl: sslConfig,
      max: parseInt(process.env.DB_POOL_MAX, 10) || 8,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000, // 5s connection timeout
      query_timeout: 10000,
      statement_timeout: 10000,
      keepAlive: true,
    });

    pool.on('error', (err) => {
      logger.error('Unexpected error on idle PostgreSQL client:', { error: err.message });
    });
  } catch (err) {
    logger.error('PostgreSQL Pool initialization failed:', { error: err.message });
  }
}

/**
 * Execute a parameterized SQL query with CircuitBreaker protection & metrics
 */
async function query(text, params = []) {
  if (!pool || !databaseUrl) {
    throw new Error('PostgreSQL pool is not initialized');
  }

  if (!postgresBreaker.canAttempt()) {
    throw new Error('CircuitBreaker:postgres is OPEN (PostgreSQL temporarily unavailable)');
  }

  const start = Date.now();
  try {
    const res = await pool.query(text, params);
    postgresBreaker.recordSuccess();
    const duration = Date.now() - start;
    if (duration > 1500) {
      logger.warn('Slow PostgreSQL query detected:', { duration, query: text.slice(0, 100) });
    }
    return res;
  } catch (err) {
    const duration = Date.now() - start;
    if (isTransientPgError(err)) {
      postgresBreaker.recordFailure(err);
    } else {
      // Non-transient SQL error proves PostgreSQL is reachable and responding
      postgresBreaker.recordSuccess();
    }
    logger.error('PostgreSQL query error:', { error: err.message, code: err.code, query: text.slice(0, 100), duration });
    throw err;
  }
}

/**
 * Execute a block of queries inside an atomic transaction (BEGIN ... COMMIT / ROLLBACK)
 */
async function withTransaction(callback) {
  if (!pool || !databaseUrl) {
    throw new Error('PostgreSQL pool is not initialized');
  }
  if (!postgresBreaker.canAttempt()) {
    throw new Error('CircuitBreaker:postgres is OPEN (PostgreSQL temporarily unavailable)');
  }
  let client = null;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    postgresBreaker.recordSuccess();
    return result;
  } catch (err) {
    if (client) {
      await client.query('ROLLBACK').catch(() => {});
    }
    if (isTransientPgError(err)) {
      postgresBreaker.recordFailure(err);
    } else {
      // Non-transient SQL error proves PostgreSQL is reachable and responding
      postgresBreaker.recordSuccess();
    }
    throw err;
  } finally {
    if (client) {
      client.release();
    }
  }
}

module.exports = {
  pool,
  query,
  withTransaction,
  isPostgresAvailable,
  isTransientPgError,
  resolvePostgresSslConfig,
  postgresBreaker,
};
