'use strict';

/**
 * BullMQ Job Freshness Evaluator & Stale Job Scrubber Policy
 *
 * Prevents months-old or expired queued jobs (schedules, weather alerts,
 * pre-end bells, holiday greetings, change alerts) from being delivered
 * after outages, queue pauses, or rolling restarts.
 */

const TASHKENT_OFFSET_MS = 5 * 60 * 60 * 1000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const DEFAULT_JOB_MAX_AGE_MS = 4 * 60 * 60 * 1000; // 4 hours

const JOB_MAX_AGE_MS = Object.freeze({
  'pre-end-bell': 5 * 60 * 1000,          // 5 minutes (QUE-03: bell expires by class end)
  'weather-alert': 2 * 60 * 60 * 1000,    // 2 hours
  'smart-briefing': 4 * 60 * 60 * 1000,   // 4 hours
  'send-schedule': 4 * 60 * 60 * 1000,    // 4 hours
  'holiday-greeting': 4 * 60 * 60 * 1000, // 4 hours
  'note-reminder': 4 * 60 * 60 * 1000,    // 4 hours
  'schedule-change-alert': 6 * 60 * 60 * 1000, // 6 hours
  'send-broadcast-item': 24 * 60 * 60 * 1000,  // 24 hours
  'batch-broadcast': 24 * 60 * 60 * 1000,      // 24 hours
});

function getTashkentIsoDate(nowMs = Date.now()) {
  const shifted = new Date(Number(nowMs) + TASHKENT_OFFSET_MS);
  const yyyy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function getTashkentDayOfWeekAt(nowMs = Date.now()) {
  const shifted = new Date(Number(nowMs) + TASHKENT_OFFSET_MS);
  // 0=Mon .. 5=Sat, 6=Sun
  return (shifted.getUTCDay() + 6) % 7;
}

function extractTargetDateIso(job) {
  const d = job?.data;
  if (!d || typeof d !== 'object') return null;
  const candidate = d.targetDateIso || d.dateIso || d.note?.target_date || null;
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim().slice(0, 10);
  return ISO_DATE_RE.test(trimmed) ? trimmed : null;
}

function isTargetDateExpired(targetDateIso, todayIso) {
  if (!targetDateIso || !todayIso) return false;
  if (!ISO_DATE_RE.test(targetDateIso) || !ISO_DATE_RE.test(todayIso)) return false;
  return targetDateIso < todayIso;
}

function getMaxAgeForJob(job) {
  const name = job?.name;
  if (name && Object.prototype.hasOwnProperty.call(JOB_MAX_AGE_MS, name)) {
    return JOB_MAX_AGE_MS[name];
  }
  return DEFAULT_JOB_MAX_AGE_MS;
}

/**
 * Evaluates whether a BullMQ job is stale and should be dropped before delivery.
 *
 * @param {object} job
 * @param {number} [now=Date.now()]
 * @param {number|null} [explicitMaxAgeMs=null]
 * @returns {{ stale: boolean, reason: string, ageSec: number|null, maxAgeMs: number, targetDateIso: string|null }}
 */
function evaluateJobFreshness(job, now = Date.now(), explicitMaxAgeMs = null) {
  const maxAgeMs =
    Number.isFinite(explicitMaxAgeMs) && explicitMaxAgeMs > 0
      ? explicitMaxAgeMs
      : getMaxAgeForJob(job);

  const rawTs = Number.isFinite(job?.timestamp)
    ? job.timestamp
    : (Number.isFinite(job?.data?.enqueuedAt) ? job.data.enqueuedAt : null);

  const ageSec = rawTs !== null ? Math.round((now - rawTs) / 1000) : null;
  const targetDateIso = extractTargetDateIso(job);

  // QUE-03: Explicit business deadline check takes priority
  if (Number.isFinite(job?.data?.expiresAt) && now > job.data.expiresAt) {
    return {
      stale: true,
      reason: 'business_deadline_expired',
      ageSec,
      maxAgeMs,
      targetDateIso,
    };
  }

  if (rawTs !== null && maxAgeMs > 0 && (now - rawTs) > maxAgeMs) {
    return {
      stale: true,
      reason: 'age_expired',
      ageSec,
      maxAgeMs,
      targetDateIso,
    };
  }

  const todayIso = getTashkentIsoDate(now);
  if (targetDateIso && isTargetDateExpired(targetDateIso, todayIso)) {
    return {
      stale: true,
      reason: 'target_date_expired',
      ageSec,
      maxAgeMs,
      targetDateIso,
    };
  }

  const isScheduleJob =
    job?.name === 'send-schedule' ||
    job?.name === 'smart-briefing' ||
    (!job?.name && Boolean(job?.data?.className));

  if (rawTs === null && !targetDateIso && isScheduleJob && Number.isInteger(job?.data?.dayOfWeek)) {
    const todayDow = getTashkentDayOfWeekAt(now);
    const expectedDow = job.data.isTomorrow ? (todayDow + 1) % 7 : todayDow;
    if (job.data.dayOfWeek !== expectedDow) {
      return {
        stale: true,
        reason: 'day_mismatch',
        ageSec,
        maxAgeMs,
        targetDateIso,
      };
    }
  }

  return {
    stale: false,
    reason: 'fresh',
    ageSec,
    maxAgeMs,
    targetDateIso,
  };
}

/**
 * Backward-compatible helper matching `isJobStale(job, maxAgeMs, now)`.
 */
function isJobStale(job, maxAgeMs = null, now = Date.now()) {
  return evaluateJobFreshness(job, now, maxAgeMs).stale;
}

module.exports = {
  JOB_MAX_AGE_MS,
  DEFAULT_JOB_MAX_AGE_MS,
  getTashkentIsoDate,
  getTashkentDayOfWeekAt,
  extractTargetDateIso,
  isTargetDateExpired,
  getMaxAgeForJob,
  evaluateJobFreshness,
  isJobStale,
};
