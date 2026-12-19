'use strict';

/**
 * Smart Holiday & Admin Vacation Calendar Service
 *
 * Manages:
 * - Official Uzbekistan public holidays & PF-257 / Art. 208 days off (2026–2027+)
 * - Admin-configured vacations (date ranges), single-day holidays, and workday overrides
 * - Multi-tier persistence: L1 Memory -> L2 Redis -> L3 PostgreSQL -> L4 Local JSON
 * - Next study day calculation & HTML greeting message formatting
 */

const fs = require('fs');
const path = require('path');
const logger = require('../core/logger');
const { escapeHtml, getTashkentDate } = require('../core/utils');
const {
  UZ_MONTH_NAMES,
  UZ_DAY_NAMES,
  getBuiltInHolidaysForYear,
} = require('../data/uzbekistanHolidays');
const { evaluateAcademicDayStatus } = require('../domain/schedule/AcademicCalendar');

const REDIS_KEY_CUSTOM_HOLIDAYS = 'holidays:custom_entries';
const LOCAL_JSON_PATH = path.join(__dirname, '../../data/custom_holidays.json');
const L1_TTL_MS = 30_000;
const MAX_RANGE_DAYS = 180;

let _memoryOnlyMode = false;
let _l1Entries = [];
let _l1ExpiresAt = 0;
let _memoryNextId = 1;
let _initialized = false;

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
    const r = require('./redisService');
    if (r && !r.isDummy) return r;
  } catch {}
  return null;
}

// ── Date Helpers (Asia/Tashkent UTC+5) ───────────────────────────────────────

function isValidIsoDate(str) {
  if (!str || typeof str !== 'string') return false;
  const trimmed = str.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function toTashkentIsoDate(dateOrIso = new Date()) {
  if (typeof dateOrIso === 'string') {
    const trimmed = dateOrIso.trim();
    if (isValidIsoDate(trimmed)) return trimmed;
  }
  const tz = getTashkentDate(dateOrIso instanceof Date ? dateOrIso : new Date(dateOrIso));
  const yyyy = tz.getFullYear();
  const mm = String(tz.getMonth() + 1).padStart(2, '0');
  const dd = String(tz.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function addDaysToIso(isoDate, deltaDays) {
  if (!isValidIsoDate(isoDate)) return null;
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Number(deltaDays || 0), 12, 0, 0));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function diffDaysIso(startIso, endIso) {
  if (!isValidIsoDate(startIso) || !isValidIsoDate(endIso)) return 0;
  const [y1, m1, d1] = startIso.split('-').map(Number);
  const [y2, m2, d2] = endIso.split('-').map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1, 12, 0, 0);
  const t2 = Date.UTC(y2, m2 - 1, d2, 12, 0, 0);
  return Math.round((t2 - t1) / 86400000);
}

/**
 * Returns 0=Monday .. 5=Saturday, 6=Sunday
 */
function getIsoDayOfWeek(isoDate) {
  if (!isValidIsoDate(isoDate)) return 0;
  const [y, m, d] = isoDate.split('-').map(Number);
  const utcDay = new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay();
  return (utcDay + 6) % 7;
}

function formatUzbekDate(isoDate, includeWeekday = true) {
  if (!isValidIsoDate(isoDate)) return String(isoDate || '');
  const [y, m, d] = isoDate.split('-').map(Number);
  const monthName = UZ_MONTH_NAMES[m - 1] || '';
  if (!includeWeekday) {
    return `${d}-${monthName} ${y}-yil`;
  }
  const dayName = UZ_DAY_NAMES[getIsoDayOfWeek(isoDate)] || '';
  return `${d}-${monthName} ${y}-yil (${dayName})`;
}

function parseDateToken(token) {
  if (!token || typeof token !== 'string') return null;
  const clean = token.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    return isValidIsoDate(clean) ? clean : null;
  }
  const dotMatch = clean.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (dotMatch) {
    const dd = String(Number(dotMatch[1])).padStart(2, '0');
    const mm = String(Number(dotMatch[2])).padStart(2, '0');
    const yyyy = dotMatch[3];
    const iso = `${yyyy}-${mm}-${dd}`;
    return isValidIsoDate(iso) ? iso : null;
  }
  return null;
}

/**
 * Parses single date or range:
 * - "2026-12-28"
 * - "28.12.2026"
 * - "2026-12-28..2027-01-10"
 * - "2026-12-28 - 2027-01-10"
 * - "28.12.2026 - 10.01.2027"
 * - "28.12.2026-10.01.2027"
 */
function parseHolidayDateRange(rawStr) {
  if (!rawStr || typeof rawStr !== 'string') return null;
  const clean = rawStr.trim();

  // Check explicit range separators: "..", " - ", " — ", or "-" between dot-dates
  let startToken = null;
  let endToken = null;

  if (clean.includes('..')) {
    const parts = clean.split('..').map((s) => s.trim()).filter(Boolean);
    if (parts.length !== 2) return null;
    [startToken, endToken] = parts;
  } else if (/\s+[-–—]\s+/.test(clean)) {
    const parts = clean.split(/\s+[-–—]\s+/).map((s) => s.trim()).filter(Boolean);
    if (parts.length !== 2) return null;
    [startToken, endToken] = parts;
  } else if (/^\d{1,2}\.\d{1,2}\.\d{4}\s*[-–—]\s*\d{1,2}\.\d{1,2}\.\d{4}$/.test(clean)) {
    const parts = clean.split(/[-–—]/).map((s) => s.trim()).filter(Boolean);
    if (parts.length !== 2) return null;
    [startToken, endToken] = parts;
  } else {
    startToken = clean;
    endToken = clean;
  }

  const startDate = parseDateToken(startToken);
  const endDate = parseDateToken(endToken);
  if (!startDate || !endDate) return null;
  if (endDate < startDate) return null;
  if (diffDaysIso(startDate, endDate) > MAX_RANGE_DAYS) return null;

  return { startDate, endDate };
}

// ── Multi-Tier Persistence ───────────────────────────────────────────────────

function normalizeCustomEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const startDate = parseDateToken(String(raw.start_date || raw.startDate || ''));
  const endDate = parseDateToken(String(raw.end_date || raw.endDate || startDate || ''));
  if (!startDate || !endDate || endDate < startDate) return null;

  const allowedTypes = new Set(['admin_vacation', 'admin_holiday', 'override_workday', 'observance']);
  const type = allowedTypes.has(raw.type) ? raw.type : 'admin_vacation';
  const allowedModes = new Set(['first_day', 'every_day', 'none']);
  const greetingMode = allowedModes.has(raw.greeting_mode || raw.greetingMode)
    ? (raw.greeting_mode || raw.greetingMode)
    : (type === 'override_workday' || type === 'observance' ? 'none' : 'first_day');

  return {
    id: Number(raw.id) || 0,
    title: String(raw.title || '').trim().slice(0, 120),
    emoji: String(raw.emoji || (type === 'override_workday' ? '📚' : (type === 'admin_vacation' ? '🏖' : '🎉'))).trim().slice(0, 12),
    type,
    start_date: startDate,
    end_date: endDate,
    is_day_off: type === 'override_workday' || type === 'observance' ? false : (raw.is_day_off !== false),
    greeting_text: raw.greeting_text ? String(raw.greeting_text).trim().slice(0, 1000) : null,
    greeting_mode: greetingMode,
    legal_basis: raw.legal_basis ? String(raw.legal_basis).trim().slice(0, 200) : 'Admin tomonidan belgilangan',
    created_by: raw.created_by ? Number(raw.created_by) : null,
    is_active: raw.is_active !== false,
    created_at: raw.created_at || new Date().toISOString(),
    updated_at: raw.updated_at || new Date().toISOString(),
  };
}

function readLocalJsonEntries() {
  if (_memoryOnlyMode) return null;
  try {
    if (!fs.existsSync(LOCAL_JSON_PATH)) return [];
    const raw = fs.readFileSync(LOCAL_JSON_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizeCustomEntry).filter(Boolean);
  } catch (err) {
    logger.warn('holidayService: local JSON read error', { error: err.message });
    return [];
  }
}

function writeLocalJsonEntries(entries) {
  if (_memoryOnlyMode) return;
  try {
    const dir = path.dirname(LOCAL_JSON_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(LOCAL_JSON_PATH, JSON.stringify(entries, null, 2), 'utf8');
  } catch (err) {
    logger.warn('holidayService: local JSON write error', { error: err.message });
  }
}

async function syncEntriesToCacheTiers(entries) {
  _l1Entries = entries;
  _l1ExpiresAt = Date.now() + L1_TTL_MS;
  writeLocalJsonEntries(entries);

  const redis = getRedisClient();
  if (redis && typeof redis.set === 'function') {
    await redis.set(REDIS_KEY_CUSTOM_HOLIDAYS, JSON.stringify(entries), 'EX', 86400).catch((err) => {
      logger.debug('holidayService: Redis write error', { error: err.message });
    });
  }
}

async function loadCustomEntries(forceRefresh = false) {
  if (_memoryOnlyMode) {
    return _l1Entries;
  }

  const now = Date.now();
  if (!forceRefresh && _l1ExpiresAt > now) {
    return _l1Entries;
  }

  // 1. Try PostgreSQL
  const pg = getPg();
  if (pg && typeof pg.isPostgresAvailable === 'function' && pg.isPostgresAvailable()) {
    try {
      const res = await pg.query(`
        SELECT id, title, emoji, type, start_date, end_date, is_day_off,
               greeting_text, greeting_mode, legal_basis, created_by, is_active,
               created_at, updated_at
        FROM public.custom_holidays
        ORDER BY start_date ASC, id ASC
      `);
      const normalized = (res.rows || []).map(normalizeCustomEntry).filter(Boolean);
      await syncEntriesToCacheTiers(normalized);
      return normalized;
    } catch (pgErr) {
      logger.debug('holidayService: PG read fallback', { error: pgErr.message });
    }
  }

  // 2. Try Redis
  const redis = getRedisClient();
  if (redis && typeof redis.get === 'function') {
    try {
      const raw = await redis.get(REDIS_KEY_CUSTOM_HOLIDAYS);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const normalized = parsed.map(normalizeCustomEntry).filter(Boolean);
          _l1Entries = normalized;
          _l1ExpiresAt = now + L1_TTL_MS;
          return normalized;
        }
      }
    } catch (err) {
      logger.debug('holidayService: Redis read fallback', { error: err.message });
    }
  }

  // 3. Fallback to Local JSON
  const local = readLocalJsonEntries() || [];
  _l1Entries = local;
  _l1ExpiresAt = now + L1_TTL_MS;
  return local;
}

async function init() {
  if (_initialized) return true;
  await loadCustomEntries(true);
  _initialized = true;
  return true;
}

function setMemoryOnlyMode(enabled) {
  _memoryOnlyMode = Boolean(enabled);
}

function resetForTests() {
  _l1Entries = [];
  _l1ExpiresAt = 0;
  _memoryNextId = 1;
  _initialized = false;
}

// ── Smart Resolution Engine ──────────────────────────────────────────────────

function getBuiltInMapForYear(year) {
  const list = getBuiltInHolidaysForYear(year);
  const byDate = new Map();
  for (const item of list) {
    byDate.set(item.date, item);
  }
  return byDate;
}

/**
 * Evaluates the exact status of a given ISO date ('YYYY-MM-DD') synchronously
 * against built-in holidays and provided custom entries.
 */
function evaluateDateStatus(isoDate, customEntries = []) {
  const cleanIso = toTashkentIsoDate(isoDate);
  const year = Number(cleanIso.slice(0, 4));
  const dayOfWeek = getIsoDayOfWeek(cleanIso);
  const isSunday = dayOfWeek === 6;

  const activeCustoms = (Array.isArray(customEntries) ? customEntries : []).filter(
    (e) => e && e.is_active !== false && e.start_date <= cleanIso && e.end_date >= cleanIso
  );

  const builtIn = getBuiltInMapForYear(year).get(cleanIso) || null;

  // 1. Active override_workday
  const workdayOverride = activeCustoms.find((e) => e.type === 'override_workday');
  if (workdayOverride) {
    return {
      dateIso: cleanIso,
      dayOfWeek,
      isDayOff: false,
      isHoliday: false,
      isOverriddenWorkday: true,
      isSunday: false,
      isObservance: false,
      isAdminDefined: true,
      isVacation: false,
      isExtraDayOff: false,
      shouldSendMorningGreeting: false,
      shouldSendEveningNotice: false,
      entry: workdayOverride,
    };
  }

  // 2. Active admin_holiday
  const adminHoliday = activeCustoms.find((e) => e.type === 'admin_holiday');
  if (adminHoliday) {
    const isFirstDay = cleanIso === adminHoliday.start_date;
    const mode = adminHoliday.greeting_mode || 'first_day';
    const shouldGreet = mode !== 'none' && (mode === 'every_day' || isFirstDay);
    return {
      dateIso: cleanIso,
      dayOfWeek,
      isDayOff: true,
      isHoliday: true,
      isOverriddenWorkday: false,
      isSunday,
      isObservance: false,
      isAdminDefined: true,
      isVacation: false,
      isExtraDayOff: false,
      isFirstDayOfRange: isFirstDay,
      shouldSendMorningGreeting: shouldGreet,
      shouldSendEveningNotice: isFirstDay || mode === 'every_day',
      entry: adminHoliday,
    };
  }

  const adminVacation = activeCustoms.find((e) => e.type === 'admin_vacation');

  // 3. Built-in official_holiday (even if inside an admin_vacation!)
  if (builtIn && builtIn.type === 'official_holiday') {
    return {
      dateIso: cleanIso,
      dayOfWeek,
      isDayOff: true,
      isHoliday: true,
      isOverriddenWorkday: false,
      isSunday,
      isObservance: false,
      isAdminDefined: false,
      isVacation: Boolean(adminVacation),
      vacationEntry: adminVacation || null,
      isExtraDayOff: false,
      shouldSendMorningGreeting: Boolean(builtIn.sendMorningGreeting),
      shouldSendEveningNotice: true,
      entry: builtIn,
    };
  }

  // 4. Active admin_vacation
  if (adminVacation) {
    const isFirstDay = cleanIso === adminVacation.start_date;
    const mode = adminVacation.greeting_mode || 'first_day';
    const shouldGreet = mode === 'every_day' || (mode === 'first_day' && isFirstDay);
    return {
      dateIso: cleanIso,
      dayOfWeek,
      isDayOff: true,
      isHoliday: true,
      isOverriddenWorkday: false,
      isSunday,
      isObservance: false,
      isAdminDefined: true,
      isVacation: true,
      isExtraDayOff: false,
      isFirstDayOfRange: isFirstDay,
      shouldSendMorningGreeting: shouldGreet,
      shouldSendEveningNotice: isFirstDay,
      entry: adminVacation,
    };
  }

  // 5. Built-in extra_day_off or transferred_day_off
  if (builtIn && (builtIn.type === 'extra_day_off' || builtIn.type === 'transferred_day_off')) {
    return {
      dateIso: cleanIso,
      dayOfWeek,
      isDayOff: true,
      isHoliday: true,
      isOverriddenWorkday: false,
      isSunday,
      isObservance: false,
      isAdminDefined: false,
      isVacation: false,
      isExtraDayOff: true,
      shouldSendMorningGreeting: Boolean(builtIn.sendMorningGreeting),
      shouldSendEveningNotice: true,
      entry: builtIn,
    };
  }

  // 6. Active admin observance or built-in observance
  // SCH-008: If an observance lands on Sunday, keep it as a day off via AcademicCalendar
  const adminObservance = activeCustoms.find((e) => e.type === 'observance');
  if (adminObservance || (builtIn && builtIn.type === 'observance')) {
    const obsEntry = adminObservance || builtIn;
    const academicStatus = evaluateAcademicDayStatus(cleanIso, {
      isDayOff: false,
      isWorkdayOverride: false,
    });
    return {
      dateIso: cleanIso,
      dayOfWeek,
      isDayOff: academicStatus.isDayOff,
      isHoliday: false,
      isOverriddenWorkday: false,
      isSunday,
      isObservance: true,
      isAdminDefined: Boolean(adminObservance),
      isVacation: false,
      isExtraDayOff: false,
      shouldSendMorningGreeting: false,
      shouldSendEveningNotice: false,
      entry: obsEntry,
    };
  }

  // 7. Regular Sunday
  if (isSunday) {
    return {
      dateIso: cleanIso,
      dayOfWeek,
      isDayOff: true,
      isHoliday: false,
      isOverriddenWorkday: false,
      isSunday: true,
      isObservance: false,
      isAdminDefined: false,
      isVacation: false,
      isExtraDayOff: false,
      shouldSendMorningGreeting: false,
      shouldSendEveningNotice: false,
      entry: null,
    };
  }

  // 8. Regular study day
  return {
    dateIso: cleanIso,
    dayOfWeek,
    isDayOff: false,
    isHoliday: false,
    isOverriddenWorkday: false,
    isSunday: false,
    isObservance: false,
    isAdminDefined: false,
    isVacation: false,
    isExtraDayOff: false,
    shouldSendMorningGreeting: false,
    shouldSendEveningNotice: false,
    entry: null,
  };
}

async function getDateStatus(dateOrIso = new Date()) {
  const iso = toTashkentIsoDate(dateOrIso);
  const customEntries = await loadCustomEntries();
  return evaluateDateStatus(iso, customEntries);
}

function getDateStatusSync(dateOrIso = new Date()) {
  const iso = toTashkentIsoDate(dateOrIso);
  return evaluateDateStatus(iso, _l1Entries);
}

function getNextStudyDay(fromDateOrIso = new Date(), customEntriesOverride = null, maxLookahead = 90) {
  const startIso = toTashkentIsoDate(fromDateOrIso);
  const entries = Array.isArray(customEntriesOverride) ? customEntriesOverride : _l1Entries;

  for (let delta = 1; delta <= maxLookahead; delta++) {
    const candidateIso = addDaysToIso(startIso, delta);
    if (!candidateIso) break;
    const status = evaluateDateStatus(candidateIso, entries);
    if (!status.isDayOff) {
      return {
        dateIso: candidateIso,
        dayOfWeek: status.dayOfWeek,
        dayNameUz: UZ_DAY_NAMES[status.dayOfWeek] || '',
        formattedDate: formatUzbekDate(candidateIso),
        daysAway: delta,
      };
    }
  }
  return null;
}

// ── HTML Formatters ──────────────────────────────────────────────────────────

function formatHolidayGreetingMessage(status, options = {}) {
  if (!status || !status.entry) return '';
  const { groupName = null, nextStudyDay = null } = options;
  const entry = status.entry;
  const emoji = escapeHtml(entry.emoji || '🎉');
  const title = escapeHtml(entry.title || 'Bayram');
  const dateText = escapeHtml(formatUzbekDate(status.dateIso));
  const greeting = escapeHtml(
    entry.greetingText ||
    entry.greeting_text ||
    'Bayramingiz muborak bo‘lsin! Maroqli dam olish kunini tilaymiz!'
  );
  const legal = escapeHtml(entry.legalBasis || entry.legal_basis || '');

  const lines = [
    `${emoji} <b>${title} muborak bo‘lsin!</b>`,
    `📅 <i>${dateText}</i>`,
    '━━━━━━━━━━━━━━━━━━━━',
    '',
    greeting,
    '',
    '📭 <b>Bugun dam olish kuni — darslar bo‘lmaydi!</b>',
  ];

  const vacEntry = status.vacationEntry || (status.isVacation ? entry : null);
  if (vacEntry && vacEntry.start_date && vacEntry.end_date && vacEntry.start_date !== vacEntry.end_date) {
    lines.push(
      `🏖 <b>Ta’til davri:</b> <code>${escapeHtml(formatUzbekDate(vacEntry.start_date, false))}</code> — <code>${escapeHtml(formatUzbekDate(vacEntry.end_date, false))}</code>`
    );
  }

  const resolvedNext = nextStudyDay || getNextStudyDay(status.dateIso);
  if (resolvedNext) {
    lines.push(`📚 <b>Keyingi o‘qish kuni:</b> ${escapeHtml(resolvedNext.formattedDate)}`);
  }

  if (groupName) {
    lines.push(`🎓 <b>Guruh:</b> ${escapeHtml(groupName)}`);
  }

  if (legal) {
    lines.push('', `⚖️ <i>${legal}</i>`);
  }

  return lines.join('\n');
}

function formatEveningHolidayNotice(tomorrowStatus, options = {}) {
  if (!tomorrowStatus || !tomorrowStatus.entry) return '';
  const { groupName = null, nextStudyDay = null } = options;
  const entry = tomorrowStatus.entry;
  const emoji = escapeHtml(entry.emoji || '🎉');
  const title = escapeHtml(entry.title || 'Dam olish kuni');
  const dateText = escapeHtml(formatUzbekDate(tomorrowStatus.dateIso));

  const lines = [
    `${emoji} <b>Ertaga — ${title}!</b>`,
    `📅 <i>${dateText}</i>`,
    '',
    '📭 <b>Ertaga dam olish kuni — darslar bo‘lmaydi.</b>',
  ];

  const resolvedNext = nextStudyDay || getNextStudyDay(tomorrowStatus.dateIso);
  if (resolvedNext) {
    lines.push(`📚 <b>Keyingi o‘qish kuni:</b> ${escapeHtml(resolvedNext.formattedDate)}`);
  }

  if (groupName) {
    lines.push(`🎓 <b>Guruh:</b> ${escapeHtml(groupName)}`);
  }

  const legal = escapeHtml(entry.legalBasis || entry.legal_basis || '');
  if (legal) {
    lines.push(`⚖️ <i>${legal}</i>`);
  }

  return lines.join('\n');
}

function formatObservanceBanner(status) {
  if (!status || !status.entry) return '';
  const emoji = escapeHtml(status.entry.emoji || '🎉');
  const title = escapeHtml(status.entry.title || '');
  const greeting = escapeHtml(status.entry.greetingText || status.entry.greeting_text || '');
  return `${emoji} <b>Bugun — ${title}!</b>${greeting ? `\n<i>${greeting}</i>` : ''}`;
}

// ── Admin CRUD & Calendar Listing ────────────────────────────────────────────

async function listCustomHolidays({ includeInactive = false } = {}) {
  const entries = await loadCustomEntries();
  if (includeInactive) return [...entries];
  return entries.filter((e) => e.is_active !== false);
}

async function addCustomHoliday(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error("Noto'g'ri ma'lumot yuborildi.");
  }
  const normalized = normalizeCustomEntry({
    ...payload,
    id: payload.id || 0,
    is_active: true,
  });
  if (!normalized || !normalized.title) {
    throw new Error("Sana oralig'i yoki bayram nomi noto'g'ri formatda.");
  }

  if (_memoryOnlyMode) {
    normalized.id = _memoryNextId++;
    _l1Entries = [..._l1Entries, normalized];
    _l1ExpiresAt = Date.now() + L1_TTL_MS;
    return normalized;
  }

  const pg = getPg();
  let saved = null;
  if (pg && typeof pg.isPostgresAvailable === 'function' && pg.isPostgresAvailable()) {
    try {
      const res = await pg.query(
        `
        INSERT INTO public.custom_holidays (
          title, emoji, type, start_date, end_date, is_day_off,
          greeting_text, greeting_mode, legal_basis, created_by, is_active
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        RETURNING *
        `,
        [
          normalized.title,
          normalized.emoji,
          normalized.type,
          normalized.start_date,
          normalized.end_date,
          normalized.is_day_off,
          normalized.greeting_text,
          normalized.greeting_mode,
          normalized.legal_basis,
          normalized.created_by,
          normalized.is_active,
        ]
      );
      if (res.rows && res.rows[0]) {
        saved = normalizeCustomEntry(res.rows[0]);
      }
    } catch (pgErr) {
      logger.warn('holidayService.addCustomHoliday PG fallback', { error: pgErr.message });
    }
  }

  const current = await loadCustomEntries();
  if (!saved) {
    const maxId = current.reduce((acc, item) => Math.max(acc, Number(item.id) || 0), 0);
    saved = { ...normalized, id: maxId + 1 };
  }
  const updated = [...current.filter((e) => e.id !== saved.id), saved].sort((a, b) =>
    a.start_date.localeCompare(b.start_date) || a.id - b.id
  );
  await syncEntriesToCacheTiers(updated);
  return saved;
}

async function deleteCustomHoliday(id) {
  const numId = Number(id);
  if (!numId) return false;

  if (_memoryOnlyMode) {
    const before = _l1Entries.length;
    _l1Entries = _l1Entries.filter((e) => e.id !== numId);
    return _l1Entries.length < before;
  }

  const pg = getPg();
  if (pg && typeof pg.isPostgresAvailable === 'function' && pg.isPostgresAvailable()) {
    try {
      await pg.query('DELETE FROM public.custom_holidays WHERE id = $1', [numId]);
    } catch (pgErr) {
      logger.warn('holidayService.deleteCustomHoliday PG fallback', { error: pgErr.message });
    }
  }

  const current = await loadCustomEntries();
  const next = current.filter((e) => e.id !== numId);
  if (next.length === current.length) return false;
  await syncEntriesToCacheTiers(next);
  return true;
}

async function toggleCustomHoliday(id) {
  const numId = Number(id);
  if (!numId) return null;

  const current = _memoryOnlyMode ? _l1Entries : await loadCustomEntries();
  const target = current.find((e) => e.id === numId);
  if (!target) return null;

  const nextActive = !target.is_active;
  const updatedItem = { ...target, is_active: nextActive, updated_at: new Date().toISOString() };

  if (_memoryOnlyMode) {
    _l1Entries = current.map((e) => (e.id === numId ? updatedItem : e));
    return updatedItem;
  }

  const pg = getPg();
  if (pg && typeof pg.isPostgresAvailable === 'function' && pg.isPostgresAvailable()) {
    try {
      await pg.query('UPDATE public.custom_holidays SET is_active = $1, updated_at = NOW() WHERE id = $2', [
        nextActive,
        numId,
      ]);
    } catch (pgErr) {
      logger.warn('holidayService.toggleCustomHoliday PG fallback', { error: pgErr.message });
    }
  }

  const next = current.map((e) => (e.id === numId ? updatedItem : e));
  await syncEntriesToCacheTiers(next);
  return updatedItem;
}

async function getYearHolidays(year) {
  const numYear = Number(year);
  const builtIn = getBuiltInHolidaysForYear(numYear);
  const custom = (await listCustomHolidays()).filter((e) => {
    const startY = Number(e.start_date.slice(0, 4));
    const endY = Number(e.end_date.slice(0, 4));
    return startY <= numYear && endY >= numYear;
  });
  return {
    year: numYear,
    daysOff: builtIn.filter((h) => h.isDayOff),
    observances: builtIn.filter((h) => !h.isDayOff),
    custom,
  };
}

async function getUpcomingHolidays(fromDateOrIso = new Date(), limit = 5) {
  const startIso = toTashkentIsoDate(fromDateOrIso);
  const customEntries = await loadCustomEntries();
  const results = [];
  for (let delta = 0; delta <= 120 && results.length < limit; delta++) {
    const iso = addDaysToIso(startIso, delta);
    if (!iso) break;
    const status = evaluateDateStatus(iso, customEntries);
    if (status.isDayOff && !status.isSunday && status.entry) {
      results.push({
        dateIso: iso,
        daysAway: delta,
        status,
      });
    }
  }
  return results;
}

module.exports = {
  init,
  setMemoryOnlyMode,
  resetForTests,
  // Date helpers
  isValidIsoDate,
  toTashkentIsoDate,
  addDaysToIso,
  diffDaysIso,
  getIsoDayOfWeek,
  formatUzbekDate,
  parseDateToken,
  parseHolidayDateRange,
  // Evaluation & next study day
  evaluateDateStatus,
  getDateStatus,
  getDateStatusSync,
  getNextStudyDay,
  // Formatters
  formatHolidayGreetingMessage,
  formatEveningHolidayNotice,
  formatObservanceBanner,
  // CRUD & queries
  listCustomHolidays,
  addCustomHoliday,
  deleteCustomHoliday,
  toggleCustomHoliday,
  getYearHolidays,
  getUpcomingHolidays,
};
