'use strict';

/**
 * Telegram Network Resilience & Error Classification
 *
 * - Retries transient socket/TLS disconnects (ECONNRESET, EPIPE, ETIMEDOUT, etc.)
 * - Provides a LIFO keepAlive HTTPS agent tuned for api.telegram.org
 * - Classifies terminal Telegram delivery blocks (403 blocked, deactivated, chat not found)
 */

const https = require('https');
const logger = require('./logger');

const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
]);

const TRANSIENT_MESSAGE_RE =
  /ECONNRESET|write EPIPE|socket hang up|network socket disconnected|ETIMEDOUT|EAI_AGAIN|Client network socket disconnected/i;

/**
 * Returns true if the error is a transient socket/network failure rather than a Telegram API HTTP error.
 * @param {*} err
 * @returns {boolean}
 */
function isTransientTelegramNetworkError(err) {
  if (!err) return false;

  // Telegram API business/HTTP errors (400, 401, 403, 404, 409, 429, etc.) must never be retried here.
  if (typeof err.response?.error_code === 'number' && err.response.error_code > 0) {
    return false;
  }

  const code = String(err.code || err.errno || err.cause?.code || '').toUpperCase();
  if (code && TRANSIENT_ERROR_CODES.has(code)) {
    return true;
  }

  const msg = String(err.message || '');
  return TRANSIENT_MESSAGE_RE.test(msg);
}

/**
 * Classifies terminal Telegram delivery block errors.
 * @param {*} err
 * @returns {'deactivated'|'chat_not_found'|'blocked'|null}
 */
function classifyTelegramBlockError(err) {
  if (!err) return null;
  const msg = String(err.message || err.description || '');
  if (/user is deactivated/i.test(msg)) {
    return 'deactivated';
  }
  if (/chat not found/i.test(msg)) {
    return 'chat_not_found';
  }
  if (
    err?.response?.error_code === 403 ||
    /bot was blocked|blocked by the user|have no rights to send/i.test(msg)
  ) {
    return 'blocked';
  }
  return null;
}

/**
 * Creates a keep-alive HTTPS agent with LIFO socket reuse to minimize stale-socket ECONNRESETs.
 * @returns {https.Agent}
 */
function createTelegramHttpsAgent(options = {}) {
  return new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 10000,
    maxSockets: 50,
    maxFreeSockets: 10,
    scheduling: 'lifo',
    timeout: 25000,
    ...options,
  });
}

function payloadContainsStream(value, visited = new Set()) {
  if (!value || typeof value !== 'object') return false;
  if (Buffer.isBuffer(value)) return false;
  if (typeof value.pipe === 'function') return true;
  if (visited.has(value)) return false;
  visited.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      if (payloadContainsStream(item, visited)) return true;
    }
    return false;
  }

  for (const key of Object.keys(value)) {
    if (payloadContainsStream(value[key], visited)) return true;
  }
  return false;
}

/**
 * Wraps Telegraf's `telegram.callApi` with bounded retries on transient socket errors.
 * Idempotent: calling multiple times on the same instance is a no-op.
 *
 * @param {object} telegram
 * @param {object} [options]
 * @param {number} [options.maxRetries=2]
 * @param {number[]} [options.retryDelaysMs=[250, 600]]
 * @param {boolean} [options.disableJitter=false]
 */
function wrapTelegramWithRetry(telegram, options = {}) {
  if (!telegram || typeof telegram.callApi !== 'function') return telegram;
  if (telegram._resilientCallApiWrapped) return telegram;

  const maxRetries = Number.isInteger(options.maxRetries) ? options.maxRetries : 2;
  const retryDelaysMs = Array.isArray(options.retryDelaysMs) ? options.retryDelaysMs : [250, 600];
  const disableJitter = Boolean(options.disableJitter);
  const origCallApi = telegram.callApi.bind(telegram);

  telegram.callApi = async function resilientCallApi(method, payload, ...rest) {
    const canRetry = !payloadContainsStream(payload);
    const totalAttempts = canRetry ? maxRetries + 1 : 1;

    let lastErr;
    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      try {
        return await origCallApi(method, payload, ...rest);
      } catch (err) {
        lastErr = err;
        if (attempt >= totalAttempts || !isTransientTelegramNetworkError(err)) {
          throw err;
        }
        const baseDelay = retryDelaysMs[attempt - 1] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 250;
        const jitter = disableJitter ? 0 : Math.floor(Math.random() * 101);
        const delayMs = baseDelay + jitter;

        logger.warn('Telegram API transient network error, retrying', {
          method,
          attempt,
          code: err?.code || err?.cause?.code || undefined,
          error: err?.message,
        });

        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    throw lastErr;
  };

  Object.defineProperty(telegram, '_resilientCallApiWrapped', {
    value: true,
    enumerable: false,
    configurable: true,
  });

  return telegram;
}

module.exports = {
  TRANSIENT_ERROR_CODES,
  isTransientTelegramNetworkError,
  classifyTelegramBlockError,
  createTelegramHttpsAgent,
  wrapTelegramWithRetry,
};
