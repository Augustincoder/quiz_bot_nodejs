'use strict';

const SENSITIVE_KEY_EXACT = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-admin-key',
  'x-api-key',
  'x-telegram-init-data',
  'password',
  'passwd',
  'secret',
  'bottoken',
  'bot_token',
  'secondbot',
  'second_bot',
  'apikey',
  'api_key',
  'geminiapikey',
  'gemini_api_key',
  'widgetsecret',
  'widget_secret',
  'cardnumber',
  'card_number',
  'initdata',
  'init_data',
  'token',
  'adminapikey',
  'admin_api_key',
  'sharelinksecret',
  'share_link_secret',
]);

const SENSITIVE_KEY_SUFFIXES = [
  'secret',
  'password',
  'apikey',
  'api_key',
  'bottoken',
  'bot_token',
  'initdata',
  'init_data',
];

function isSensitiveKey(key) {
  if (!key || typeof key !== 'string') return false;
  const lower = key.toLowerCase();
  if (SENSITIVE_KEY_EXACT.has(lower)) return true;
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * Redacts sensitive tokens, credentials, API keys, and payment card numbers from text.
 * Addresses Audit SEC-03 (Log sanitization).
 *
 * @param {string} input
 * @returns {string}
 */
function sanitizeString(input) {
  if (typeof input !== 'string') return input;
  return input
    // Telegram bot tokens (e.g. 123456789:ABCdef...)
    .replace(/\b\d{6,12}:[A-Za-z0-9_-]{25,}\b/g, '[REDACTED_BOT_TOKEN]')
    // Bearer tokens
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    // PostgreSQL / Redis URL credentials
    .replace(/(postgres(?:ql)?|rediss?):\/\/([^:@\s/]+):([^@\s/]+)@/gi, '$1://$2:[REDACTED]@')
    // Google / Gemini API keys
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[REDACTED_API_KEY]')
    // Payment card numbers (UzCard 8600, Humo 9860, Visa 4xxx, Mastercard 5xxx)
    .replace(/\b(?:8600|9860|4\d{3}|5[1-5]\d{2})[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, '[REDACTED_CARD]')
    // Query param secrets
    .replace(/([?&](?:password|passwd|api_key|apikey|token|secret)=)[^&\s]+/gi, '$1[REDACTED]');
}

/**
 * Recursively sanitizes objects/arrays for safe structured logging.
 * Guards against circular references and deep nesting.
 *
 * @param {any} value
 * @param {number} [depth]
 * @param {WeakSet} [seen]
 * @returns {any}
 */
function sanitizeObject(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeString(value);
  if (typeof value !== 'object') return value;
  if (depth >= 6) return '[MAX_DEPTH]';
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeObject(item, depth + 1, seen));
  }

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSensitiveKey(k)) {
      out[k] = '[REDACTED]';
    } else if (v instanceof Error) {
      out[k] = {
        name: v.name,
        message: sanitizeString(v.message || ''),
        stack: v.stack ? sanitizeString(v.stack) : undefined,
      };
    } else {
      out[k] = sanitizeObject(v, depth + 1, seen);
    }
  }
  return out;
}

/**
 * Creates a Winston format that redacts secrets and sensitive fields in place.
 *
 * @param {object} winston
 * @returns {Function}
 */
function createWinstonSanitizeFormat(winston) {
  return winston.format((info) => {
    if (typeof info.message === 'string') {
      info.message = sanitizeString(info.message);
    }
    if (typeof info.stack === 'string') {
      info.stack = sanitizeString(info.stack);
    }
    for (const key of Object.keys(info)) {
      if (key === 'level' || key === 'timestamp' || key === 'message' || key === 'stack') continue;
      if (isSensitiveKey(key)) {
        info[key] = '[REDACTED]';
      } else {
        info[key] = sanitizeObject(info[key], 1);
      }
    }
    return info;
  });
}

/**
 * Returns a safe, client-facing error message.
 * In production, never exposes internal 5xx error details or stack traces (SEC-09).
 *
 * @param {Error|string|null} err
 * @param {string} [fallbackMessage]
 * @param {number} [statusCode]
 * @returns {string}
 */
function formatClientError(err, fallbackMessage = 'Internal server error', statusCode = 500) {
  const isProd = process.env.NODE_ENV === 'production';
  if (isProd && statusCode >= 500) {
    return fallbackMessage;
  }
  const raw = typeof err === 'string' ? err : (err?.message || fallbackMessage);
  return sanitizeString(String(raw));
}

module.exports = {
  sanitizeString,
  sanitizeObject,
  createWinstonSanitizeFormat,
  formatClientError,
  isSensitiveKey,
};
