'use strict';

/**
 * Weather Settings Repository
 *
 * Manages per-user smart weather alert preferences with:
 * - Auto-bootstrap of `public.user_weather_settings` in PostgreSQL on startup
 * - Multi-tier caching: L1 TTLMap (3 min) -> L2 Redis (24h) -> L3 PostgreSQL
 * - Batch map cache for O(1) cron lookups across 10,000+ subscribers
 * - Isolated memory-only mode for deterministic unit tests
 */

const logger = require('../core/logger');
const { TTLMap } = require('../core/utils');

function getPg() {
  try {
    return require('../lib/postgres');
  } catch {
    return null;
  }
}

function getRedisClient() {
  if (_memoryOnlyMode || !process.env.REDIS_URL) return null;
  try {
    const r = require('../services/redisService');
    if (r && !r.isDummy) return r;
  } catch {}
  return null;
}

const DEFAULT_WEATHER_SETTINGS = Object.freeze({
  weather_enabled: true,
  pre_class_enabled: true,
  pre_class_mode: 'offset_before_first',
  pre_class_offset_min: 90,
  custom_morning_time: '06:30',
  custom_afternoon_time: '11:30',
  pre_dismissal_enabled: true,
  pre_dismissal_offset_min: 30,
  pre_dismissal_mode: 'always',
  temp_drop_threshold_c: 5,
  severe_alerts_enabled: true,
  clothing_tips_enabled: true,
});

const ALLOWED_MODES = new Set(['offset_before_first', 'custom_time', 'shift_aware', 'disabled']);
const ALLOWED_PRE_OFFSETS = new Set([30, 45, 60, 90, 120]);
const ALLOWED_END_OFFSETS = new Set([15, 30, 45]);
const ALLOWED_END_MODES = new Set(['always', 'alerts_only']);
const ALLOWED_DROP_THRESHOLDS = new Set([3, 5, 7]);

const L1_PREFS_TTL_MS = 3 * 60 * 1000;
const REDIS_PREFS_TTL_SEC = 24 * 60 * 60;

const weatherPrefsCache = new TTLMap(L1_PREFS_TTL_MS, 5000);
let _allPrefsMap = null;
let _allPrefsExpiresAt = 0;
let _memoryOnlyMode = false;
let _initialized = false;

function normalizeWeatherPrefs(telegramId, raw = {}) {
  const uid = Number(telegramId) || 0;
  const mode = ALLOWED_MODES.has(raw.pre_class_mode)
    ? raw.pre_class_mode
    : DEFAULT_WEATHER_SETTINGS.pre_class_mode;
  const preOffset = ALLOWED_PRE_OFFSETS.has(Number(raw.pre_class_offset_min))
    ? Number(raw.pre_class_offset_min)
    : DEFAULT_WEATHER_SETTINGS.pre_class_offset_min;
  const endOffset = ALLOWED_END_OFFSETS.has(Number(raw.pre_dismissal_offset_min))
    ? Number(raw.pre_dismissal_offset_min)
    : DEFAULT_WEATHER_SETTINGS.pre_dismissal_offset_min;
  const endMode = ALLOWED_END_MODES.has(raw.pre_dismissal_mode)
    ? raw.pre_dismissal_mode
    : DEFAULT_WEATHER_SETTINGS.pre_dismissal_mode;
  const dropThresh = ALLOWED_DROP_THRESHOLDS.has(Number(raw.temp_drop_threshold_c))
    ? Number(raw.temp_drop_threshold_c)
    : DEFAULT_WEATHER_SETTINGS.temp_drop_threshold_c;

  return {
    telegram_id: uid,
    weather_enabled: raw.weather_enabled !== false,
    pre_class_enabled: raw.pre_class_enabled !== false,
    pre_class_mode: mode,
    pre_class_offset_min: preOffset,
    custom_morning_time: typeof raw.custom_morning_time === 'string' && /^\d{2}:\d{2}$/.test(raw.custom_morning_time)
      ? raw.custom_morning_time
      : DEFAULT_WEATHER_SETTINGS.custom_morning_time,
    custom_afternoon_time: typeof raw.custom_afternoon_time === 'string' && /^\d{2}:\d{2}$/.test(raw.custom_afternoon_time)
      ? raw.custom_afternoon_time
      : DEFAULT_WEATHER_SETTINGS.custom_afternoon_time,
    pre_dismissal_enabled: raw.pre_dismissal_enabled !== false,
    pre_dismissal_offset_min: endOffset,
    pre_dismissal_mode: endMode,
    temp_drop_threshold_c: dropThresh,
    severe_alerts_enabled: raw.severe_alerts_enabled !== false,
    clothing_tips_enabled: raw.clothing_tips_enabled !== false,
  };
}

async function init() {
  if (_initialized || _memoryOnlyMode) return true;
  const pg = getPg();
  if (pg && typeof pg.isPostgresAvailable === 'function' && pg.isPostgresAvailable()) {
    try {
      await pg.query(`
        CREATE TABLE IF NOT EXISTS public.user_weather_settings (
          telegram_id BIGINT PRIMARY KEY,
          weather_enabled BOOLEAN NOT NULL DEFAULT true,
          pre_class_enabled BOOLEAN NOT NULL DEFAULT true,
          pre_class_mode TEXT NOT NULL DEFAULT 'offset_before_first',
          pre_class_offset_min INTEGER NOT NULL DEFAULT 90,
          custom_morning_time TEXT DEFAULT '06:30',
          custom_afternoon_time TEXT DEFAULT '11:30',
          pre_dismissal_enabled BOOLEAN NOT NULL DEFAULT true,
          pre_dismissal_offset_min INTEGER NOT NULL DEFAULT 30,
          pre_dismissal_mode TEXT NOT NULL DEFAULT 'always',
          temp_drop_threshold_c INTEGER NOT NULL DEFAULT 5,
          severe_alerts_enabled BOOLEAN NOT NULL DEFAULT true,
          clothing_tips_enabled BOOLEAN NOT NULL DEFAULT true,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_user_weather_settings_enabled
          ON public.user_weather_settings (weather_enabled);
      `);
      _initialized = true;
      return true;
    } catch (err) {
      logger.warn('weatherRepository.init table bootstrap skipped', { error: err.message });
    }
  }
  _initialized = true;
  return true;
}

function invalidateWeatherPrefsCache(telegramId = null) {
  if (telegramId) {
    weatherPrefsCache.delete(String(Number(telegramId)));
  } else {
    weatherPrefsCache.clear();
  }
  _allPrefsMap = null;
  _allPrefsExpiresAt = 0;
}

function sweepWeatherCaches() {
  try {
    weatherPrefsCache.sweep();
    if (_allPrefsMap && Date.now() > _allPrefsExpiresAt) {
      _allPrefsMap = null;
      _allPrefsExpiresAt = 0;
    }
  } catch {}
}

function setMemoryOnlyMode(enabled) {
  _memoryOnlyMode = Boolean(enabled);
}

function resetForTests() {
  weatherPrefsCache.clear();
  _allPrefsMap = null;
  _allPrefsExpiresAt = 0;
  _initialized = false;
}

async function getUserWeatherSettings(telegramId) {
  const uid = Number(telegramId);
  if (!uid) return normalizeWeatherPrefs(0, DEFAULT_WEATHER_SETTINGS);
  const key = String(uid);

  const l1 = weatherPrefsCache.get(key);
  if (l1) return l1;

  if (_memoryOnlyMode) {
    return normalizeWeatherPrefs(uid, DEFAULT_WEATHER_SETTINGS);
  }

  const redis = getRedisClient();
  const redisKey = `weather:prefs:${uid}`;
  if (redis && typeof redis.get === 'function') {
    try {
      const raw = await redis.get(redisKey);
      if (raw) {
        const parsed = normalizeWeatherPrefs(uid, JSON.parse(raw));
        weatherPrefsCache.set(key, parsed);
        return parsed;
      }
    } catch (err) {
      logger.debug('weatherRepository Redis read error', { error: err.message });
    }
  }

  const pg = getPg();
  if (pg && typeof pg.isPostgresAvailable === 'function' && pg.isPostgresAvailable()) {
    try {
      const res = await pg.query('SELECT * FROM public.user_weather_settings WHERE telegram_id = $1 LIMIT 1', [uid]);
      if (res.rows && res.rows[0]) {
        const normalized = normalizeWeatherPrefs(uid, res.rows[0]);
        weatherPrefsCache.set(key, normalized);
        if (redis && typeof redis.set === 'function') {
          redis.set(redisKey, JSON.stringify(normalized), 'EX', REDIS_PREFS_TTL_SEC).catch(() => {});
        }
        return normalized;
      }
    } catch (pgErr) {
      logger.debug('weatherRepository PG read fallback', { error: pgErr.message });
    }
  }

  return normalizeWeatherPrefs(uid, DEFAULT_WEATHER_SETTINGS);
}

async function upsertUserWeatherSettings(telegramId, patch = {}) {
  const uid = Number(telegramId);
  if (!uid || !patch || typeof patch !== 'object') return false;

  const existing = await getUserWeatherSettings(uid);
  const merged = normalizeWeatherPrefs(uid, { ...existing, ...patch });

  if (_memoryOnlyMode) {
    weatherPrefsCache.set(String(uid), merged);
    if (_allPrefsMap instanceof Map) {
      _allPrefsMap.set(uid, merged);
    }
    return merged;
  }

  // DB-10: DB-first write — never update L1/Redis caches if PostgreSQL commit fails
  const pg = getPg();
  if (!pg || typeof pg.isPostgresAvailable !== 'function' || !pg.isPostgresAvailable()) {
    logger.warn('weatherRepository.upsert aborted: PostgreSQL unavailable', { userId: uid });
    return false;
  }

  try {
    await pg.query(
      `
      INSERT INTO public.user_weather_settings (
        telegram_id, weather_enabled, pre_class_enabled, pre_class_mode,
        pre_class_offset_min, custom_morning_time, custom_afternoon_time,
        pre_dismissal_enabled, pre_dismissal_offset_min, pre_dismissal_mode,
        temp_drop_threshold_c, severe_alerts_enabled, clothing_tips_enabled, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW())
      ON CONFLICT (telegram_id) DO UPDATE SET
        weather_enabled = EXCLUDED.weather_enabled,
        pre_class_enabled = EXCLUDED.pre_class_enabled,
        pre_class_mode = EXCLUDED.pre_class_mode,
        pre_class_offset_min = EXCLUDED.pre_class_offset_min,
        custom_morning_time = EXCLUDED.custom_morning_time,
        custom_afternoon_time = EXCLUDED.custom_afternoon_time,
        pre_dismissal_enabled = EXCLUDED.pre_dismissal_enabled,
        pre_dismissal_offset_min = EXCLUDED.pre_dismissal_offset_min,
        pre_dismissal_mode = EXCLUDED.pre_dismissal_mode,
        temp_drop_threshold_c = EXCLUDED.temp_drop_threshold_c,
        severe_alerts_enabled = EXCLUDED.severe_alerts_enabled,
        clothing_tips_enabled = EXCLUDED.clothing_tips_enabled,
        updated_at = NOW()
      `,
      [
        merged.telegram_id,
        merged.weather_enabled,
        merged.pre_class_enabled,
        merged.pre_class_mode,
        merged.pre_class_offset_min,
        merged.custom_morning_time,
        merged.custom_afternoon_time,
        merged.pre_dismissal_enabled,
        merged.pre_dismissal_offset_min,
        merged.pre_dismissal_mode,
        merged.temp_drop_threshold_c,
        merged.severe_alerts_enabled,
        merged.clothing_tips_enabled,
      ]
    );
  } catch (pgErr) {
    logger.error('weatherRepository.upsert PG error:', { error: pgErr.message });
    return false;
  }

  weatherPrefsCache.set(String(uid), merged);
  if (_allPrefsMap instanceof Map) {
    _allPrefsMap.set(uid, merged);
  }

  const redis = getRedisClient();
  if (redis && typeof redis.set === 'function') {
    redis.set(`weather:prefs:${uid}`, JSON.stringify(merged), 'EX', REDIS_PREFS_TTL_SEC).catch(() => {});
  }

  return merged;
}

async function getAllWeatherSettingsMap(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && _allPrefsMap instanceof Map && now < _allPrefsExpiresAt) {
    return _allPrefsMap;
  }

  if (_memoryOnlyMode) {
    const map = new Map();
    for (const [k, v] of weatherPrefsCache.entries()) {
      map.set(Number(k), v);
    }
    _allPrefsMap = map;
    _allPrefsExpiresAt = now + L1_PREFS_TTL_MS;
    return map;
  }

  const map = new Map();
  const pg = getPg();
  if (pg && typeof pg.isPostgresAvailable === 'function' && pg.isPostgresAvailable()) {
    try {
      const res = await pg.query('SELECT * FROM public.user_weather_settings');
      for (const row of res.rows || []) {
        const norm = normalizeWeatherPrefs(row.telegram_id, row);
        map.set(norm.telegram_id, norm);
        weatherPrefsCache.set(String(norm.telegram_id), norm);
      }
      _allPrefsMap = map;
      _allPrefsExpiresAt = now + L1_PREFS_TTL_MS;
      return map;
    } catch (pgErr) {
      logger.debug('weatherRepository.getAllWeatherSettingsMap PG fallback', { error: pgErr.message });
    }
  }

  for (const [k, v] of weatherPrefsCache.entries()) {
    map.set(Number(k), v);
  }
  _allPrefsMap = map;
  _allPrefsExpiresAt = now + L1_PREFS_TTL_MS;
  return map;
}

module.exports = {
  DEFAULT_WEATHER_SETTINGS,
  init,
  normalizeWeatherPrefs,
  getUserWeatherSettings,
  upsertUserWeatherSettings,
  getAllWeatherSettingsMap,
  invalidateWeatherPrefsCache,
  sweepWeatherCaches,
  setMemoryOnlyMode,
  resetForTests,
};
