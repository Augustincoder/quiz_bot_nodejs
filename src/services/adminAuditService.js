'use strict';

const logger = require('../core/logger');
const { sanitizeObject, sanitizeString } = require('../core/logSanitizer');
const { isPostgresAvailable, query: pgQuery } = require('../lib/postgres');

/**
 * Records a structured, sanitized administrative action to the logger and
 * (when PostgreSQL is available) to the durable `admin_audit_logs` table.
 * Never throws on database outage or missing table.
 * Addresses Audit SEC-04 (Admin governance & audit trail).
 *
 * @param {object} params
 * @param {string|number} params.actorId
 * @param {string} [params.actorName]
 * @param {string} params.action
 * @param {string} [params.target]
 * @param {string} [params.authMethod]
 * @param {string} [params.ip]
 * @param {object} [params.metadata]
 * @returns {Promise<object>} Recorded sanitized entry
 */
async function recordAdminAction({
  actorId,
  actorName = null,
  action,
  target = null,
  authMethod = null,
  ip = null,
  metadata = {},
} = {}) {
  const entry = {
    actorId: String(actorId ?? 'unknown'),
    actorName: actorName ? sanitizeString(String(actorName)).slice(0, 128) : null,
    action: sanitizeString(String(action || 'unknown_action')).slice(0, 128),
    target: target !== null && target !== undefined ? sanitizeString(String(target)).slice(0, 256) : null,
    authMethod: authMethod ? String(authMethod).slice(0, 64) : null,
    ip: ip ? String(ip).slice(0, 64) : null,
    metadata: sanitizeObject(metadata || {}),
    timestamp: new Date().toISOString(),
  };

  logger.info('admin:audit_trail', entry);

  if (isPostgresAvailable()) {
    try {
      await pgQuery(
        `INSERT INTO admin_audit_logs
          (actor_id, actor_name, action, target, auth_method, ip_address, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
          entry.actorId,
          entry.actorName,
          entry.action,
          entry.target,
          entry.authMethod,
          entry.ip,
          JSON.stringify(entry.metadata),
        ]
      );
    } catch (err) {
      logger.warn('adminAuditService: failed to persist audit record to PostgreSQL', {
        action: entry.action,
        error: err.message,
      });
    }
  }

  return entry;
}

module.exports = {
  recordAdminAction,
};
