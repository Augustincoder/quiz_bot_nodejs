'use strict';

const { Markup } = require('telegraf');
const dbService = require('../../services/dbService');
const logger = require('../../core/logger');
const { escapeHtml, sanitizeForTelegram } = require('../../core/utils');

const PER_PAGE = 10;
const BATCH_SIZE = 20;
const RATE_LIMIT_MS = 1000;
const CACHE_TTL_MS = 30_000;
const MAX_DOCX_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_TIMETABLE_DOC_SIZE = 15 * 1024 * 1024; // 15MB
const MAX_ADMIN_CACHE_SIZE = 500;

/**
 * Strips ALL non-UTF-8 safe characters and Telegram-breaking sequences.
 */
function toSafeUtf8(str) {
  if (!str) return '';
  try {
    str = String(str);
    str = str.replace(/\0/g, '');
    str = str.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
    str = str.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, '');
    str = str.replace(/[\uFFF0-\uFFFF]/g, '');
    str = str.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const buf = Buffer.from(str, 'utf8');
    return buf.toString('utf8').trim();
  } catch {
    return String(str).replace(/[^\x20-\x7E]/g, '').trim();
  }
}

/**
 * Safely truncate a UTF-8 string at a grapheme-safe boundary.
 */
function safeTruncate(str, maxLen) {
  if (!str || str.length <= maxLen) return str;
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    const segmenter = new Intl.Segmenter();
    const segments = [...segmenter.segment(str)];
    let result = '';
    for (const { segment } of segments) {
      if ((result + segment).length > maxLen) break;
      result += segment;
    }
    return result;
  }
  return str.slice(0, maxLen);
}

/**
 * Full pipeline: sanitize -> escape HTML -> truncate.
 */
function safeUserText(raw, maxLen = 50) {
  const cleaned = toSafeUtf8(sanitizeForTelegram(raw || ''));
  const truncated = safeTruncate(cleaned, maxLen);
  return escapeHtml(truncated) || 'Ismsiz';
}

const _cache = new Map();

function cacheSet(key, data, ttl = CACHE_TTL_MS) {
  if (_cache.size >= MAX_ADMIN_CACHE_SIZE && !_cache.has(key)) {
    const oldestKey = _cache.keys().next().value;
    if (oldestKey !== undefined) _cache.delete(oldestKey);
  }
  _cache.set(key, { data, expiry: Date.now() + ttl });
}

function cacheGet(key) {
  const entry = _cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiry) {
    _cache.delete(key);
    return null;
  }
  return entry.data;
}

function cacheInvalidate(prefix) {
  for (const key of _cache.keys()) {
    if (key.startsWith(prefix)) _cache.delete(key);
  }
}

const _inFlight = new Map();

function isInFlight(userId, action, cooldownMs = 2000) {
  const key = `${userId}:${action}`;
  const last = _inFlight.get(key);
  if (last && Date.now() - last < cooldownMs) return true;
  _inFlight.set(key, Date.now());
  setTimeout(() => _inFlight.delete(key), cooldownMs + 100);
  return false;
}

async function getAdminDashboardStats(forceRefresh = false) {
  const CACHE_KEY = 'admin:dashboard:stats';
  if (!forceRefresh) {
    const cached = cacheGet(CACHE_KEY);
    if (cached) return cached;
  }

  const defaults = {
    totalUsers: 0,
    activeUsers: 0,
    totalTests: 0,
    todayTests: 0,
    avgScore: 0,
    totalCorrect: 0,
    totalWrong: 0,
  };

  try {
    const result = typeof dbService.getAggregatedAdminStats === 'function'
      ? await dbService.getAggregatedAdminStats()
      : defaults;
    cacheSet(CACHE_KEY, result);
    return result;
  } catch (err) {
    logger.error('getAdminDashboardStats', err);
    return defaults;
  }
}

function buildDashboardKb() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('📢 Xabar yuborish', 'admin_broadcast'),
      Markup.button.callback('➕ Test qo\'shish', 'admin_add_test'),
    ],
    [
      Markup.button.callback('🤖 AI Testlar', 'admin_ai_tests'),
      Markup.button.callback('📊 AI Limitlar', 'admin_ai_stats'),
    ],
    [
      Markup.button.callback('👥 Foydalanuvchilar', 'admin_users_page_0'),
      Markup.button.callback('🔍 Qidirish', 'admin_search_user'),
    ],
    [
      Markup.button.callback('📅 Jadvallarni sinxronlash', 'admin_sync_timetables'),
      Markup.button.callback('📈 Batafsil stat.', 'admin_stats'),
    ],
    [
      Markup.button.callback('🌐 EduPage Holati', 'admin_edupage_status'),
      Markup.button.callback('📥 Jadval Yuklash', 'admin_upload_timetable_prompt'),
    ],
    [
      Markup.button.callback('🎛 Feature Flags & Rollout', 'flags_dash'),
      Markup.button.callback('🎉 Bayram va Ta\'til', 'admin_holidays_dash'),
    ],
    [
      Markup.button.callback('🔄 Yangilash', 'admin_refresh_dashboard'),
      Markup.button.callback('🏠 Asosiy Menyu', 'back_to_main'),
    ],
  ]);
}

function buildDashboardText(stats) {
  const activityPct = stats.totalUsers
    ? Math.round((stats.activeUsers / stats.totalUsers) * 100)
    : 0;

  return (
    `🎛 <b>ADMIN DASHBOARD</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📊 <b>REAL-TIME STATISTIKA</b>\n\n` +
    `👥 <b>Foydalanuvchilar:</b>\n` +
    `├─ Jami: <b>${stats.totalUsers}</b> ta\n` +
    `├─ Faol (7 kun): <b>${stats.activeUsers}</b> ta\n` +
    `└─ Faollik: <b>${activityPct}%</b>\n\n` +
    `📝 <b>Testlar:</b>\n` +
    `├─ Jami yechilgan: <b>${stats.totalTests}</b> ta\n` +
    `├─ Bugun: <b>${stats.todayTests}</b> ta\n` +
    `└─ O'rtacha ball: <b>${stats.avgScore}%</b>\n\n` +
    `✅ To'g'ri: <b>${stats.totalCorrect}</b> | ❌ Xato: <b>${stats.totalWrong}</b>\n\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `<i>Oxirgi yangilanish: ${new Date().toLocaleTimeString('uz-UZ')}</i>`
  );
}

async function buildPanelContent(forceRefresh = false) {
  const stats = await getAdminDashboardStats(forceRefresh);
  return {
    text: buildDashboardText(stats),
    kb: buildDashboardKb(),
  };
}

module.exports = {
  PER_PAGE,
  BATCH_SIZE,
  RATE_LIMIT_MS,
  CACHE_TTL_MS,
  MAX_DOCX_SIZE,
  MAX_TIMETABLE_DOC_SIZE,
  MAX_ADMIN_CACHE_SIZE,
  toSafeUtf8,
  safeTruncate,
  safeUserText,
  cacheSet,
  cacheGet,
  cacheInvalidate,
  isInFlight,
  getAdminDashboardStats,
  buildDashboardKb,
  buildDashboardText,
  buildPanelContent,
};
