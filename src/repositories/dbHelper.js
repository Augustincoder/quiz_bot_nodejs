'use strict';

let _lastDbError = null;

function recordDbError(err) {
  _lastDbError = {
    message: String(err?.message || 'Database error'),
    timestamp: Date.now(),
  };
}

function isRecentDbError() {
  if (!_lastDbError) return false;
  return (Date.now() - _lastDbError.timestamp) < 20000;
}

function clearDbError() {
  _lastDbError = null;
}

/**
 * Operation-scoped DB result helper so callers can inspect individual operation outcomes
 * without relying solely on global `_lastDbError` (DB-15).
 */
function createDbResult({ ok, data = null, status = ok ? 'OK' : 'ERROR', error = null, op = null }) {
  return {
    ok: Boolean(ok),
    data,
    status,
    error: error ? String(error?.message || error) : null,
    op,
  };
}

module.exports = {
  recordDbError,
  isRecentDbError,
  clearDbError,
  createDbResult,
};
