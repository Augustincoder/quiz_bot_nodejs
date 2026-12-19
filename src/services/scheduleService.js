'use strict';

const {
  getFormattedSchedule,
  getRawSchedule,
  getEmptyRoomsText,
  warmUpCache,
  normalizeGroupName,
  getCanonicalGroupName,
  getGroupBuildings,
} = require('./edupageService');
const { generateScheduleImage } = require('./imageService');
const { TTLMap, getTashkentDayOfWeek, getTashkentDate, timeToMinutes } = require('../core/utils');
const { PERIOD_INTERVALS } = require('../config/constants');
const { getAcademicWeekParity, filterLessonsByWeekParity } = require('../domain/schedule/AcademicCalendar');
const logger = require('../core/logger');

/**
 * Compares two times safely using minutes from midnight (resolves ASCII '09:10' vs '8:30' bug).
 * Returns: <0 if t1 < t2, 0 if equal, >0 if t1 > t2
 */
function compareTimes(t1, t2) {
  const m1 = typeof t1 === 'number' ? t1 : timeToMinutes(t1);
  const m2 = typeof t2 === 'number' ? t2 : timeToMinutes(t2);
  return m1 - m2;
}

/**
 * Checks if target time falls within [startTime, endTime] using minute arithmetic.
 */
function isTimeBetween(targetTime, startTime, endTime) {
  const target = typeof targetTime === 'number' ? targetTime : timeToMinutes(targetTime);
  const start = typeof startTime === 'number' ? startTime : timeToMinutes(startTime);
  const end = typeof endTime === 'number' ? endTime : timeToMinutes(endTime);
  if (target === -1 || start === -1 || end === -1) return false;
  return target >= start && target <= end;
}

// RAM-002: Byte-bounded L1 in-memory cache for rendered weekly PNG images
const { ByteBoundedCache } = require('../infrastructure/resource-budget/ByteBoundedCache');
const imageMemoryCache = new ByteBoundedCache({
  name: 'scheduleImageMemoryCache',
  maxEntries: 30,
  maxSizeBytes: 15 * 1024 * 1024,
  maxEntryBytes: 3 * 1024 * 1024,
  ttlMs: 3 * 60 * 1000,
});

// Singleflight promise map to coalesce concurrent image generations per group & theme
const imageGenerationInflight = new Map();

const REDIS_IMAGE_TTL_SEC = 12 * 60 * 60; // 12 hours

function getRedisClient() {
  if (!process.env.REDIS_URL) return null;
  try {
    return require('./redisService');
  } catch {
    return null;
  }
}

/**
 * Fetches today's (or a specific day's) schedule formatted in HTML
 * @param {string} className Group name (e.g. "MO-900/26")
 * @param {number|null} specificDayIdx 0=Monday .. 5=Saturday
 */
async function fetchTodaySchedule(className, specificDayIdx = null) {
  if (!className) return '⚠️ Guruh tanlanmagan.';
  const canonical = getCanonicalGroupName(className) || className;

  let dayOfWeek;
  if (specificDayIdx !== null && specificDayIdx !== undefined) {
    dayOfWeek = Number(specificDayIdx);
  } else {
    dayOfWeek = getTashkentDayOfWeek();
  }


  // Sunday (6) is a day off
  if (dayOfWeek === 6) {
    return "📅 <b>Yakshanba — dam olish kuni!</b>\n\n📭 Ushbu kunda darslar bo'lmaydi.";
  }

  return getFormattedSchedule(canonical, dayOfWeek);
}

/**
 * High-performance weekly schedule image generator with multi-tier caching
 * (L1 Memory -> Singleflight Coalescence -> L2 Redis -> Sharp generation)
 * @param {string} className Group name (e.g. "MO-900/26")
 * @param {string} theme Theme name: 'dark' | 'light' | 'vibrant' (defaults to 'dark')
 * @returns {Promise<Buffer|null>} PNG image Buffer
 */
function fetchWeeklyScheduleImage(className, theme = 'dark') {
  if (!className) return Promise.resolve(null);
  const canonical = getCanonicalGroupName(className) || className;
  const normalized = normalizeGroupName(canonical);
  if (!normalized) return Promise.resolve(null);

  const validTheme = ['dark', 'light', 'vibrant'].includes(theme) ? theme : 'dark';
  const memKey = `${normalized}:${validTheme}`;

  // 1. L1 In-Memory Cache Hit (Instant sync return)
  if (imageMemoryCache.has(memKey)) {
    return Promise.resolve(imageMemoryCache.get(memKey));
  }

  // 2. Singleflight: if a fetch/generation is already in-flight for this key, join it!
  if (imageGenerationInflight.has(memKey)) {
    return imageGenerationInflight.get(memKey);
  }

  const generationPromise = (async () => {
    try {
      // Check L2 Redis cache inside singleflight (prevents stampeding Redis)
      const redis = getRedisClient();
      const redisKey = `cache:schedule:img:${normalized}:${validTheme}`;
      if (redis) {
        try {
          const cachedBuf = await redis.getBuffer(redisKey);
          if (cachedBuf && cachedBuf.length > 0) {
            imageMemoryCache.set(memKey, cachedBuf);
            return cachedBuf;
          }
        } catch (redisErr) {
          logger.warn('Redis image cache read failed', { error: redisErr.message, group: normalized, theme: validTheme });
        }
      }

      const schedule = await getRawSchedule(canonical);
      if (!schedule || Object.keys(schedule).length === 0) return null;

      const imageBuffer = await generateScheduleImage(canonical, schedule, validTheme);
      if (!imageBuffer) return null;

      // Save to L1 Memory
      imageMemoryCache.set(memKey, imageBuffer);

      // Async save to L2 Redis
      if (redis) {
        redis.set(redisKey, imageBuffer, 'EX', REDIS_IMAGE_TTL_SEC).catch(err => {
          logger.warn('Redis image cache write failed', { error: err.message, group: normalized, theme: validTheme });
        });
      }

      return imageBuffer;
    } finally {
      imageGenerationInflight.delete(memKey);
    }
  })();

  imageGenerationInflight.set(memKey, generationPromise);
  return generationPromise;
}

/**
 * High-performance weekly schedule photo resolver with Telegram Channel CDN & PostgreSQL cache
 * @param {string} className Group name
 * @param {string} theme 'dark' | 'light' | 'vibrant'
 * @param {object} telegram Telegraf telegram client instance
 * @returns {Promise<{ fileId?: string, buffer?: Buffer, isHit?: boolean } | null>}
 */
async function fetchWeeklySchedulePhoto(className, theme = 'dark', telegram = null) {
  if (!className) return null;
  const canonical = getCanonicalGroupName(className) || className.trim();
  const normalized = normalizeGroupName(canonical);
  if (!normalized) return null;

  const validTheme = ['dark', 'light', 'vibrant'].includes(theme) ? theme : 'dark';

  try {
    const timetableCdnService = require('./timetableCdnService');
    const res = await timetableCdnService.getOrGenerateTimetablePhoto(telegram, canonical, validTheme);
    if (res) return res;
  } catch (err) {
    logger.warn('timetableCdnService lookup failed, falling back to local generator', { error: err.message });
  }

  // Fallback to local image generator
  const buffer = await fetchWeeklyScheduleImage(canonical, validTheme);
  return buffer ? { buffer, isHit: false } : null;
}

/**
 * Fetches paginated empty rooms text
 */
async function fetchEmptyRooms(className, dayIdx, periodNum, offsetDays = 0, binoFilter = null, timeMode = null) {
  const canonical = className ? (getCanonicalGroupName(className) || className) : null;
  return getEmptyRoomsText(canonical, dayIdx, periodNum, offsetDays, binoFilter, timeMode);
}

/**
 * Invalidates cached weekly schedule image for a group (all themes)
 */
async function invalidateImageCache(className) {
  if (!className) return;
  const canonical = getCanonicalGroupName(className) || className;
  const normalized = normalizeGroupName(canonical);
  ['dark', 'light', 'vibrant'].forEach(t => imageMemoryCache.delete(`${normalized}:${t}`));
  const redis = getRedisClient();
  if (redis) {
    ['dark', 'light', 'vibrant'].forEach(t => {
      redis.del(`cache:schedule:img:${normalized}:${t}`).catch(() => {});
    });
  }
  try {
    const timetableCdnService = require('./timetableCdnService');
    await timetableCdnService.invalidateTimetable(canonical);
  } catch (e) {
    logger.debug('Timetable CDN cache invalidation error', { error: e.message });
  }
}

function clearImageMemoryCache() {
  imageMemoryCache.clear();
}

/**
 * Returns raw lesson list for a specific group and day index (0=Mon .. 5=Sat)
 * @param {string} className
 * @param {number} dayIdx
 * @param {Date|null} targetDate
 */
function getGroupScheduleForDay(className, dayIdx, targetDate = null) {
  if (!className || dayIdx === null || dayIdx === undefined) return [];
  const numDay = Number(dayIdx);
  if (numDay < 0 || numDay >= 6) return []; // Sunday is a day off

  const canonical = getCanonicalGroupName(className) || className;
  try {
    const { getCachedIndexedDatabaseSync, findClassId, PERIOD_TIMINGS } = require('./edupageService');
    const db = getCachedIndexedDatabaseSync();
    if (!db) return [];
    const classId = findClassId(db, canonical);
    if (!classId) return [];
    const schedule = db.schedulesByClassId.get(classId);
    if (!schedule || !schedule[numDay]) return [];

    const daySchedule = schedule[numDay];
    const lessons = [];
    const pKeys = Object.keys(daySchedule).map(Number).sort((a, b) => a - b);
    for (const p of pKeys) {
      const items = Array.isArray(daySchedule[p]) ? daySchedule[p] : [daySchedule[p]];
      for (const item of items) {
        if (!item) continue;
        const pTiming = PERIOD_TIMINGS[p] || { start: '08:00', end: '09:20' };
        lessons.push({
          period: p,
          startTime: item.startTime || pTiming.start,
          endTime: item.endTime || pTiming.end,
          subject: item.subject || '',
          room: item.room || item.classroom || '',
          teacher: item.teacher || '',
          subgroups: item.subgroups || [],
          subgroup: item.subgroup || '',
          jointGroups: item.jointGroups || [],
          lessonType: item.lessonType || '',
          weekParity: item.weekParity || 'all',
          isContinuation: Boolean(item.isContinuation),
        });
      }
    }
    if (targetDate) {
      const parity = getAcademicWeekParity(targetDate);
      return filterLessonsByWeekParity(lessons, parity);
    }
    return lessons;
  } catch (err) {
    logger.warn('getGroupScheduleForDay error:', { className, dayIdx, error: err.message });
    return [];
  }
}

/**
 * Returns raw lesson list for today according to Asia/Tashkent time
 * @param {string} className
 * @param {Date|null} nowTashkent
 */
function getGroupScheduleToday(className, nowTashkent = null) {
  const { getTashkentNow } = require('./edupageService');
  const now = getTashkentNow(nowTashkent);
  const dayOfWeek = (now.getDay() + 6) % 7;
  return getGroupScheduleForDay(className, dayOfWeek, now);
}

/**
 * Returns active lesson context or recent finished lesson
 * @param {string} className
 * @param {Date|null} nowTashkent
 */
function getActiveOrRecentLessonContext(className, nowTashkent = null) {
  const { getTashkentNow, detectCurrentActiveLesson } = require('./edupageService');
  const now = getTashkentNow(nowTashkent);
  const todayLessons = getGroupScheduleToday(className, now);
  if (!todayLessons || todayLessons.length === 0) return null;

  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  return detectCurrentActiveLesson(todayLessons, currentMinutes);
}

/**
 * Searches upcoming occurrences of a course for a group
 * @param {string} className
 * @param {string} baseSubjectName
 * @param {number} maxResults
 * @param {Date|null} nowTashkent
 * @param {string} targetLessonType
 */
function getUpcomingSubjectOccurrences(className, baseSubjectName, maxResults = 5, nowTashkent = null, targetLessonType = 'any') {
  const canonical = getCanonicalGroupName(className) || className;
  try {
    const { getCachedIndexedDatabaseSync, findClassId, findUpcomingCourseOccurrences } = require('./edupageService');
    const db = getCachedIndexedDatabaseSync();
    if (!db) return [];
    const classId = findClassId(db, canonical);
    if (!classId) return [];
    const schedule = db.schedulesByClassId.get(classId);
    if (!schedule) return [];

    return findUpcomingCourseOccurrences(schedule, baseSubjectName, targetLessonType, nowTashkent, maxResults);
  } catch (err) {
    logger.warn('getUpcomingSubjectOccurrences error:', { className, baseSubjectName, error: err.message });
    return [];
  }
}

/**
 * Returns sorted unique subjects of a group, prioritizing today's subjects
 * @param {string} className
 * @param {Date|null} nowTashkent
 */
function getGroupUniqueSubjectsSorted(className, nowTashkent = null) {
  const { getTashkentNow, normalizeSubjectKey } = require('./edupageService');
  const now = getTashkentNow(nowTashkent);
  const todayIdx = (now.getDay() + 6) % 7;

  const todaySubjects = new Set();
  if (todayIdx < 6) {
    const todayLessons = getGroupScheduleForDay(className, todayIdx, now) || [];
    for (const l of todayLessons) {
      if (l.subject) {
        const norm = normalizeSubjectKey(l.subject);
        if (norm) todaySubjects.add(norm);
      }
    }
  }

  const allSubjects = new Set([...todaySubjects]);
  for (let d = 0; d < 6; d++) {
    const lessons = getGroupScheduleForDay(className, d, now) || [];
    for (const l of lessons) {
      if (l.subject) {
        const norm = normalizeSubjectKey(l.subject);
        if (norm) allSubjects.add(norm);
      }
    }
  }

  return Array.from(allSubjects).map(subj => ({
    name: subj,
    isToday: todaySubjects.has(subj),
  }));
}

/**
 * Searches upcoming lessons for a group across the entire timetable
 * (Starts from now, scans today's remaining lessons then future days Mon-Sat)
 * @param {string} className
 * @param {Date|null} nowTashkent
 * @param {number} maxLessons
 */
function getAllUpcomingLessonsForGroup(className, nowTashkent = null, maxLessons = 5) {
  const canonical = getCanonicalGroupName(className) || className;
  try {
    const { getTashkentNow, normalizeSubjectKey, normalizeLessonType } = require('./edupageService');
    const now = getTashkentNow(nowTashkent);
    const nowMins = now.getHours() * 60 + now.getMinutes();
    const DAY_LABELS = ['Dush', 'Sesh', 'Chor', 'Pay', 'Juma', 'Shan'];
    const results = [];

    for (let offset = 0; offset <= 14; offset++) {
      const checkDate = new Date(now.getTime() + offset * 86400000);
      const dayOfWeek = (checkDate.getDay() + 6) % 7; // 0=Mon .. 5=Sat, 6=Sun
      if (dayOfWeek === 6) continue; // Sunday off

      const dayLessons = getGroupScheduleForDay(canonical, dayOfWeek, checkDate);
      if (!dayLessons || dayLessons.length === 0) continue;

      const yyyy = checkDate.getFullYear();
      const mm = String(checkDate.getMonth() + 1).padStart(2, '0');
      const dd = String(checkDate.getDate()).padStart(2, '0');
      const dateIso = `${yyyy}-${mm}-${dd}`;
      const dateDisplay = `${dd}.${mm}`;

      const sortedLessons = [...dayLessons].sort((a, b) => a.period - b.period);
      for (const lesson of sortedLessons) {
        if (!lesson || !lesson.subject) continue;
        if (lesson.isContinuation) continue;

        // If today (offset === 0), skip lessons that have already ended
        if (offset === 0) {
          const [eh, em] = (lesson.endTime || '09:20').split(':').map(Number);
          const endMin = (eh || 0) * 60 + (em || 0);
          if (endMin <= nowMins) {
            continue;
          }
        }

        const baseSubject = normalizeSubjectKey(lesson.subject);
        const lessonType = normalizeLessonType(lesson);

        results.push({
          dateIso,
          dateDisplay,
          dayLabel: DAY_LABELS[dayOfWeek],
          offsetDays: offset,
          period: lesson.period,
          startTime: lesson.startTime,
          endTime: lesson.endTime,
          subject: lesson.subject,
          baseSubject,
          lessonType,
          room: lesson.room || '',
          teacher: lesson.teacher || '',
          isToday: offset === 0,
          isTomorrow: offset === 1,
        });

        if (results.length >= maxLessons) break;
      }

      if (results.length >= maxLessons) break;
    }

    return results;
  } catch (err) {
    logger.warn('getAllUpcomingLessonsForGroup error:', { className, error: err.message });
    return [];
  }
}

/**
 * Returns the single next upcoming lesson for a group
 * @param {string} className
 * @param {Date|null} nowTashkent
 */
function getNextUpcomingLessonForGroup(className, nowTashkent = null) {
  const upcoming = getAllUpcomingLessonsForGroup(className, nowTashkent, 1);
  return upcoming.length > 0 ? upcoming[0] : null;
}

module.exports = {
  fetchTodaySchedule,
  fetchWeeklyScheduleImage,
  fetchWeeklySchedulePhoto,
  fetchEmptyRooms,
  getGroupBuildings,
  invalidateImageCache,
  warmUpCache,
  clearImageMemoryCache,
  compareTimes,
  isTimeBetween,
  PERIOD_INTERVALS,
  // Phase 2 Context-Aware Timetable Exports:
  getGroupScheduleForDay,
  getGroupScheduleToday,
  getActiveOrRecentLessonContext,
  getUpcomingSubjectOccurrences,
  getGroupUniqueSubjectsSorted,
  getAllUpcomingLessonsForGroup,
  getNextUpcomingLessonForGroup,
  isGroupRemoteOnly: require('./edupageService').isGroupRemoteOnly,
  isDayRemoteOnly: require('./edupageService').isDayRemoteOnly,
  isLessonRemote: require('./edupageService').isLessonRemote,
  getPhysicalLessonsOfDay: require('./edupageService').getPhysicalLessonsOfDay,
};