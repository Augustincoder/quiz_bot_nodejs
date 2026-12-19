'use strict';
const { Queue } = require('bullmq');
const redisConnection = require('../services/redisService');
const logger = require('../core/logger');
const { evaluateJobFreshness } = require('./jobFreshness');

let broadcastQueue;
let quizTimerQueue;
let sharedQueueConn = null;

// QUE-12: Distinguish explicit operator pause from crash/deploy pause
const manualPauseFallback = new Map(); // queueName -> { paused, reason, updatedAt }

function getManualPauseKey(queueName) {
  return `bullmq:manual_pause:${queueName}`;
}

async function setManualQueuePause(queueName, paused, reason = '') {
  if (!queueName) return false;
  const payload = { paused: Boolean(paused), reason: String(reason || ''), updatedAt: Date.now() };
  manualPauseFallback.set(queueName, payload);
  try {
    if (redisConnection && !redisConnection.isDummy) {
      const key = getManualPauseKey(queueName);
      if (paused) {
        await redisConnection.set?.(key, JSON.stringify(payload), 'EX', 86400 * 7);
      } else {
        await redisConnection.del?.(key);
      }
    }
  } catch (err) {
    logger.debug('setManualQueuePause Redis update failed', { queue: queueName, error: err?.message });
  }
  return Boolean(paused);
}

async function isManualQueuePaused(queueName) {
  if (!queueName) return false;
  try {
    if (redisConnection && !redisConnection.isDummy && typeof redisConnection.get === 'function') {
      const raw = await redisConnection.get(getManualPauseKey(queueName));
      if (raw) {
        const parsed = JSON.parse(raw);
        return Boolean(parsed?.paused);
      }
      return false;
    }
  } catch (err) {
    logger.debug('isManualQueuePaused Redis read failed, using fallback', { queue: queueName, error: err?.message });
  }
  return Boolean(manualPauseFallback.get(queueName)?.paused);
}

if (!process.env.REDIS_URL || redisConnection.isDummy) {
  const dummyQueue = {
    isDummy: true,
    add: async () => ({ id: 'dummy' }),
    addBulk: async () => [],
    getJob: async () => null,
    isPaused: async () => false,
    pause: async () => {},
    resume: async () => {},
    close: async () => {},
  };
  broadcastQueue = dummyQueue;
  quizTimerQueue = dummyQueue;
} else {
  const defaultJobOptions = {
    removeOnComplete: { count: 100, age: 3600 }, // Keep last 100 or 1 hour
    removeOnFail: { count: 200, age: 86400 },     // Keep last 200 or 24 hours
  };
  // QUE-11: Use fail-fast producer connection (maxRetriesPerRequest: 3) for Queue producers
  sharedQueueConn = typeof redisConnection.createProducerConnection === 'function'
    ? redisConnection.createProducerConnection()
    : redisConnection.createWorkerConnection();
  broadcastQueue = new Queue('broadcastQueue', {
    connection: sharedQueueConn,
    defaultJobOptions,
  });
  quizTimerQueue = new Queue('quizTimerQueue', {
    connection: sharedQueueConn,
    defaultJobOptions,
  });
  broadcastQueue.on('error', (err) => {
    logger.warn('BullMQ broadcastQueue connection error:', { error: err.message });
  });
  quizTimerQueue.on('error', (err) => {
    logger.warn('BullMQ quizTimerQueue connection error:', { error: err.message });
  });
}

/**
 * Scans queued BullMQ jobs (waiting, paused, delayed, prioritized) and removes stale ones
 * before workers process them. Bounded to prevent blocking startup.
 */
async function purgeStaleQueuedJobs(queue, queueName = 'queue', options = {}) {
  const summary = { scanned: 0, removed: 0, byReason: {}, byName: {} };
  if (!queue || queue.isDummy || typeof queue.getJobs !== 'function') {
    return summary;
  }

  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const batchSize = Number.isInteger(options.batchSize) && options.batchSize > 0 ? options.batchSize : 200;
  const maxScan = Number.isInteger(options.maxScan) && options.maxScan > 0 ? options.maxScan : 5000;
  const states = Array.isArray(options.states) ? options.states : ['waiting', 'paused', 'delayed', 'prioritized'];

  for (const state of states) {
    let cursor = 0;
    while (summary.scanned < maxScan) {
      let jobs = [];
      try {
        jobs = await queue.getJobs([state], cursor, cursor + batchSize - 1, true);
      } catch (err) {
        logger.debug('purgeStaleQueuedJobs getJobs failed', { queue: queueName, state, error: err?.message });
        break;
      }

      if (!Array.isArray(jobs) || jobs.length === 0) break;

      let keptCount = 0;
      for (const job of jobs) {
        if (!job) continue;
        summary.scanned++;
        const freshness = evaluateJobFreshness(job, now);
        if (freshness.stale) {
          try {
            if (typeof job.remove === 'function') {
              await job.remove();
            }
            summary.removed++;
            summary.byReason[freshness.reason] = (summary.byReason[freshness.reason] || 0) + 1;
            const jName = job.name || 'legacy-schedule';
            summary.byName[jName] = (summary.byName[jName] || 0) + 1;
          } catch (remErr) {
            // If job could not be removed (e.g. already active), advance past it
            keptCount++;
            logger.debug('purgeStaleQueuedJobs job.remove failed', { jobId: job.id, error: remErr?.message });
          }
        } else {
          keptCount++;
        }

        if (summary.scanned >= maxScan) break;
      }

      if (jobs.length < batchSize) break;
      cursor += keptCount;
    }
    if (summary.scanned >= maxScan) break;
  }

  if (summary.removed > 0) {
    logger.warn('Purged stale queued BullMQ jobs before processing', {
      queue: queueName,
      removed: summary.removed,
      scanned: summary.scanned,
      byReason: summary.byReason,
      byName: summary.byName,
    });
  }

  return summary;
}

/**
 * Ensures a shared BullMQ queue is not left globally paused in Redis (e.g. from a rolling deploy).
 * Scrubs stale queued jobs before resuming so old queued schedules/alerts never fire.
 * Returns true if the queue was paused and resumed, false otherwise.
 */
async function ensureQueueResumed(queue, queueName = 'queue', options = {}) {
  if (!queue || queue.isDummy || typeof queue.isPaused !== 'function' || typeof queue.resume !== 'function') {
    return false;
  }
  try {
    if (!options.force && await isManualQueuePaused(queueName)) {
      logger.info('BullMQ queue is explicitly paused by operator — skipping auto-resume', { queue: queueName });
      return false;
    }
    const paused = await queue.isPaused();
    if (paused) {
      logger.warn('BullMQ queue was globally paused in Redis — auto-resuming', { queue: queueName });
      await purgeStaleQueuedJobs(queue, queueName).catch(() => {});
      await queue.resume();
      return true;
    }
    return false;
  } catch (err) {
    logger.debug('ensureQueueResumed check failed', { queue: queueName, error: err?.message || String(err) });
    return false;
  }
}

module.exports = {
  broadcastQueue,
  quizTimerQueue,
  sharedQueueConn,
  ensureQueueResumed,
  purgeStaleQueuedJobs,
  setManualQueuePause,
  isManualQueuePaused,
};