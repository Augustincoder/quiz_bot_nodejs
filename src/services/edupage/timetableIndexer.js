'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Worker, isMainThread } = require('worker_threads');
const logger = require('../../core/logger');
const {
  normalizeGroupName,
  extractGroupBase,
  registerCanonicalGroup,
  getCanonicalGroupName,
  parseRoomLocation,
} = require('./groupNormalizer');
const {
  resolveBaseUrl,
  getActiveEduPageAgent,
  httpPost,
  httpPostBuffer,
  isEduPageCircuitOpen,
  canAttemptEduPageNetwork,
  recordEduPageFailure,
  recordEduPageSuccess,
  _getCircuitBreakerState,
  sessionManager,
  getActiveTransportName,
  getConfiguredProxies,
} = require('./edupageClient');

const FALLBACK_DEFAULT_NUM = '94';
const L1_CACHE_TTL = 3 * 60 * 1000;
const REDIS_TTL_SEC = 10 * 60;
const WORKER_TIMEOUT_MS = 15000;

let cachedDefaultNum = FALLBACK_DEFAULT_NUM;
let cachedDefaultNumTime = Date.now();
let l1IndexedDatabase = null;
let l1CacheTime = 0;
let lastRawTimetableHash = null;

let activeFetchPromise = null;
let activeFetchPromiseIsForced = false;

function getRedisClient() {
  if (!process.env.REDIS_URL) return null;
  try {
    return require('../redisService');
  } catch {
    return null;
  }
}

function resolveDiskCachePath() {
  const rootDataPath = path.resolve(__dirname, '../../../data/timetable_cache.json');
  if (fs.existsSync(rootDataPath)) return rootDataPath;
  const localSrcPath = path.resolve(__dirname, '../../data/timetable_cache.json');
  if (fs.existsSync(localSrcPath)) return localSrcPath;
  return rootDataPath;
}

async function readDiskCacheSafe() {
  const diskPath = resolveDiskCachePath();
  try {
    if (fs.existsSync(diskPath)) {
      const content = await fs.promises.readFile(diskPath, 'utf8');
      return JSON.parse(content);
    }
  } catch (err) {
    logger.warn('Failed to read EduPage disk cache', { path: diskPath, error: err.message });
  }
  return null;
}

async function computeFileMd5(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function saveTimetableCacheAtomically(filePathOrData, maybeData) {
  let filePath = filePathOrData;
  let data = maybeData;
  if (maybeData === undefined) {
    filePath = resolveDiskCachePath();
    data = filePathOrData;
  }
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });

  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  const bakPath = `${filePath}.bak`;
  const isBuf = Buffer.isBuffer(data);
  const serialized = isBuf ? data : (typeof data === 'string' ? data : JSON.stringify(data));

  try {
    await fs.promises.writeFile(tmpPath, serialized, isBuf ? undefined : 'utf8');
    if (fs.existsSync(filePath)) {
      await fs.promises.copyFile(filePath, bakPath).catch(() => {});
    }
    try {
      await fs.promises.rename(tmpPath, filePath);
    } catch (renameErr) {
      if (renameErr.code === 'EPERM' || renameErr.code === 'EEXIST' || renameErr.code === 'EBUSY') {
        await fs.promises.copyFile(tmpPath, filePath);
        await fs.promises.unlink(tmpPath).catch(() => {});
      } else {
        throw renameErr;
      }
    }
  } catch (err) {
    logger.warn('Failed to atomically write cache file', { path: filePath, error: err.message });
  }
}

function validateTimetablePayload(newData, oldDataOrDb = null) {
  if (!newData || typeof newData !== 'object') return false;

  const tables = newData?.r?.dbiAccessorRes?.tables;
  if (!Array.isArray(tables) || tables.length < 5) return false;

  const findRows = (tid) => tables.find((t) => t.id === tid)?.data_rows ?? [];
  const classes = findRows('classes');
  const lessons = findRows('lessons');
  const cards = findRows('cards');

  // Defense-in-depth: Minimum viable dataset thresholds
  if (classes.length < 50 || cards.length < 100 || lessons.length < 50) {
    logger.warn(`validateTimetablePayload failed: classes=${classes.length}, cards=${cards.length}, lessons=${lessons.length}`);
    return false;
  }

  // Relative drop check against previous snapshot (if oldData/oldDb exists)
  let prevCardCount = 0;
  if (oldDataOrDb?._cardCount) {
    prevCardCount = oldDataOrDb._cardCount;
  } else if (oldDataOrDb?.r?.dbiAccessorRes?.tables) {
    const oldTables = oldDataOrDb.r.dbiAccessorRes.tables;
    const oldCards = oldTables.find((t) => t.id === 'cards')?.data_rows ?? [];
    prevCardCount = oldCards.length;
  }

  if (prevCardCount > 0 && cards.length < prevCardCount * 0.5) {
    logger.warn(`validateTimetablePayload failed: card count dropped by >50% (prev=${prevCardCount}, new=${cards.length})`);
    return false;
  }

  return true;
}

function buildIndexedDatabase(raw, defaultNum) {
  const t0 = Date.now();
  const tables = raw?.r?.dbiAccessorRes?.tables || [];
  const tablesById = Object.fromEntries(tables.map(t => [t.id, t.data_rows || []]));
  const findRows = (tid) => tablesById[tid] ?? [];

  const rooms = Object.fromEntries(findRows('classrooms').map(r => [r.id, r.short || r.name]));
  const periods = Object.fromEntries(findRows('periods').map(p => [p.id, p]));
  const teachers = Object.fromEntries(findRows('teachers').map(t => [t.id, t.name || t.short || '?']));
  const rawClasses = findRows('classes');
  const rawGroups = findRows('groups');
  const groupMap = Object.fromEntries(rawGroups.map(g => [g.id, g]));
  const lessonMap = Object.fromEntries(findRows('lessons').map(l => [l.id, l]));
  const cards = findRows('cards');

  if (rawClasses.length < 50 || cards.length < 100) {
    throw new Error(`Incomplete EduPage dataset: classes=${rawClasses.length}, cards=${cards.length}`);
  }

  const subjects = Object.fromEntries(findRows('subjects').map(s => [
    s.id, {
      name: s.name || s.short || 'Noma\'lum fan',
      color: s.color || '#CCCCCC',
      weight: parseInt(s.contract_weight, 10) || 1,
    }
  ]));

  const classesById = new Map();
  const classesByName = new Map();
  const classNamesList = [];

  rawClasses.forEach(c => {
    classesById.set(c.id, c);
    const cName = (c.name || '').trim();
    const cShort = (c.short || '').trim();

    if (cName) {
      registerCanonicalGroup(cName);
      classesByName.set(normalizeGroupName(cName), c.id);
      classesByName.set(cName.toUpperCase(), c.id);
      classesByName.set(cName, c.id);
      const base = extractGroupBase(cName);
      if (base) {
        classesByName.set(normalizeGroupName(base), c.id);
      }
    }
    if (cShort) {
      registerCanonicalGroup(cShort);
      classesByName.set(normalizeGroupName(cShort), c.id);
      classesByName.set(cShort.toUpperCase(), c.id);
      classesByName.set(cShort, c.id);
      const base = extractGroupBase(cShort);
      if (base) {
        classesByName.set(normalizeGroupName(base), c.id);
      }
    }
    classesByName.set(c.id, c.id);
  });

  const schedulesByClassId = new Map();
  for (const card of cards) {
    const lesson = lessonMap[card.lessonid];
    if (!lesson || !lesson.classids || lesson.classids.length === 0) continue;

    const pObj = periods[card.period];
    if (!pObj) continue;
    const pNum = parseInt(pObj.period, 10);
    if (Number.isNaN(pNum)) continue;

    const duration = parseInt(card.durationperiods || lesson.durationperiods || 1, 10) || 1;
    const weeksBitmask = (card.weeks || lesson.weeks || '').trim();
    let weekParity = 'all';
    if (weeksBitmask === '10') weekParity = 'toq';
    else if (weeksBitmask === '01') weekParity = 'juft';

    let subgroupName = '';
    if (Array.isArray(lesson.groupids) && lesson.groupids.length > 0) {
      const parts = lesson.groupids
        .map(gid => groupMap[gid])
        .filter(g => g && !g.entireclass && g.name && !/весь класс|butun/i.test(g.name))
        .map(g => g.name);
      if (parts.length > 0) subgroupName = parts.join(', ');
    } else if (Array.isArray(lesson.groupnames) && lesson.groupnames.length > 0) {
      subgroupName = lesson.groupnames.join(', ');
    }

    const daysStr = card.days || '';
    for (const cid of lesson.classids) {
      let classSchedule = schedulesByClassId.get(cid);
      if (!classSchedule) {
        classSchedule = {};
        schedulesByClassId.set(cid, classSchedule);
      }

      for (let d = 0; d < 6; d++) {
        if (daysStr[d] !== '1') continue;
        classSchedule[d] = classSchedule[d] || {};

        for (let offset = 0; offset < duration; offset++) {
          const currentP = pNum + offset;
          if (currentP > 8) break;

          classSchedule[d][currentP] = classSchedule[d][currentP] || [];

          const subjData = subjects[lesson.subjectid] || { name: '?', color: '#CCCCCC', weight: 1 };
          classSchedule[d][currentP].push({
            subject: subjData.name,
            color: subjData.color,
            weight: subjData.weight,
            teacher: (lesson.teacherids || []).filter(Boolean).map(t => teachers[t] || t).join(', ') || '?',
            room: (card.classroomids || []).filter(Boolean).map(r => rooms[r] || r).join(', ') || '?',
            subgroup: subgroupName,
            weekParity,
            weeks: weeksBitmask,
            duration,
            isContinuation: offset > 0,
          });
        }
      }
    }
  }

  schedulesByClassId.forEach((_, cid) => {
    const c = classesById.get(cid);
    if (c?.name && !c.name.includes('FAKULTET') && !c.name.includes('KURS')) {
      classNamesList.push(c.name.trim());
    }
  });

  const buildingsByClassId = new Map();
  schedulesByClassId.forEach((classSchedule, cid) => {
    const binos = new Set();
    for (let d = 0; d < 6; d++) {
      if (!classSchedule[d]) continue;
      for (const p of Object.keys(classSchedule[d])) {
        const lessons = classSchedule[d][p];
        if (!Array.isArray(lessons)) continue;
        for (const l of lessons) {
          if (l.room && l.room !== '?' && !l.room.toLowerCase().includes('online')) {
            for (const r of l.room.split(',')) {
              const loc = parseRoomLocation(r.trim());
              if (loc && loc.bino) binos.add(loc.bino);
            }
          }
        }
      }
    }
    const sorted = Array.from(binos).sort((a, b) => {
      if (a === 'Asosiy bino') return -1;
      if (b === 'Asosiy bino') return 1;
      return a.localeCompare(b, undefined, { numeric: true });
    });
    buildingsByClassId.set(cid, sorted);
  });

  const occupiedBySlot = new Map();
  for (const card of cards) {
    const daysStr = card.days || '';
    const pObj = periods[card.period];
    if (!pObj) continue;
    const pNum = parseInt(pObj.period, 10);
    if (Number.isNaN(pNum) || pNum < 1 || pNum > 8) continue;
    const roomIds = card.classroomids || [];
    if (roomIds.length === 0) continue;

    const lesson = lessonMap[card.lessonid];
    const duration = parseInt(card.durationperiods || lesson?.durationperiods || 1, 10) || 1;

    for (let d = 0; d < 6; d++) {
      if (daysStr[d] === '1') {
        for (let offset = 0; offset < duration; offset++) {
          const currentP = pNum + offset;
          if (currentP > 8) break;
          const key = `${d}:${currentP}`;
          let set = occupiedBySlot.get(key);
          if (!set) {
            set = new Set();
            occupiedBySlot.set(key, set);
          }
          for (const rid of roomIds) set.add(String(rid));
        }
      }
    }
  }

  const roomEntries = Object.entries(rooms).filter(([, name]) => parseRoomLocation(name) !== null);
  const emptyRoomsMatrix = new Map();
  for (let d = 0; d < 6; d++) {
    for (let p = 1; p <= 8; p++) {
      const key = `${d}:${p}`;
      const occupied = occupiedBySlot.get(key);
      const empty = roomEntries
        .filter(([id]) => !occupied || !occupied.has(String(id)))
        .map(([, name]) => name.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
      emptyRoomsMatrix.set(key, empty);
    }
  }

  logger.info('EduPage database successfully indexed', {
    defaultNum,
    classesCount: schedulesByClassId.size,
    emptySlotsIndexed: emptyRoomsMatrix.size,
    indexingTimeMs: Date.now() - t0,
  });

  const ResourceController = require('../../infrastructure/resource-budget/ResourceController');
  ResourceController.maybeTriggerMemoryPressureGc({ reason: 'timetableIndexer.buildIndexedDatabase' });

  return {
    raw: null,
    defaultNum,
    fetchedAt: Date.now(),
    classesById,
    classesByName,
    classNamesList,
    schedulesByClassId,
    buildingsByClassId,
    emptyRoomsMatrix,
    _cardCount: cards.length,
    _classCount: rawClasses.length,
    _lessonCount: Object.keys(lessonMap).length,
    isUnchanged: false,
    isFromCircuitBreakerFallback: false,
  };
}

function syncCanonicalGroupsFromDatabase(db) {
  if (!db || !db.classesById) return;
  for (const c of db.classesById.values()) {
    if (c?.name) registerCanonicalGroup(c.name.trim());
    if (c?.short) registerCanonicalGroup(c.short.trim());
  }
}

function buildIndexedDatabaseSyncFromInput(rawOrPath, defaultNum) {
  if (typeof rawOrPath === 'string') {
    const content = fs.readFileSync(rawOrPath);
    const rawBuf = (content.length >= 2 && content[0] === 0x1f && content[1] === 0x8b)
      ? zlib.gunzipSync(content)
      : content;
    const raw = JSON.parse(rawBuf.toString('utf8'));
    return buildIndexedDatabase(raw, defaultNum || raw?._defaultNum || FALLBACK_DEFAULT_NUM);
  }
  if (Buffer.isBuffer(rawOrPath)) {
    const rawBuf = (rawOrPath.length >= 2 && rawOrPath[0] === 0x1f && rawOrPath[1] === 0x8b)
      ? zlib.gunzipSync(rawOrPath)
      : rawOrPath;
    const raw = JSON.parse(rawBuf.toString('utf8'));
    return buildIndexedDatabase(raw, defaultNum || raw?._defaultNum || FALLBACK_DEFAULT_NUM);
  }
  return buildIndexedDatabase(rawOrPath, defaultNum || rawOrPath?._defaultNum || FALLBACK_DEFAULT_NUM);
}

/**
 * Builds the indexed EduPage database off the main event loop via worker_threads
 * (with a 15s timeout and automatic synchronous fallback on failure).
 *
 * @param {string|Buffer|Object} rawOrPath Disk path, gzip/utf8 Buffer, or parsed JSON object
 * @param {string} [defaultNum]
 * @returns {Promise<Object>}
 */
async function buildIndexedDatabaseAsync(rawOrPath, defaultNum, options = {}) {
  if (!rawOrPath) {
    throw new Error('buildIndexedDatabaseAsync requires rawOrPath');
  }

  // Try Rust NAPI-RS AsyncTask indexer first when FEATURE_RUST_INDEXER is enabled
  try {
    const rustBridge = require('../rustBridge');
    if (rustBridge.isAvailable()) {
      if (typeof rawOrPath === 'string') {
        const rustDb = await rustBridge.indexTimetableFromFile(rawOrPath, defaultNum, options);
        if (rustDb) return rustDb;
      } else if (Buffer.isBuffer(rawOrPath)) {
        const rustDb = await rustBridge.indexTimetableFromBuffer(rawOrPath, defaultNum, options);
        if (rustDb) return rustDb;
      }
    }
  } catch (rustErr) {
    logger.debug('Rust indexer bridge skipped, using worker_threads fallback', { error: rustErr.message });
  }

  if (!isMainThread || (typeof rawOrPath === 'object' && !Buffer.isBuffer(rawOrPath))) {
    return buildIndexedDatabaseSyncFromInput(rawOrPath, defaultNum);
  }

  const workerPath = path.resolve(__dirname, '../../workers/timetableIndexWorker.js');
  const workerData = typeof rawOrPath === 'string'
    ? { diskPath: rawOrPath, defaultNum }
    : { rawBuffer: rawOrPath, defaultNum };

  try {
    const result = await new Promise((resolve, reject) => {
      let settled = false;
      const worker = new Worker(workerPath, { workerData });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        worker.terminate().catch(() => {});
        reject(new Error(`timetableIndexWorker timed out after ${WORKER_TIMEOUT_MS}ms`));
      }, WORKER_TIMEOUT_MS);
      if (timer.unref) timer.unref();

      worker.once('message', (msg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate().catch(() => {});
        if (msg && msg.ok && msg.result) {
          resolve(msg.result);
        } else {
          reject(new Error(msg?.error || 'timetableIndexWorker returned failure'));
        }
      });

      worker.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate().catch(() => {});
        reject(err);
      });

      worker.once('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`timetableIndexWorker exited unexpectedly with code ${code}`));
      });
    });

    syncCanonicalGroupsFromDatabase(result);
    return result;
  } catch (err) {
    // PERF-005: Avoid blocking main thread in production when a last-known-good snapshot exists
    if (process.env.NODE_ENV === 'production' && l1IndexedDatabase && !options.allowSyncFallback) {
      logger.warn('buildIndexedDatabaseAsync worker failed in production; keeping last-known-good L1 snapshot', {
        error: err.message,
      });
      return l1IndexedDatabase;
    }
    logger.warn('buildIndexedDatabaseAsync worker failed, falling back to synchronous indexing', {
      error: err.message,
    });
    return buildIndexedDatabaseSyncFromInput(rawOrPath, defaultNum);
  }
}

function getCachedIndexedDatabaseSync() {
  if (l1IndexedDatabase) return l1IndexedDatabase;
  const diskPath = resolveDiskCachePath();
  if (fs.existsSync(diskPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
      l1IndexedDatabase = buildIndexedDatabase(raw, raw._defaultNum || FALLBACK_DEFAULT_NUM);
      l1CacheTime = Date.now();
      return l1IndexedDatabase;
    } catch (err) {
      logger.warn('Failed to build indexed database synchronously from disk cache', { error: err.message });
    }
  }
  return null;
}

let isBackgroundRevalidating = false;
function revalidateInBackground() {
  if (isBackgroundRevalidating || isEduPageCircuitOpen()) return;
  isBackgroundRevalidating = true;
  getOrFetchIndexedData(true)
    .then((db) => {
      if (db && !db.isUnchanged) {
        try {
          const scheduleWatcher = require('../scheduleWatcherService');
          if (typeof scheduleWatcher.checkScheduleChanges === 'function') {
            scheduleWatcher.checkScheduleChanges(true).catch(e => {
              logger.debug('Watcher auto-check after background revalidation failed', { error: e.message });
            });
          }
        } catch {}
      }
    })
    .catch(err => {
      logger.warn('Background schedule revalidation failed (serving existing cache)', { error: err.message });
    })
    .finally(() => {
      isBackgroundRevalidating = false;
    });
}

async function resolveDefaultNum() {
  const now = Date.now();
  if (cachedDefaultNum && (now - cachedDefaultNumTime) < 30 * 60 * 1000) {
    return cachedDefaultNum;
  }
  try {
    const currentYear = new Date().getFullYear();
    const payload = { __args: [null, currentYear], __gsh: '00000000' };
    const res = await httpPost('/timetable/server/ttviewer.js?__func=getTTViewerData', payload, 10000);
    const num = res?.r?.regular?.default_num;
    if (num && String(num).trim()) {
      cachedDefaultNum = String(num).trim();
      cachedDefaultNumTime = now;
      return cachedDefaultNum;
    }
  } catch (err) {
    logger.debug('resolveDefaultNum network probe failed, falling back to cached value', { error: err.message });
    // SCH-001: Do NOT cache fallback version for 30 minutes on network failure
    if (!cachedDefaultNum) {
      cachedDefaultNumTime = 0;
    }
  }
  if (!cachedDefaultNum) {
    cachedDefaultNumTime = 0;
  }
  return cachedDefaultNum || FALLBACK_DEFAULT_NUM;
}

// SCH-009: Manual admin upload priority window (default 6h) prevents remote poll from immediately overwriting it
let manualUploadPriorityUntil = 0;

function setManualUploadOverride(ttlMs = 6 * 60 * 60 * 1000) {
  manualUploadPriorityUntil = Date.now() + Math.max(0, Number(ttlMs) || 0);
}

function isManualUploadOverrideActive(now = Date.now()) {
  return now < manualUploadPriorityUntil;
}

async function fetchRawTimetable(defaultNum) {
  const payload = { __args: [null, defaultNum.toString()], __gsh: '00000000' };
  return httpPost('/timetable/server/regulartt.js?__func=regularttGetData', payload, 20000);
}

async function fetchRawTimetableBuffer(defaultNum) {
  const payload = { __args: [null, defaultNum.toString()], __gsh: '00000000' };
  return httpPostBuffer('/timetable/server/regulartt.js?__func=regularttGetData', payload, 20000);
}

async function getOrFetchIndexedData(forceRefresh = false, options = {}) {
  const now = Date.now();

  if (!forceRefresh && l1IndexedDatabase) {
    if (now - l1CacheTime >= L1_CACHE_TTL && !isEduPageCircuitOpen() && !(isManualUploadOverrideActive(now) && !options?.forceRemote)) {
      revalidateInBackground();
    }
    return l1IndexedDatabase;
  }
  if (isManualUploadOverrideActive(now) && !options?.forceRemote && l1IndexedDatabase) {
    return l1IndexedDatabase;
  }

  if (!forceRefresh && !l1IndexedDatabase) {
    const diskPath = resolveDiskCachePath();
    if (fs.existsSync(diskPath)) {
      try {
        const [diskDb, diskHash] = await Promise.all([
          buildIndexedDatabaseAsync(diskPath),
          computeFileMd5(diskPath).catch(() => null),
        ]);
        l1IndexedDatabase = diskDb;
        l1CacheTime = Date.now();
        if (diskHash) lastRawTimetableHash = diskHash;
        logger.info('EduPage schedule cache instantly restored from L3 Disk Cache on cold boot', {
          classesCount: l1IndexedDatabase.schedulesByClassId.size,
        });
        return l1IndexedDatabase;
      } catch (diskErr) {
        logger.warn('Failed to build indexed database from disk cache on cold boot', { error: diskErr.message });
      }
    }
  }

  if (activeFetchPromise) {
    if (!forceRefresh || activeFetchPromiseIsForced) {
      return activeFetchPromise;
    }
    await activeFetchPromise.catch(() => {});
  }

  activeFetchPromiseIsForced = Boolean(forceRefresh);
  activeFetchPromise = (async () => {
    try {
      const defaultNum = await resolveDefaultNum();
      const redis = getRedisClient();
      const redisKey = `cache:edupage:raw:${defaultNum}`;

      if (!forceRefresh && redis) {
        try {
          const cachedData = typeof redis.getBuffer === 'function'
            ? await redis.getBuffer(redisKey)
            : await redis.get(redisKey);
          if (cachedData) {
            const rawBuf = Buffer.isBuffer(cachedData) ? cachedData : Buffer.from(String(cachedData), 'utf8');
            const built = await buildIndexedDatabaseAsync(rawBuf, defaultNum);
            if (built && built.schedulesByClassId) {
              l1IndexedDatabase = built;
              l1CacheTime = Date.now();
              return l1IndexedDatabase;
            }
          }
        } catch (redisErr) {
          logger.debug('Redis read for EduPage cache skipped or failed', { error: redisErr.message });
        }
      }

      let rawBuffer;
      const canAttemptNetwork = canAttemptEduPageNetwork();

      if (!canAttemptNetwork) {
        logger.warn('⚡ EduPage Circuit Breaker is OPEN. Serving from L3 Disk / Memory cache without network attempt.');
        if (l1IndexedDatabase) {
          l1IndexedDatabase.isFromCircuitBreakerFallback = true;
          return l1IndexedDatabase;
        }
        const diskPath = resolveDiskCachePath();
        if (fs.existsSync(diskPath)) {
          l1IndexedDatabase = await buildIndexedDatabaseAsync(diskPath, defaultNum);
          l1IndexedDatabase.isFromCircuitBreakerFallback = true;
          return l1IndexedDatabase;
        }
        throw new Error('EduPage Circuit Breaker is OPEN and no offline cache is available');
      }

      try {
        rawBuffer = await fetchRawTimetableBuffer(defaultNum);
        recordEduPageSuccess();
      } catch (netErr) {
        recordEduPageFailure(netErr);
        logger.warn('EduPage live network fetch failed, triggering Circuit Breaker fallback to L3/L1 cache', {
          error: netErr.message,
        });

        if (l1IndexedDatabase) {
          l1IndexedDatabase.isFromCircuitBreakerFallback = true;
          return l1IndexedDatabase;
        }
        const diskPath = resolveDiskCachePath();
        if (fs.existsSync(diskPath)) {
          l1IndexedDatabase = await buildIndexedDatabaseAsync(diskPath, defaultNum);
          l1IndexedDatabase.isFromCircuitBreakerFallback = true;
          return l1IndexedDatabase;
        }
        throw netErr;
      }

      const newHash = crypto.createHash('md5').update(rawBuffer).digest('hex');

      if (lastRawTimetableHash && newHash === lastRawTimetableHash && l1IndexedDatabase) {
        l1CacheTime = Date.now();
        l1IndexedDatabase.isUnchanged = true;
        l1IndexedDatabase.isFromCircuitBreakerFallback = false;
        return l1IndexedDatabase;
      }

      const prevCardCount = l1IndexedDatabase?._cardCount || 0;
      let built;
      try {
        // 1. Parse & validate once off the main V8 thread (Rust NAPI-RS / worker_threads)
        built = await buildIndexedDatabaseAsync(rawBuffer, defaultNum);
      } catch (buildErr) {
        logger.error('CRITICAL: Fetched EduPage payload failed parsing/Sanity Validation. Aborting overwrite.', {
          error: buildErr.message,
        });
        if (l1IndexedDatabase) return l1IndexedDatabase;
        const diskPath = resolveDiskCachePath();
        if (fs.existsSync(diskPath)) return buildIndexedDatabaseAsync(diskPath, defaultNum);
        throw buildErr;
      }

      if (prevCardCount > 0 && built._cardCount < prevCardCount * 0.5) {
        logger.error(`CRITICAL: Fetched EduPage payload failed relative Sanity Validation (card drop >50%: prev=${prevCardCount}, new=${built._cardCount}). Aborting overwrite.`);
        if (l1IndexedDatabase) return l1IndexedDatabase;
        const diskPath = resolveDiskCachePath();
        if (fs.existsSync(diskPath)) return buildIndexedDatabaseAsync(diskPath, defaultNum);
        throw new Error('Live timetable payload failed sanity validation and no valid cache available');
      }

      lastRawTimetableHash = newHash;
      l1IndexedDatabase = built;
      l1CacheTime = Date.now();
      l1IndexedDatabase.isUnchanged = false;
      l1IndexedDatabase.isFromCircuitBreakerFallback = false;

      // 2. Persist raw Buffer directly to L3 SSD disk atomically (zero JSON.stringify)
      const diskPath = resolveDiskCachePath();
      saveTimetableCacheAtomically(diskPath, rawBuffer).catch(err => {
        logger.error('Failed to atomically persist timetable cache to disk', { error: err.message });
      });

      // 3. Optional L2 Redis cache: GZIP-compressed directly from rawBuffer (zero stringification)
      if (redis && !redis.isDummy) {
        setImmediate(() => {
          zlib.gzip(rawBuffer, (gzErr, gzBuf) => {
            if (!gzErr && gzBuf && redis) {
              redis.set(redisKey, gzBuf, 'EX', REDIS_TTL_SEC).catch(err => {
                logger.debug('Optional EduPage Redis cache write failed', { error: err.message });
              });
            }
          });
        });
      }

      return l1IndexedDatabase;
    } finally {
      activeFetchPromise = null;
      activeFetchPromiseIsForced = false;
    }
  })();

  return activeFetchPromise;
}

async function getIndexedDatabase(forceFetch = false) {
  return getOrFetchIndexedData(forceFetch);
}

function findClassId(db, className) {
  if (!db || !className) return null;
  const canonical = getCanonicalGroupName(className) || className;
  const directId = db.classesByName.get(canonical);
  if (directId) return directId;

  const norm = normalizeGroupName(className);
  if (db.classesByName.has(norm)) return db.classesByName.get(norm);

  const base = extractGroupBase(className);
  if (base) {
    const baseNorm = normalizeGroupName(base);
    if (db.classesByName.has(baseNorm)) return db.classesByName.get(baseNorm);
  }

  const clean = canonical.trim().toUpperCase();
  if (db.classesByName.has(clean)) return db.classesByName.get(clean);

  return null;
}

async function getRawSchedule(className, forceFresh = false) {
  const db = await getOrFetchIndexedData(forceFresh);
  const classId = findClassId(db, className);
  if (!classId) return null;
  return db.schedulesByClassId.get(classId) || null;
}

async function getTimetableData(forceFresh = false) {
  return getOrFetchIndexedData(forceFresh);
}

async function getAllClassNames() {
  const db = await getOrFetchIndexedData(false);
  return db ? db.classNamesList : [];
}

async function getMetadataSignature(fetchFresh = false) {
  if (!canAttemptEduPageNetwork()) {
    logger.debug('EduPage Circuit Breaker is active; skipping metadata probe signature');
    return null;
  }

  try {
    const currentYear = new Date().getFullYear();
    const payload = { __args: [null, currentYear], __gsh: '00000000' };
    const res = await httpPost('/timetable/server/ttviewer.js?__func=getTTViewerData', payload, 10000, { isProbe: true });
    const regular = res?.r?.regular;
    if (!regular) return null;

    const defaultNum = regular.default_num || '';
    const activeTt = regular.timetables?.[0] || {};
    const ttNum = activeTt.tt_num || '';
    const text = activeTt.text || '';
    const datefrom = activeTt.datefrom || '';
    const changeEvent = res?.r?._changeEvents?.['dbi:global_settings'] || 0;

    if (!defaultNum && !ttNum) return null;

    recordEduPageSuccess();

    return `${defaultNum}:${ttNum}:${datefrom}:${text}:${changeEvent}`;
  } catch (err) {
    logger.warn('Failed to fetch EduPage metadata probe signature', { error: err.message });
    return null;
  }
}

async function hasClassLessonsOnDay(className, dayIndex) {
  if (dayIndex === 6) return false;
  const schedule = await getRawSchedule(className);
  if (!schedule || !schedule[dayIndex]) return false;
  return Object.keys(schedule[dayIndex]).length > 0;
}

async function manuallyIngestTimetable(payload, source = 'admin') {
  let raw = payload;
  if (Buffer.isBuffer(payload)) {
    try {
      raw = JSON.parse(payload.toString('utf8'));
    } catch (e) {
      throw new Error(`JSON parse error: ${e.message}`);
    }
  } else if (typeof payload === 'string') {
    try {
      raw = JSON.parse(payload);
    } catch (e) {
      throw new Error(`JSON parse error: ${e.message}`);
    }
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error('Payload must be an object or valid JSON string');
  }

  if (!validateTimetablePayload(raw, l1IndexedDatabase)) {
    throw new Error('Payload failed sanity validation: classes, cards, or subjects are missing or severely depleted.');
  }

  const defaultNum = raw._defaultNum || (await resolveDefaultNum());
  raw._defaultNum = defaultNum;

  const rawBuffer = Buffer.from(JSON.stringify(raw), 'utf8');
  await saveTimetableCacheAtomically(resolveDiskCachePath(), rawBuffer);
  lastRawTimetableHash = crypto.createHash('md5').update(rawBuffer).digest('hex');

  const redis = getRedisClient();
  if (redis && !redis.isDummy) {
    const redisKey = `cache:edupage:raw:${defaultNum}`;
    try {
      const gzBuf = await new Promise((resolve, reject) => {
        zlib.gzip(rawBuffer, (err, buf) => (err ? reject(err) : resolve(buf)));
      });
      await redis.set(redisKey, gzBuf, 'EX', REDIS_TTL_SEC).catch(() => {});
    } catch {}
  }

  l1IndexedDatabase = await buildIndexedDatabaseAsync(rawBuffer, defaultNum);
  l1CacheTime = Date.now();
  recordEduPageSuccess();

  logger.info(`Timetable successfully ingested manually from ${source}`, {
    classesCount: l1IndexedDatabase.schedulesByClassId.size,
    defaultNum,
  });

  return {
    ok: true,
    success: true,
    classesCount: l1IndexedDatabase.schedulesByClassId.size,
    lessonsCount: l1IndexedDatabase._lessonCount || 0,
    emptySlotsCount: l1IndexedDatabase.emptyRoomsMatrix.size,
    defaultNum,
  };
}

function getEduPageDiagnosticStatus() {
  const cb = typeof _getCircuitBreakerState === 'function' ? _getCircuitBreakerState() : { state: 'CLOSED', consecutiveFailures: 0, nextCircuitRetryTime: 0 };
  const diskPath = resolveDiskCachePath();
  const diskExists = fs.existsSync(diskPath);
  let diskStats = null;
  if (diskExists) {
    try {
      const st = fs.statSync(diskPath);
      diskStats = {
        sizeBytes: st.size,
        sizeMb: (st.size / 1024 / 1024).toFixed(2),
        modifiedAt: st.mtime.toISOString(),
      };
    } catch {}
  }

  return {
    circuitBreakerState: cb.state,
    consecutiveFailures: cb.consecutiveFailures,
    nextCircuitRetryInSec: Math.max(0, Math.ceil((cb.nextCircuitRetryTime - Date.now()) / 1000)),
    activeTransport: typeof getActiveTransportName === 'function' ? getActiveTransportName() : 'direct',
    proxyConfigured: typeof getConfiguredProxies === 'function' ? getConfiguredProxies().length > 0 : false,
    customBaseUrlConfigured: Boolean(process.env.EDUPAGE_BASE_URL || process.env.EDUPAGE_MIRROR_URL),
    sessionCookieActive: Boolean(sessionManager && sessionManager.cookie && Date.now() < sessionManager.cookieExpiresAt),
    cachedDefaultNum,
    hasL1Database: Boolean(l1IndexedDatabase),
    l1ClassesCount: l1IndexedDatabase?.classesById?.size || 0,
    l1IsFallback: Boolean(l1IndexedDatabase?.isFromCircuitBreakerFallback),
    lastCacheTimeAgoSec: l1CacheTime ? Math.floor((Date.now() - l1CacheTime) / 1000) : null,
    circuitBreaker: {
      isOpen: isEduPageCircuitOpen(),
    },
    l1Cache: {
      isLoaded: l1IndexedDatabase !== null,
      cachedAt: l1CacheTime ? new Date(l1CacheTime).toISOString() : null,
      classesCount: l1IndexedDatabase ? l1IndexedDatabase.schedulesByClassId.size : 0,
    },
    diskCache: {
      path: diskPath,
      exists: diskExists,
      stats: diskStats,
    },
  };
}

async function warmUpCache() {
  try {
    await getOrFetchIndexedData(false);
  } catch (err) {
    logger.warn('EduPage cache warm-up deferred to first user request', { error: err.message });
  }
}

module.exports = {
  FALLBACK_DEFAULT_NUM,
  resolveDiskCachePath,
  saveTimetableCacheAtomically,
  validateTimetablePayload,
  buildIndexedDatabase,
  buildIndexedDatabaseAsync,
  getCachedIndexedDatabaseSync,
  warmUpCache,
  getOrFetchIndexedData,
  getIndexedDatabase,
  getRawSchedule,
  getTimetableData,
  findClassId,
  getAllClassNames,
  resolveDefaultNum,
  getMetadataSignature,
  hasClassLessonsOnDay,
  manuallyIngestTimetable,
  getEduPageDiagnosticStatus,
  setManualUploadOverride,
  isManualUploadOverrideActive,
  getLastRawTimetableHash: () => lastRawTimetableHash,
  resetRawTimetableHash: () => { lastRawTimetableHash = null; },
};
