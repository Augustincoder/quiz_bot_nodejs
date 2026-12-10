'use strict';
const { Queue } = require('bullmq');
const redisConnection = require('../services/redisService');
const logger = require('../core/logger');

let broadcastQueue;
let quizTimerQueue;
let sharedQueueConn = null;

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
  sharedQueueConn = redisConnection.createWorkerConnection();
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
 * Ensures a shared BullMQ queue is not left globally paused in Redis (e.g. from a rolling deploy).
 * Returns true if the queue was paused and resumed, false otherwise.
 */
async function ensureQueueResumed(queue, queueName = 'queue') {
  if (!queue || queue.isDummy || typeof queue.isPaused !== 'function' || typeof queue.resume !== 'function') {
    return false;
  }
  try {
    const paused = await queue.isPaused();
    if (paused) {
      logger.warn('BullMQ queue was globally paused in Redis — auto-resuming', { queue: queueName });
      await queue.resume();
      return true;
    }
    return false;
  } catch (err) {
    logger.debug('ensureQueueResumed check failed', { queue: queueName, error: err?.message || String(err) });
    return false;
  }
}

module.exports = { broadcastQueue, quizTimerQueue, sharedQueueConn, ensureQueueResumed };