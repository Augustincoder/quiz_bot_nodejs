'use strict';

const fs = require('fs');
const logger = require('../core/logger');
const scheduleService = require('./scheduleService');
const rustBridge = require('./rustBridge');
const ResourceController = require('../infrastructure/resource-budget/ResourceController');

// Northflank / Render 512MB RAM safety thresholds:
// 1. Heap threshold: 280MB V8 heap
// 2. RSS threshold: 360MB process resident memory (Northflank/Render SIGKILLs container at 512MB)
// 3. Native External threshold: 40MB C++ / Sharp buffers (NOTE: external ALREADY includes arrayBuffers!)
// 4. ArrayBuffers threshold: 35MB tracked separately (RAM-001: never double-count external + arrayBuffers)
// 5. Low-heap RSS-only GC cooldown: prevents 600-900ms global.gc() stalls every 30s when memory is retained in glibc arenas
const HEAP_THRESHOLD_BYTES = 280 * 1024 * 1024;
const RSS_THRESHOLD_BYTES = 360 * 1024 * 1024;
const EXTERNAL_THRESHOLD_BYTES = 40 * 1024 * 1024;
const ARRAY_BUFFERS_THRESHOLD_BYTES = 35 * 1024 * 1024;
const LOW_HEAP_THRESHOLD_BYTES = 100 * 1024 * 1024;
const RSS_ONLY_GC_COOLDOWN_MS = 5 * 60 * 1000;
const CHECK_INTERVAL_MS = 30 * 1000;
const HYGIENE_INTERVAL_MS = 5 * 60 * 1000;

let _timer = null;
let _hygieneTimer = null;
let _isRunning = false;
let _lastRssOnlyGcAt = 0;

/**
 * Reads container memory limits/usage from Linux cgroup v2 or v1 (RAM-001).
 * Returns null gracefully when unavailable or unlimited.
 */
function readContainerMemoryInfo() {
  try {
    // cgroup v2
    if (fs.existsSync('/sys/fs/cgroup/memory.current') && fs.existsSync('/sys/fs/cgroup/memory.max')) {
      const usageRaw = fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim();
      const maxRaw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
      const usageBytes = parseInt(usageRaw, 10);
      const limitBytes = maxRaw === 'max' ? null : parseInt(maxRaw, 10);
      if (Number.isFinite(usageBytes) && Number.isFinite(limitBytes) && limitBytes > 0) {
        return { version: 'v2', usageBytes, limitBytes, ratio: Number((usageBytes / limitBytes).toFixed(4)) };
      }
      return null;
    }
    // cgroup v1 fallback
    if (
      fs.existsSync('/sys/fs/cgroup/memory/memory.usage_in_bytes') &&
      fs.existsSync('/sys/fs/cgroup/memory/memory.limit_in_bytes')
    ) {
      const usageBytes = parseInt(fs.readFileSync('/sys/fs/cgroup/memory/memory.usage_in_bytes', 'utf8').trim(), 10);
      const limitBytes = parseInt(fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8').trim(), 10);
      // Huge sentinel values indicate unlimited
      if (Number.isFinite(usageBytes) && Number.isFinite(limitBytes) && limitBytes > 0 && limitBytes < 1e15) {
        return { version: 'v1', usageBytes, limitBytes, ratio: Number((usageBytes / limitBytes).toFixed(4)) };
      }
    }
  } catch {
    // Ignore unreadable cgroup files
  }
  return null;
}

function getMemorySnapshot() {
  const mem = process.memoryUsage();
  return {
    rssBytes: mem.rss || 0,
    heapUsedBytes: mem.heapUsed || 0,
    heapTotalBytes: mem.heapTotal || 0,
    externalBytes: mem.external || 0,
    arrayBuffersBytes: mem.arrayBuffers || 0,
    cgroup: readContainerMemoryInfo(),
    eventLoop: ResourceController.getEventLoopStats(),
    gc: ResourceController.getGcStats(),
  };
}

function canTriggerGc(mem, now = Date.now()) {
  if (typeof global.gc !== 'function') return false;
  // RAM-001: external ALREADY includes arrayBuffers — do NOT sum them
  const externalBytes = mem.external || 0;
  const arrayBuffersBytes = mem.arrayBuffers || 0;
  const isRssOnlyLowHeap =
    mem.heapUsed < LOW_HEAP_THRESHOLD_BYTES &&
    externalBytes <= EXTERNAL_THRESHOLD_BYTES &&
    arrayBuffersBytes <= ARRAY_BUFFERS_THRESHOLD_BYTES;

  if (isRssOnlyLowHeap) {
    if (now - _lastRssOnlyGcAt < RSS_ONLY_GC_COOLDOWN_MS) {
      return false;
    }
    _lastRssOnlyGcAt = now;
  }
  return true;
}

function runMemoryHygieneSweep(options = {}) {
  try {
    const now = Date.now();
    try {
      const pendingStore = require('../core/pendingStore');
      if (typeof pendingStore.cleanup === 'function') pendingStore.cleanup(now);
    } catch {}

    try {
      const sessionService = require('./sessionService');
      if (typeof sessionService.cleanupExpired === 'function') sessionService.cleanupExpired(now);
    } catch {}

    try {
      const roomManager = require('../socket/roomManager');
      if (typeof roomManager.cleanupDeadRooms === 'function') roomManager.cleanupDeadRooms(now);
    } catch {}

    try {
      const mutex = require('../core/mutex');
      if (typeof mutex.cleanup === 'function') mutex.cleanup();
    } catch {}

    try {
      const dbService = require('./dbService');
      if (typeof dbService.cleanupDueNotesCache === 'function') dbService.cleanupDueNotesCache(now);
      if (typeof dbService.sweepL1Caches === 'function') dbService.sweepL1Caches();
    } catch {}

    try {
      const edupage = require('./edupageService');
      if (typeof edupage.sweepCaches === 'function') edupage.sweepCaches();
    } catch {}

    try {
      const widgetServer = require('../widgets/widgetServer');
      if (typeof widgetServer.sweepCaches === 'function') widgetServer.sweepCaches();
    } catch {}

    try {
      const scheduleHandler = require('../handlers/scheduleHandler');
      if (typeof scheduleHandler.cleanup === 'function') scheduleHandler.cleanup();
    } catch {}

    try {
      const coreQuiz = require('../handlers/coreQuiz');
      if (typeof coreQuiz.sweepQuizCaches === 'function') coreQuiz.sweepQuizCaches();
    } catch {}

    const mem = process.memoryUsage();
    const rssMb = Math.round(mem.rss / 1024 / 1024);
    const externalMb = Math.round((mem.external || 0) / 1024 / 1024);
    const arrayBuffersMb = Math.round((mem.arrayBuffers || 0) / 1024 / 1024);

    if (!options.skipGc) {
      if (mem.rss > RSS_THRESHOLD_BYTES) {
        rustBridge.trimNativeMemory();
      }
      if ((rssMb > 350 || externalMb > 40 || arrayBuffersMb > 35) && canTriggerGc(mem, now)) {
        global.gc();
        logger.debug('Proactive memory hygiene sweep GC completed', { rssMb, externalMb, arrayBuffersMb });
      }
    }
  } catch (err) {
    logger.debug('Memory hygiene sweep error:', { error: err.message });
  }
}

function checkMemory() {
  try {
    const mem = process.memoryUsage();
    const heapUsedMb = Math.round(mem.heapUsed / 1024 / 1024);
    const heapTotalMb = Math.round(mem.heapTotal / 1024 / 1024);
    const rssMb = Math.round(mem.rss / 1024 / 1024);
    const externalBytes = mem.external || 0;
    const arrayBuffersBytes = mem.arrayBuffers || 0;
    const externalMb = Math.round(externalBytes / 1024 / 1024);
    const arrayBuffersMb = Math.round(arrayBuffersBytes / 1024 / 1024);
    const cgroup = readContainerMemoryInfo();

    const isHeapHigh = mem.heapUsed > HEAP_THRESHOLD_BYTES;
    const isRssHigh = mem.rss > RSS_THRESHOLD_BYTES;
    const isExternalHigh = externalBytes > EXTERNAL_THRESHOLD_BYTES;
    const isArrayBuffersHigh = arrayBuffersBytes > ARRAY_BUFFERS_THRESHOLD_BYTES;
    const isCgroupHigh = Boolean(cgroup && cgroup.ratio >= 0.85);

    if (isHeapHigh || isRssHigh || isExternalHigh || isArrayBuffersHigh || isCgroupHigh) {
      logger.warn(`🚨 Surgical RAM Watchdog Alert: Heap ${heapUsedMb}MB (Total: ${heapTotalMb}MB) / External ${externalMb}MB (ArrayBuffers: ${arrayBuffersMb}MB) / RSS ${rssMb}MB${cgroup ? ` / Cgroup ${Math.round(cgroup.ratio * 100)}%` : ''} exceeded safe ceiling. Initiating disposable cache purge...`);

      // 1. Clear ONLY disposable timetable PNG image buffers (quizzes and sessions are 100% untouched)
      scheduleService.clearImageMemoryCache();

      // 2. Pause non-essential background CDN pre-warming if active
      try {
        const timetableCdnService = require('./timetableCdnService');
        if (typeof timetableCdnService.stopPrewarmWorker === 'function') {
          timetableCdnService.stopPrewarmWorker();
        }
      } catch (e) {
        logger.debug('Watchdog prewarm stop check:', { error: e.message });
      }

      // 3. Proactive sweep of state stores (skip duplicate GC inside sweep; handled below with cooldown)
      runMemoryHygieneSweep({ skipGc: true });

      // 4. Trim native glibc arenas when RSS exceeds ceiling (fast, zero V8 pause)
      let trimmedNative = false;
      if (isRssHigh) {
        trimmedNative = rustBridge.trimNativeMemory();
      }

      // 5. Invoke V8 garbage collector if exposed, respecting 5m cooldown for low-heap RSS-only spikes
      const postTrimMem = process.memoryUsage();
      const postTrimExternalBytes = postTrimMem.external || 0;
      const postTrimArrayBuffersBytes = postTrimMem.arrayBuffers || 0;
      const stillOverLimit =
        isHeapHigh ||
        postTrimExternalBytes > EXTERNAL_THRESHOLD_BYTES ||
        postTrimArrayBuffersBytes > ARRAY_BUFFERS_THRESHOLD_BYTES ||
        postTrimMem.rss > RSS_THRESHOLD_BYTES ||
        isCgroupHigh;

      if (typeof global.gc !== 'function') {
        logger.warn('⚠️ Surgical RAM Watchdog: Disposable image cache cleared, but global.gc is not exposed.');
      } else if (!stillOverLimit) {
        const postTrimRssMb = Math.round(postTrimMem.rss / 1024 / 1024);
        logger.info(`✅ Surgical RAM Watchdog: Native trim reclaimed RSS (${rssMb}MB -> ${postTrimRssMb}MB), V8 GC not needed.`);
      } else if (canTriggerGc(postTrimMem, Date.now())) {
        global.gc();
        const afterMem = process.memoryUsage();
        const afterHeapMb = Math.round(afterMem.heapUsed / 1024 / 1024);
        const afterRssMb = Math.round(afterMem.rss / 1024 / 1024);
        const freedMb = heapUsedMb - afterHeapMb;
        logger.info(`✅ Surgical RAM Watchdog: GC completed. Heap ${heapUsedMb}MB -> ${afterHeapMb}MB (Freed: ${freedMb}MB), RSS: ${afterRssMb}MB, nativeTrim=${trimmedNative}. Active quizzes remain 100% intact.`);
      } else {
        logger.info(`⏭️ Surgical RAM Watchdog: Skipped V8 GC (5m cooldown active for low-heap RSS spike: Heap=${heapUsedMb}MB < 100MB, RSS=${rssMb}MB, nativeTrim=${trimmedNative}).`);
      }
    }
  } catch (err) {
    logger.error('Error in Surgical RAM Watchdog:', { error: err.message });
  }
}

function startWatchdog() {
  if (_isRunning) return;
  _isRunning = true;
  ResourceController.startEventLoopMonitor();
  _timer = setInterval(checkMemory, CHECK_INTERVAL_MS);
  if (_timer.unref) _timer.unref(); // Do not hold event loop open on process exit

  _hygieneTimer = setInterval(runMemoryHygieneSweep, HYGIENE_INTERVAL_MS);
  if (_hygieneTimer.unref) _hygieneTimer.unref();

  logger.info('🛡️ Surgical RAM Watchdog active (360MB RSS, 280MB Heap, 40MB External, 35MB ArrayBuffers, Quiz-safe)');
}

function stopWatchdog() {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
  if (_hygieneTimer) {
    clearInterval(_hygieneTimer);
    _hygieneTimer = null;
  }
  ResourceController.stopEventLoopMonitor();
  _isRunning = false;
}

function resetGcCooldownForTests() {
  _lastRssOnlyGcAt = 0;
}

const { CircuitBreaker } = require('../core/circuitBreaker');

module.exports = {
  startWatchdog,
  stopWatchdog,
  checkMemory,
  runMemoryHygieneSweep,
  resetGcCooldownForTests,
  readContainerMemoryInfo,
  getMemorySnapshot,
  CircuitBreaker,
};

