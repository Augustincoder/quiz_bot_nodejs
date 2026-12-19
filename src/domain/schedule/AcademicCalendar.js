'use strict';

/**
 * AcademicCalendar (SCH-002, SCH-007, SCH-008)
 *
 * Centralizes academic week parity (toq/juft), parity lesson filtering,
 * and consistent Sunday workday override / holiday observance semantics.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function parseIsoDateNoonUtc(isoOrDate) {
  if (isoOrDate instanceof Date && !Number.isNaN(isoOrDate.getTime())) {
    return Date.UTC(isoOrDate.getUTCFullYear(), isoOrDate.getUTCMonth(), isoOrDate.getUTCDate(), 12, 0, 0);
  }
  const str = String(isoOrDate || '').trim();
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
}

/**
 * Computes academic week parity ('toq' | 'juft') relative to semester start date.
 * Week 1 = 'toq' (odd), Week 2 = 'juft' (even).
 */
function getAcademicWeekParity(dateOrIso, semesterStartIso = null) {
  const startRaw = semesterStartIso || process.env.ACADEMIC_SEMESTER_START || '2026-09-01';
  const targetMs = parseIsoDateNoonUtc(dateOrIso);
  const startMs = parseIsoDateNoonUtc(startRaw);
  if (targetMs === null || startMs === null) return 'toq';

  // Align both to Monday of their respective weeks
  const targetDow = (new Date(targetMs).getUTCDay() + 6) % 7;
  const startDow = (new Date(startMs).getUTCDay() + 6) % 7;
  const targetMonday = targetMs - targetDow * DAY_MS;
  const startMonday = startMs - startDow * DAY_MS;
  const diffWeeks = Math.floor((targetMonday - startMonday) / (7 * DAY_MS));
  const weekNumber = diffWeeks + 1;
  return Math.abs(weekNumber) % 2 === 1 ? 'toq' : 'juft';
}

/**
 * Filters lessons according to target week parity ('toq' | 'juft').
 * Lessons with missing, empty, or 'all' parity always remain included.
 */
function filterLessonsByWeekParity(lessons, parity) {
  if (!Array.isArray(lessons)) return [];
  if (parity !== 'toq' && parity !== 'juft') return lessons;
  return lessons.filter((lesson) => {
    if (!lesson || typeof lesson !== 'object') return false;
    const raw = String(lesson.weekParity || lesson.week_parity || 'all').trim().toLowerCase();
    if (!raw || raw === 'all') return true;
    return raw === parity;
  });
}

/**
 * Evaluates academic day status consistently for Sunday overrides and observance-on-Sunday (SCH-007, SCH-008).
 */
function evaluateAcademicDayStatus(isoDate, holidayStatus = null) {
  const ms = parseIsoDateNoonUtc(isoDate);
  const isSunday = ms !== null ? new Date(ms).getUTCDay() === 0 : false;

  if (holidayStatus && holidayStatus.isWorkdayOverride === true) {
    return {
      isStudyDay: true,
      isDayOff: false,
      isSunday,
      isWorkdayOverride: true,
      reason: 'workday_override',
    };
  }

  if (holidayStatus && holidayStatus.isDayOff === true) {
    return {
      isStudyDay: false,
      isDayOff: true,
      isSunday,
      isWorkdayOverride: false,
      reason: holidayStatus.reason || (isSunday ? 'sunday_and_holiday' : 'holiday'),
    };
  }

  if (isSunday) {
    return {
      isStudyDay: false,
      isDayOff: true,
      isSunday: true,
      isWorkdayOverride: false,
      reason: 'sunday',
    };
  }

  return {
    isStudyDay: true,
    isDayOff: false,
    isSunday: false,
    isWorkdayOverride: false,
    reason: 'regular_study_day',
  };
}

module.exports = {
  getAcademicWeekParity,
  filterLessonsByWeekParity,
  evaluateAcademicDayStatus,
};
