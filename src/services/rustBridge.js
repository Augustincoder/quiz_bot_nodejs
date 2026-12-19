'use strict';

const fs = require('fs');
const path = require('path');
const logger = require('../core/logger');
const featureFlagService = require('./featureFlagService');
const { registerCanonicalGroup } = require('./edupage/groupNormalizer');

const FEATURE_RUST_INDEXER = 'FEATURE_RUST_INDEXER';
const FEATURE_RUST_IMAGE = 'FEATURE_RUST_IMAGE';

const RUST_CORE_DIR = path.resolve(__dirname, '../../rust-core');

function getPlatformBinaryCandidates() {
  const { platform, arch } = process;
  const names = [];

  if (platform === 'linux' && arch === 'x64') {
    names.push('quiz_rust_core.linux-x64-gnu.node');
  } else if (platform === 'linux' && arch === 'arm64') {
    names.push('quiz_rust_core.linux-arm64-gnu.node');
  } else if (platform === 'win32' && arch === 'x64') {
    names.push('quiz_rust_core.win32-x64-msvc.node');
    names.push('quiz_rust_core.win32-x64-gnu.node');
  } else if (platform === 'darwin' && arch === 'arm64') {
    names.push('quiz_rust_core.darwin-arm64.node');
  } else if (platform === 'darwin' && arch === 'x64') {
    names.push('quiz_rust_core.darwin-x64.node');
  }

  names.push('quiz_rust_core.node');

  const candidates = [];
  for (const name of names) {
    candidates.push(path.join(RUST_CORE_DIR, name));
    candidates.push(path.join(RUST_CORE_DIR, 'prebuilt', name));
  }
  return candidates;
}

let nativeBinding = null;
let loadedBinaryPath = null;
let loadError = null;

function tryLoadNativeBinding() {
  if (nativeBinding) return nativeBinding;
  const candidates = getPlatformBinaryCandidates();

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const loaded = require(candidate);
      if (loaded && typeof loaded.healthCheck === 'function') {
        nativeBinding = loaded;
        loadedBinaryPath = candidate;
        loadError = null;
        logger.info('rustBridge: native NAPI-RS module loaded', { path: candidate });
        return nativeBinding;
      }
    } catch (err) {
      loadError = err;
      logger.warn('rustBridge: failed to load candidate native module', {
        path: candidate,
        error: err.message,
      });
    }
  }

  return null;
}

tryLoadNativeBinding();

function isAvailable() {
  return Boolean(nativeBinding);
}

function getStatus() {
  return {
    available: isAvailable(),
    loadedBinaryPath,
    loadError: loadError ? loadError.message : null,
    platform: `${process.platform}-${process.arch}`,
  };
}

function healthCheck() {
  if (!nativeBinding || typeof nativeBinding.healthCheck !== 'function') {
    return 'unavailable';
  }
  try {
    return nativeBinding.healthCheck();
  } catch (err) {
    return `error: ${err.message}`;
  }
}

/**
 * Triggers glibc malloc_trim(0) on Linux to return retained native arena pages to the OS.
 * Returns false safely on non-Linux hosts or when the native module is unavailable.
 */
function trimNativeMemory() {
  if (!nativeBinding || typeof nativeBinding.trimNativeMemory !== 'function') {
    return false;
  }
  try {
    return Boolean(nativeBinding.trimNativeMemory());
  } catch (err) {
    logger.debug('rustBridge.trimNativeMemory failed', { error: err.message });
    return false;
  }
}

function isFlagEnabled(flagKey, options = {}) {
  if (!isAvailable()) return false;
  if (options.bypassFlag === true) return true;

  // Background/system jobs without userId must not hash undefined -> bucket 0 under PERCENT_*;
  // only allow them when state === PUBLIC (or explicit isAdmin === true when not OFF).
  if ((options.userId === null || options.userId === undefined) && options.isAdmin !== true) {
    const state = featureFlagService.getFeatureState(flagKey);
    return state === featureFlagService.STATES.PUBLIC;
  }

  return featureFlagService.isFeatureEnabledSync(flagKey, options.userId, {
    chatId: options.chatId,
    isAdmin: options.isAdmin,
    isGroup: options.isGroup,
  });
}

function hydrateIndexedDatabase(rustResult, defaultNum) {
  const classesById = new Map();
  const classesByName = new Map();
  const schedulesByClassId = new Map();
  const hashesByClassId = new Map();
  const buildingsByClassId = new Map();
  const emptyRoomsMatrix = new Map();

  for (const cls of (rustResult.classes || [])) {
    classesById.set(cls.id, {
      id: cls.id,
      name: cls.name,
      short: cls.short,
    });
    if (cls.name) registerCanonicalGroup(cls.name.trim());
    if (cls.short) registerCanonicalGroup(cls.short.trim());
  }

  for (const [k, cid] of (rustResult.classNameEntries || [])) {
    classesByName.set(k, cid);
  }

  for (const entry of (rustResult.schedules || [])) {
    const parsed = typeof entry.scheduleJson === 'string'
      ? JSON.parse(entry.scheduleJson)
      : entry.schedule;
    schedulesByClassId.set(entry.classId, parsed);
    if (entry.scheduleHash) {
      hashesByClassId.set(entry.classId, entry.scheduleHash);
    }
  }

  for (const entry of (rustResult.buildings || [])) {
    buildingsByClassId.set(entry.classId, entry.buildings);
  }

  for (const entry of (rustResult.emptyRooms || [])) {
    emptyRoomsMatrix.set(entry.slotKey, entry.rooms);
  }

  return {
    raw: null,
    defaultNum: rustResult.defaultNum || defaultNum || '94',
    fetchedAt: Date.now(),
    classesById,
    classesByName,
    classNamesList: rustResult.classNamesList || [],
    schedulesByClassId,
    hashesByClassId,
    buildingsByClassId,
    emptyRoomsMatrix,
    _cardCount: rustResult.cardCount || 0,
    _classCount: rustResult.classCount || 0,
    _lessonCount: rustResult.lessonCount || 0,
    isUnchanged: false,
    isFromCircuitBreakerFallback: false,
    _engine: 'rust-napi',
  };
}

async function indexTimetableFromFile(filePath, defaultNum = '94', options = {}) {
  const fallback = options.fallback;
  if (!isFlagEnabled(FEATURE_RUST_INDEXER, options) || typeof nativeBinding.indexTimetableFromFile !== 'function') {
    return typeof fallback === 'function' ? fallback() : null;
  }

  try {
    const res = await nativeBinding.indexTimetableFromFile(String(filePath), String(defaultNum || '94'));
    return hydrateIndexedDatabase(res, defaultNum);
  } catch (err) {
    logger.warn('rustBridge.indexTimetableFromFile failed, falling back to JS', { error: err.message });
    featureFlagService.recordFeatureError(FEATURE_RUST_INDEXER, err);
    return typeof fallback === 'function' ? fallback() : null;
  }
}

async function indexTimetableFromBuffer(buffer, defaultNum = '94', options = {}) {
  const fallback = options.fallback;
  if (!isFlagEnabled(FEATURE_RUST_INDEXER, options) || typeof nativeBinding.indexTimetableFromBuffer !== 'function') {
    return typeof fallback === 'function' ? fallback() : null;
  }

  try {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const res = await nativeBinding.indexTimetableFromBuffer(buf, String(defaultNum || '94'));
    return hydrateIndexedDatabase(res, defaultNum);
  } catch (err) {
    logger.warn('rustBridge.indexTimetableFromBuffer failed, falling back to JS', { error: err.message });
    featureFlagService.recordFeatureError(FEATURE_RUST_INDEXER, err);
    return typeof fallback === 'function' ? fallback() : null;
  }
}

async function computeScheduleHash(schedule, options = {}) {
  const fallback = options.fallback;
  if (!isFlagEnabled(FEATURE_RUST_INDEXER, options) || typeof nativeBinding.computeScheduleHash !== 'function') {
    return typeof fallback === 'function' ? fallback() : null;
  }

  try {
    const json = typeof schedule === 'string' ? schedule : JSON.stringify(schedule || {});
    return await nativeBinding.computeScheduleHash(json);
  } catch (err) {
    logger.warn('rustBridge.computeScheduleHash failed, falling back to JS', { error: err.message });
    featureFlagService.recordFeatureError(FEATURE_RUST_INDEXER, err);
    return typeof fallback === 'function' ? fallback() : null;
  }
}

async function diffSchedules(oldSchedule, newSchedule, options = {}) {
  const fallback = options.fallback;
  if (!isFlagEnabled(FEATURE_RUST_INDEXER, options) || typeof nativeBinding.diffSchedules !== 'function') {
    return typeof fallback === 'function' ? fallback() : null;
  }

  try {
    const oldJson = typeof oldSchedule === 'string' ? oldSchedule : JSON.stringify(oldSchedule || {});
    const newJson = typeof newSchedule === 'string' ? newSchedule : JSON.stringify(newSchedule || {});
    const resJson = await nativeBinding.diffSchedules(oldJson, newJson);
    return JSON.parse(resJson);
  } catch (err) {
    logger.warn('rustBridge.diffSchedules failed, falling back to JS', { error: err.message });
    featureFlagService.recordFeatureError(FEATURE_RUST_INDEXER, err);
    return typeof fallback === 'function' ? fallback() : null;
  }
}

async function computeScheduleHashesBatch(items, options = {}) {
  const fallback = options.fallback;
  if (!isFlagEnabled(FEATURE_RUST_INDEXER, options) || typeof nativeBinding.computeScheduleHashesBatch !== 'function') {
    return typeof fallback === 'function' ? fallback() : null;
  }

  try {
    const payload = JSON.stringify(items);
    const outJson = await nativeBinding.computeScheduleHashesBatch(payload);
    return JSON.parse(outJson);
  } catch (err) {
    logger.warn('rustBridge.computeScheduleHashesBatch failed, falling back to JS', { error: err.message });
    featureFlagService.recordFeatureError(FEATURE_RUST_INDEXER, err);
    return typeof fallback === 'function' ? fallback() : null;
  }
}

async function renderSchedulePng({ className, schedule, themeName = 'dark', userId, chatId, isAdmin, isGroup, bypassFlag, fallback } = {}) {
  const opts = { userId, chatId, isAdmin, isGroup, bypassFlag };
  if (!isFlagEnabled(FEATURE_RUST_IMAGE, opts) || typeof nativeBinding.renderSchedulePng !== 'function') {
    return typeof fallback === 'function' ? fallback() : null;
  }

  try {
    const scheduleJson = typeof schedule === 'string' ? schedule : JSON.stringify(schedule || {});
    const buf = await nativeBinding.renderSchedulePng(String(className || ''), scheduleJson, String(themeName || 'dark'));
    return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  } catch (err) {
    logger.warn('rustBridge.renderSchedulePng failed, falling back to sharp', { error: err.message });
    featureFlagService.recordFeatureError(FEATURE_RUST_IMAGE, err);
    return typeof fallback === 'function' ? fallback() : null;
  }
}

module.exports = {
  FEATURE_RUST_INDEXER,
  FEATURE_RUST_IMAGE,
  isAvailable,
  isFlagEnabled,
  getStatus,
  healthCheck,
  trimNativeMemory,
  tryLoadNativeBinding,
  indexTimetableFromFile,
  indexTimetableFromBuffer,
  computeScheduleHash,
  computeScheduleHashesBatch,
  diffSchedules,
  renderSchedulePng,
};
