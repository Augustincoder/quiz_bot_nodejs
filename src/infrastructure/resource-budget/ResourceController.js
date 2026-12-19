'use strict';

/**
 * ResourceController (PERF-001, PERF-002, RAM-001)
 *
 * Centralized controller for 512 MiB RAM / 0.2 vCPU container budget:
 * 1. Bounded async semaphores (`runWithLimit`) for heavy ops (docx_parse=1, image_render=2, timetable_index=1).
 * 2. Memory-pressure-gated GC controller (`maybeTriggerMemoryPressureGc`) replacing ad-hoc global.gc() calls.
 * 3. Event-loop delay telemetry via perf_hooks.monitorEventLoopDelay.
 */

const { monitorEventLoopDelay } = require('perf_hooks');
const logger = require('../../core/logger');

const DEFAULT_LIMITS = Object.freeze({
  docx_parse: 1,
  image_render: 2,
  timetable_index: 1,
});

const GC_HEAP_PRESSURE_BYTES = 260 * 1024 * 1024;
const GC_RSS_PRESSURE_BYTES = 350 * 1024 * 1024;
const GC_EXTERNAL_PRESSURE_BYTES = 40 * 1024 * 1024;
const GC_LOW_HEAP_BYTES = 100 * 1024 * 1024;
const GC_MIN_COOLDOWN_MS = 60 * 1000;
const GC_LOW_HEAP_RSS_COOLDOWN_MS = 5 * 60 * 1000;

const _semaphores = new Map(); // bucket -> { active, queue: Array<resolve>, maxConcurrency }
let _lastGcAt = 0;
let _lastLowHeapGcAt = 0;
let _gcTriggersCount = 0;
let _gcSkippedCount = 0;
let _elHistogram = null;

function _getBucket(bucket, maxConcurrency) {
  let state = _semaphores.get(bucket);
  const limit = Number.isInteger(maxConcurrency) && maxConcurrency > 0
    ? maxConcurrency
    : (DEFAULT_LIMITS[bucket] || 1);
  if (!state) {
    state = { active: 0, queue: [], maxConcurrency: limit };
    _semaphores.set(bucket, state);
  } else {
    state.maxConcurrency = limit;
  }
  return state;
}

/**
 * Runs an async function with bounded concurrency for the named resource bucket.
 */
async function runWithLimit(bucket, maxConcurrency, fn, options = {}) {
  const actualFn = typeof maxConcurrency === 'function' ? maxConcurrency : fn;
  const actualLimit = typeof maxConcurrency === 'number' ? maxConcurrency : (DEFAULT_LIMITS[bucket] || 1);
  const state = _getBucket(bucket, actualLimit);
  const timeoutMs = Number.isInteger(options?.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 0;

  if (state.active >= state.maxConcurrency) {
    await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const waiter = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      state.queue.push(waiter);

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const idx = state.queue.indexOf(waiter);
          if (idx !== -1) state.queue.splice(idx, 1);
          reject(new Error(`ResourceController timeout waiting for bucket "${bucket}" after ${timeoutMs}ms`));
        }, timeoutMs);
        if (timer.unref) timer.unref();
      }
    });
  }

  state.active++;
  try {
    return await actualFn();
  } finally {
    state.active = Math.max(0, state.active - 1);
    const next = state.queue.shift();
    if (next) next();
  }
}

function getBucketStats(bucket) {
  const state = _semaphores.get(bucket);
  if (!state) return { bucket, active: 0, queued: 0, maxConcurrency: DEFAULT_LIMITS[bucket] || 1 };
  return {
    bucket,
    active: state.active,
    queued: state.queue.length,
    maxConcurrency: state.maxConcurrency,
  };
}

/**
 * Centralized GC controller: triggers global.gc() ONLY under real memory pressure
 * and respecting cooldown hysteresis (PERF-002).
 */
function maybeTriggerMemoryPressureGc(options = {}) {
  if (typeof global.gc !== 'function') {
    _gcSkippedCount++;
    return { triggered: false, reason: 'gc_not_exposed' };
  }

  const now = options.now || Date.now();
  const mem = options.memoryUsage || process.memoryUsage();
  // RAM-001: external ALREADY includes arrayBuffers in Node.js — never add them!
  const heapUsed = mem.heapUsed || 0;
  const rss = mem.rss || 0;
  const external = mem.external || 0;
  const arrayBuffers = mem.arrayBuffers || 0;

  const isHeapHigh = heapUsed >= GC_HEAP_PRESSURE_BYTES;
  const isRssHigh = rss >= GC_RSS_PRESSURE_BYTES;
  const isExternalHigh = external >= GC_EXTERNAL_PRESSURE_BYTES;

  if (!options.force && !isHeapHigh && !isRssHigh && !isExternalHigh) {
    _gcSkippedCount++;
    return { triggered: false, reason: 'below_threshold' };
  }

  if (!options.force && now - _lastGcAt < GC_MIN_COOLDOWN_MS) {
    _gcSkippedCount++;
    return { triggered: false, reason: 'cooldown_active' };
  }

  const isLowHeapRssOnly = heapUsed < GC_LOW_HEAP_BYTES && !isExternalHigh && isRssHigh;
  if (!options.force && isLowHeapRssOnly && now - _lastLowHeapGcAt < GC_LOW_HEAP_RSS_COOLDOWN_MS) {
    _gcSkippedCount++;
    return { triggered: false, reason: 'low_heap_rss_cooldown' };
  }

  try {
    global.gc();
    _lastGcAt = now;
    if (isLowHeapRssOnly) _lastLowHeapGcAt = now;
    _gcTriggersCount++;
    logger.debug('ResourceController triggered pressure GC', {
      reason: options.reason || 'pressure',
      heapUsedMb: Math.round(heapUsed / 1024 / 1024),
      rssMb: Math.round(rss / 1024 / 1024),
      externalMb: Math.round(external / 1024 / 1024),
      arrayBuffersMb: Math.round(arrayBuffers / 1024 / 1024),
    });
    return { triggered: true, reason: options.reason || 'pressure' };
  } catch (err) {
    return { triggered: false, reason: err.message };
  }
}

function startEventLoopMonitor() {
  if (_elHistogram) return;
  try {
    _elHistogram = monitorEventLoopDelay({ resolution: 20 });
    _elHistogram.enable();
  } catch {
    _elHistogram = null;
  }
}

function stopEventLoopMonitor() {
  if (!_elHistogram) return;
  try {
    _elHistogram.disable();
  } catch {}
  _elHistogram = null;
}

function getEventLoopStats() {
  if (!_elHistogram) return null;
  const toMs = (ns) => Number((ns / 1e6).toFixed(2));
  return {
    p50Ms: toMs(_elHistogram.percentile(50)),
    p95Ms: toMs(_elHistogram.percentile(95)),
    p99Ms: toMs(_elHistogram.percentile(99)),
    maxMs: toMs(_elHistogram.max),
  };
}

function getGcStats() {
  return {
    triggers: _gcTriggersCount,
    skipped: _gcSkippedCount,
    lastGcAt: _lastGcAt,
    lastLowHeapGcAt: _lastLowHeapGcAt,
  };
}

function resetForTests() {
  _lastGcAt = 0;
  _lastLowHeapGcAt = 0;
  _gcTriggersCount = 0;
  _gcSkippedCount = 0;
}

module.exports = {
  DEFAULT_LIMITS,
  runWithLimit,
  getBucketStats,
  maybeTriggerMemoryPressureGc,
  startEventLoopMonitor,
  stopEventLoopMonitor,
  getEventLoopStats,
  getGcStats,
  resetForTests,
};
