'use strict';

const crypto = require('crypto');
const logger = require('../core/logger');
const edupageService = require('./edupageService');
const scheduleService = require('./scheduleService');
const { normalizeGroupName } = require('./edupageService');
const { escapeHtml, truncateText, TTLMap } = require('../core/utils');
const { DAY_NAMES, PERIOD_TIMES } = require('../config/constants');
const rustBridge = require('./rustBridge');
const { acquireDistributedLock, releaseDistributedLock } = require('../core/mutex');

const recentAlertsSent = new TTLMap(2 * 60 * 60 * 1000, 2000); // 2-hour deduplication cache for all 1335+ groups

let _dbService = null;
function getDbService() {
  if (!_dbService) {
    try {
      _dbService = require('./dbService');
    } catch (e) {
      logger.warn('dbService unavailable in scheduleDiffService', { error: e.message });
      _dbService = { getAllUsers: async () => [] };
    }
  }
  return _dbService;
}

function getBroadcastQueue() {
  if (!process.env.REDIS_URL) return null;
  try {
    const { broadcastQueue } = require('../jobs/queues');
    return broadcastQueue;
  } catch {
    return null;
  }
}

function getRedisClient() {
  if (!process.env.REDIS_URL) return null;
  try {
    return require('./redisService');
  } catch {
    return null;
  }
}

function deduplicateUsers(users) {
  const obj = {};
  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    if (u && u.telegram_id != null) {
      obj[String(u.telegram_id)] = u;
    }
  }
  return Object.values(obj);
}

const REDIS_WATCHER_KEY = 'cache:schedule:watcher:hashes';
const REDIS_SIG_KEY = 'cache:schedule:watcher:signature';
const REDIS_EVALUATED_RAW_HASH_KEY = 'cache:schedule:watcher:last_raw_hash';
const DEEP_CHECK_INTERVAL_MS = 10 * 60 * 1000;
const MAX_CONSECUTIVE_TIER1_SKIPS = 2;

const groupSnapshots = new Map();
let lastCheckedAt = 0;
let lastDeepCheckAt = 0;
let lastKnownSignature = null;
let lastEvaluatedRawHash = null;
let consecutiveTier1Skips = 0;
let lastCheckStatus = 'idle';
let isChecking = false;
let lastCheckStartedAt = 0;
let isBaselineReady = false;
let tier1SkipsCount = 0;
let deepChecksCount = 0;

let _botTelegram = null;
function setBotInstance(botOrTelegram) {
  _botTelegram = botOrTelegram?.telegram || botOrTelegram;
}

function getSimplifiedSchedule(schedule) {
  if (!schedule || typeof schedule !== 'object') return {};
  const simplified = {};
  for (let d = 0; d < 6; d++) {
    if (!schedule[d]) continue;
    const periods = Object.keys(schedule[d]).map(Number).sort((a, b) => a - b);
    if (periods.length === 0) continue;
    simplified[d] = {};
    for (const p of periods) {
      simplified[d][p] = (schedule[d][p] || []).map(l => ({
        subject: (l.subject || '').trim(),
        teacher: (l.teacher || '').trim(),
        room: (l.room || l.classroom || '').trim(),
        subgroup: (l.subgroup || '').trim(),
        weekParity: (l.weekParity || l.week_parity || '').trim(),
      })).sort((a, b) => `${a.subject}:${a.room}:${a.teacher}:${a.subgroup}:${a.weekParity}`.localeCompare(`${b.subject}:${b.room}:${b.teacher}:${b.subgroup}:${b.weekParity}`));
    }
  }
  return simplified;
}

function computeScheduleHash(schedule, isAlreadySimplified = false) {
  if (!schedule || typeof schedule !== 'object') return 'empty';
  const simplified = isAlreadySimplified ? schedule : getSimplifiedSchedule(schedule);
  return crypto.createHash('sha256').update(JSON.stringify(simplified)).digest('hex');
}

function diffGroupSchedules(oldSched, newSched) {
  const oldSimple = getSimplifiedSchedule(oldSched);
  const newSimple = getSimplifiedSchedule(newSched);

  const oldKeysCount = Object.keys(oldSimple).length;
  const newKeysCount = Object.keys(newSimple).length;

  if (oldKeysCount === 0 && newKeysCount > 0) {
    return [{ type: 'SCHEDULE_FULL_OVERVIEW', schedule: newSimple }];
  }

  const diffs = [];
  const unmatchedOldList = [];
  const unmatchedNewList = [];

  for (let d = 0; d < 6; d++) {
    const oldDay = oldSimple[d] || {};
    const newDay = newSimple[d] || {};
    const allPeriods = Array.from(new Set([...Object.keys(oldDay), ...Object.keys(newDay)])).map(Number).sort((a, b) => a - b);

    for (const p of allPeriods) {
      const oldLessons = [...(oldDay[p] || [])];
      const newLessons = [...(newDay[p] || [])];

      for (let i = oldLessons.length - 1; i >= 0; i--) {
        const o = oldLessons[i];
        const matchIdx = newLessons.findIndex(
          n =>
            n.subject === o.subject &&
            n.room === o.room &&
            n.teacher === o.teacher &&
            (n.subgroup || '') === (o.subgroup || '') &&
            (n.weekParity || '') === (o.weekParity || '')
        );
        if (matchIdx !== -1) {
          oldLessons.splice(i, 1);
          newLessons.splice(matchIdx, 1);
        }
      }

      for (let i = oldLessons.length - 1; i >= 0; i--) {
        const o = oldLessons[i];
        const matchIdx = newLessons.findIndex(n => n.subject === o.subject);
        if (matchIdx !== -1) {
          const n = newLessons[matchIdx];
          const changes = [];
          if (o.room !== n.room && o.teacher !== n.teacher) {
            changes.push({ kind: 'ROOM_AND_TEACHER', subject: o.subject, fromRoom: o.room, toRoom: n.room, fromTeacher: o.teacher, toTeacher: n.teacher });
          } else if (o.room !== n.room) {
            changes.push({ kind: 'ROOM', subject: o.subject, from: o.room, to: n.room });
          } else if (o.teacher !== n.teacher) {
            changes.push({ kind: 'TEACHER', subject: o.subject, from: o.teacher, to: n.teacher });
          }
          // SCH-003: Track subgroup and weekParity semantic changes
          if ((o.subgroup || '') !== (n.subgroup || '')) {
            changes.push({ kind: 'SUBGROUP_CHANGED', subject: o.subject, from: o.subgroup || '', to: n.subgroup || '' });
          }
          if ((o.weekParity || '') !== (n.weekParity || '')) {
            changes.push({ kind: 'WEEK_PARITY_CHANGED', subject: o.subject, from: o.weekParity || '', to: n.weekParity || '' });
          }
          if (changes.length > 0) {
            diffs.push({ type: 'MODIFIED', dayIdx: d, period: p, changes });
          }
          oldLessons.splice(i, 1);
          newLessons.splice(matchIdx, 1);
        }
      }

      for (let i = oldLessons.length - 1; i >= 0; i--) {
        const o = oldLessons[i];
        if (o.teacher && o.teacher !== '?') {
          const matchIdx = newLessons.findIndex(n => n.teacher === o.teacher);
          if (matchIdx !== -1) {
            const n = newLessons[matchIdx];
            diffs.push({
              type: 'MODIFIED',
              dayIdx: d,
              period: p,
              changes: [{ kind: 'SUBJECT', from: o.subject, to: n.subject }],
            });
            oldLessons.splice(i, 1);
            newLessons.splice(matchIdx, 1);
          }
        }
      }

      oldLessons.forEach(l => unmatchedOldList.push({ dayIdx: d, period: p, lesson: l }));
      newLessons.forEach(l => unmatchedNewList.push({ dayIdx: d, period: p, lesson: l }));
    }
  }

  for (let i = unmatchedOldList.length - 1; i >= 0; i--) {
    const oItem = unmatchedOldList[i];
    const matchIdx = unmatchedNewList.findIndex(nItem => nItem.lesson.subject === oItem.lesson.subject);
    if (matchIdx !== -1) {
      const nItem = unmatchedNewList[matchIdx];
      diffs.push({
        type: 'LESSON_MOVED',
        subject: oItem.lesson.subject,
        fromDay: oItem.dayIdx,
        fromPeriod: oItem.period,
        toDay: nItem.dayIdx,
        toPeriod: nItem.period,
        fromRoom: oItem.lesson.room,
        toRoom: nItem.lesson.room,
        teacher: nItem.lesson.teacher || oItem.lesson.teacher,
      });
      unmatchedOldList.splice(i, 1);
      unmatchedNewList.splice(matchIdx, 1);
    }
  }

  for (const oItem of unmatchedOldList) {
    diffs.push({
      type: 'LESSON_CANCELLED',
      dayIdx: oItem.dayIdx,
      period: oItem.period,
      oldLessons: [oItem.lesson],
    });
  }

  for (const nItem of unmatchedNewList) {
    diffs.push({
      type: 'LESSON_ADDED',
      dayIdx: nItem.dayIdx,
      period: nItem.period,
      newLessons: [nItem.lesson],
    });
  }

  return diffs;
}

function formatChangeAlert(groupName, diffs) {
  const safeGroupName = escapeHtml(groupName);
  let text = `🔔 <b>DIQQAT! Guruhingiz dars jadvalida o'zgarish kiritildi!</b>\n\n`;
  text += `🎓 Guruh: <b>${safeGroupName}</b>\n`;

  const fullOverview = (diffs || []).find(d => d.type === 'SCHEDULE_FULL_OVERVIEW');
  if (fullOverview && fullOverview.schedule) {
    text += `\n⚡️ <b>Haftalik yangilangan dars jadvali:</b>\n`;
    for (let d = 0; d < 6; d++) {
      const dayLessons = fullOverview.schedule[d];
      if (!dayLessons || Object.keys(dayLessons).length === 0) continue;
      text += `\n📅 <b>${DAY_NAMES[d]}:</b>\n`;
      const periods = Object.keys(dayLessons).map(Number).sort((a, b) => a - b);
      for (const p of periods) {
        const time = PERIOD_TIMES[p] ? ` <i>(${PERIOD_TIMES[p].start}–${PERIOD_TIMES[p].end})</i>` : '';
        text += `  • <b>${p}-para</b>${time}:\n`;
        for (const l of dayLessons[p]) {
          const roomStr = l.room ? ` | 🚪 ${escapeHtml(l.room)}` : '';
          const teacherStr = l.teacher ? ` | 👨‍🏫 ${escapeHtml(l.teacher)}` : '';
          text += `    📖 <b>${escapeHtml(l.subject)}</b>${roomStr}${teacherStr}\n`;
        }
      }
    }
    text += `\n<i>💡 Yangilangan to'liq jadval rasmini olish uchun /hafta yoki /jadval ni bosing.</i>`;
    return truncateText(text, 3950);
  }

  text += `⚡️ <b>Kiritilgan aniq o'zgarishlar:</b>\n`;
  let changesFormatted = 0;

  const moved = (diffs || []).filter(d => d.type === 'LESSON_MOVED');
  if (moved.length > 0) {
    for (const m of moved) {
      changesFormatted++;
      const fromDay = DAY_NAMES[m.fromDay] || 'Noma\'lum kun';
      const toDay = DAY_NAMES[m.toDay] || 'Noma\'lum kun';
      const toTime = PERIOD_TIMES[m.toPeriod] ? ` (${PERIOD_TIMES[m.toPeriod].start}–${PERIOD_TIMES[m.toPeriod].end})` : '';
      text += `\n🚚 <b>Dars vaqti ko'chirildi:</b>\n`;
      text += `  📖 <b>${escapeHtml(m.subject)}</b>\n`;
      text += `  ❌ Avval: <s>${fromDay}, ${m.fromPeriod}-para</s>\n`;
      text += `  ✅ Yangi: <b>${toDay}, ${m.toPeriod}-para</b>${toTime}\n`;
      if (m.toRoom) text += `  🚪 Xona: <b>${escapeHtml(m.toRoom)}</b>`;
      if (m.teacher) text += ` | 👨‍🏫 ${escapeHtml(m.teacher)}`;
      text += `\n`;
    }
  }

  const otherDiffs = (diffs || []).filter(d => d.type !== 'LESSON_MOVED' && d.type !== 'SCHEDULE_FULL_OVERVIEW');
  for (const diff of otherDiffs) {
    const day = DAY_NAMES[diff.dayIdx] || 'Noma\'lum kun';
    const time = PERIOD_TIMES[diff.period] ? ` <i>(${PERIOD_TIMES[diff.period].start}–${PERIOD_TIMES[diff.period].end})</i>` : '';
    text += `\n📅 <b>${day}, ${diff.period}-para</b>${time}:\n`;

    if (diff.type === 'LESSON_CANCELLED') {
      changesFormatted++;
      for (const l of (diff.oldLessons || [])) {
        const roomStr = l.room ? ` (${escapeHtml(l.room)}-xona)` : '';
        text += `  ❌ <b>Dars bekor qilindi:</b> ${escapeHtml(l.subject)}${roomStr}\n`;
      }
    } else if (diff.type === 'LESSON_ADDED') {
      changesFormatted++;
      for (const l of (diff.newLessons || [])) {
        text += `  ➕ <b>Yangi dars qo'shildi:</b>\n`;
        text += `    📖 <b>${escapeHtml(l.subject)}</b>\n`;
        const roomStr = l.room ? `${escapeHtml(l.room)}-xona` : 'Xona belgilanmagan';
        const teacherStr = l.teacher ? ` | 👨‍🏫 ${escapeHtml(l.teacher)}` : '';
        text += `    🚪 ${roomStr}${teacherStr}\n`;
      }
    } else if (diff.type === 'MODIFIED') {
      for (const change of (diff.changes || [])) {
        changesFormatted++;
        if (change.kind === 'ROOM_AND_TEACHER') {
          const fromR = change.fromRoom ? `<s>${escapeHtml(change.fromRoom)}</s>` : '<i>(belgilanmagan)</i>';
          const toR = change.toRoom ? `<b>${escapeHtml(change.toRoom)}</b>` : '<i>(belgilanmagan)</i>';
          const fromT = change.fromTeacher ? `<s>${escapeHtml(change.fromTeacher)}</s>` : '<i>(belgilanmagan)</i>';
          const toT = change.toTeacher ? `<b>${escapeHtml(change.toTeacher)}</b>` : '<i>(belgilanmagan)</i>';
          text += `  🔄 <b>Xona va o'qituvchi o'zgardi:</b>\n`;
          text += `    📖 <b>${escapeHtml(change.subject)}</b>\n`;
          text += `    🚪 Xona: ${fromR} ➡️ ${toR}\n`;
          text += `    👨‍🏫 O'qituvchi: ${fromT} ➡️ ${toT}\n`;
        } else if (change.kind === 'ROOM') {
          const fromR = change.from ? `<s>${escapeHtml(change.from)}</s>` : '<i>(belgilanmagan)</i>';
          const toR = change.to ? `<b>${escapeHtml(change.to)}</b>` : '<i>(belgilanmagan)</i>';
          text += `  🔄 <b>Xona o'zgardi:</b>\n`;
          text += `    📖 <b>${escapeHtml(change.subject)}</b>\n`;
          text += `    🚪 ${fromR} ➡️ ${toR}\n`;
        } else if (change.kind === 'TEACHER') {
          const fromT = change.from ? `<s>${escapeHtml(change.from)}</s>` : '<i>(belgilanmagan)</i>';
          const toT = change.to ? `<b>${escapeHtml(change.to)}</b>` : '<i>(belgilanmagan)</i>';
          text += `  👨‍🏫 <b>O'qituvchi almashdi:</b>\n`;
          text += `    📖 <b>${escapeHtml(change.subject)}</b>\n`;
          text += `    ❌ Avval: ${fromT} ➡️ ✅ Yangi: ${toT}\n`;
        } else if (change.kind === 'SUBJECT') {
          const fromS = change.from ? `<s>${escapeHtml(change.from)}</s>` : '<i>(bo\'sh)</i>';
          const toS = change.to ? `<b>${escapeHtml(change.to)}</b>` : '<i>(bo\'sh)</i>';
          text += `  🔄 <b>Fan o'zgardi:</b> ${fromS} ➡️ ${toS}\n`;
        } else if (change.kind === 'ADDED_PART') {
          text += `  ➕ <b>Qo'shimcha dars/kichik guruh:</b> 📖 ${escapeHtml(change.to || '')}\n`;
        } else if (change.kind === 'REMOVED_PART') {
          const fromS = change.from ? `<s>${escapeHtml(change.from)}</s>` : '<i>(dars)</i>';
          text += `  ➖ <b>Dars olib tashlandi:</b> ❌ ${fromS}\n`;
        }
      }
    }
  }

  if (changesFormatted === 0) {
    text += `  🔄 <b>Dars jadvali yangilandi va qayta tasdiqlandi.</b>\n`;
  }

  text += `\n<i>💡 Yangilangan to'liq jadval rasmini olish uchun /hafta yoki /jadval ni bosing.</i>`;
  return truncateText(text, 3950);
}

async function dispatchGroupAlerts(groupName, diffs, usersList, currentHash = null, currentSchedule = null) {
  const canonicalGroupName = edupageService.getCanonicalGroupName(groupName) || groupName;
  const normGroup = normalizeGroupName(canonicalGroupName);
  const rawNormGroup = normalizeGroupName(groupName);

  if (currentHash) {
    const alertKey = `${normGroup}:${currentHash}`;
    if (recentAlertsSent.has(alertKey)) {
      logger.debug(`Alert for group "${canonicalGroupName}" with hash ${currentHash.slice(0, 10)} already sent recently, skipping duplicate.`);
      return;
    }
    recentAlertsSent.set(alertKey, Date.now());
  }

  const rawUsers = (usersList || []).filter(u => {
    if (!u || !u.telegram_id || !u.class_name || u.is_banned) return false;
    const uNorm = normalizeGroupName(u.class_name);
    if (uNorm === normGroup || uNorm === rawNormGroup) return true;

    const uCanonical = edupageService.getCanonicalGroupName(u.class_name);
    if (uCanonical) {
      const uCanonicalNorm = normalizeGroupName(uCanonical);
      if (uCanonicalNorm === normGroup || uCanonicalNorm === rawNormGroup) return true;
    }
    return false;
  });

  const matchingUsers = deduplicateUsers(rawUsers);
  await scheduleService.invalidateImageCache(groupName).catch(() => {});

  if (matchingUsers.length === 0) {
    logger.debug('Schedule changed for group with no registered bot users', { groupName });
    return;
  }

  const message = formatChangeAlert(canonicalGroupName, diffs);
  const queue = getBroadcastQueue();
  const redis = getRedisClient();
  const isRedisReady = redis && !redis.isDummy && (redis.status === 'ready' || redis.status === 'connecting');
  const hasRealQueue = queue && !queue.isDummy && isRedisReady;
  let queueDelivered = false;

  if (hasRealQueue) {
    try {
      const jobs = matchingUsers.map(u => ({
        name: 'schedule-change-alert',
        data: { userId: u.telegram_id, message, enqueuedAt: Date.now() },
        opts: {
          priority: 1,
          attempts: 3,
          backoff: { type: 'exponential', delay: 3000 },
          removeOnComplete: true,
          removeOnFail: 100,
        },
      }));
      const { ensureQueueResumed } = require('../jobs/queues');
      await ensureQueueResumed(queue, 'broadcastQueue');
      for (let i = 0; i < jobs.length; i += 100) {
        await queue.addBulk(jobs.slice(i, i + 100));
      }
      queueDelivered = true;
      logger.info(`📢 Queued schedule change alert via BullMQ to ${matchingUsers.length} users of ${canonicalGroupName}`, {
        groupName: canonicalGroupName,
        diffCount: diffs.length,
      });
    } catch (queueErr) {
      logger.error('Failed to queue alerts via BullMQ, falling back to direct delivery', { error: queueErr.message });
    }
  }

  if (!queueDelivered && _botTelegram) {
    logger.info(`📢 Delivering schedule change alerts directly to ${matchingUsers.length} users of ${canonicalGroupName}...`);
    for (const u of matchingUsers) {
      let maxAttempts = 3;
      let attempt = 0;
      let sent = false;
      while (attempt < maxAttempts && !sent) {
        attempt++;
        try {
          await _botTelegram.sendMessage(u.telegram_id, message, { parse_mode: 'HTML' });
          sent = true;
        } catch (sendErr) {
          const isBlocked = sendErr?.message?.includes('blocked') ||
            sendErr?.message?.includes('deactivated') ||
            sendErr?.response?.error_code === 403;
          if (isBlocked) {
            getDbService().markUserBlocked(u.telegram_id, true).catch(() => {});
            break;
          }
          const retryAfter = sendErr?.response?.parameters?.retry_after || sendErr?.parameters?.retry_after || 0;
          if (retryAfter > 0 || String(sendErr?.message || sendErr).includes('429')) {
            const waitTime = (retryAfter > 0 ? retryAfter + 1 : 3) * 1000;
            logger.warn(`Telegram 429 hit during direct broadcast. Pausing for ${waitTime / 1000}s...`);
            await new Promise(r => setTimeout(r, waitTime));
          } else {
            logger.warn(`Direct alert send failed for user ${u.telegram_id}:`, { error: sendErr.message });
            break;
          }
        }
      }
      await new Promise(r => setTimeout(r, 60));
    }
  } else if (!queueDelivered) {
    logger.info(`📢 Schedule change alert prepared for ${matchingUsers.length} users of ${canonicalGroupName} (no delivery transport available)`, {
      groupName: canonicalGroupName,
      diffCount: diffs.length,
    });
  }

  try {
    const db = getDbService();
    if (typeof db.deleteTimetableCache === 'function') {
      await db.deleteTimetableCache(canonicalGroupName);
    }
  } catch (e) {
    logger.debug('deleteTimetableCache error in dispatchGroupAlerts', { error: e.message });
  }

  if (redis && currentHash) {
    redis.set(`cache:schedule:last_alerted_hash:${normGroup}`, currentHash, 'EX', 86400 * 30).catch(() => {});
    if (rawNormGroup && rawNormGroup !== normGroup) {
      redis.set(`cache:schedule:last_alerted_hash:${rawNormGroup}`, currentHash, 'EX', 86400 * 30).catch(() => {});
    }
    const snap = currentSchedule || groupSnapshots.get(normGroup)?.schedule || groupSnapshots.get(canonicalGroupName)?.schedule;
    if (snap) {
      redis.set(`cache:schedule:active_snapshot:${normGroup}`, JSON.stringify(snap), 'EX', 86400 * 30).catch(() => {});
    }
  }

  const ResourceController = require('../infrastructure/resource-budget/ResourceController');
  ResourceController.maybeTriggerMemoryPressureGc({ reason: 'scheduleDiffService.dispatchGroupAlerts' });
}

async function notifyGroupScheduleChanged(groupName, newHash) {
  const canonicalGroupName = edupageService.getCanonicalGroupName(groupName) || groupName;
  const normGroup = normalizeGroupName(canonicalGroupName);
  const rawNormGroup = normalizeGroupName(groupName);

  if (newHash && (recentAlertsSent.has(`${normGroup}:${newHash}`) || (rawNormGroup && recentAlertsSent.has(`${rawNormGroup}:${newHash}`)))) {
    return;
  }

  const db = getDbService();
  let users = [];
  try {
    if (typeof db.getScheduleBroadcastUsers === 'function') {
      users = await db.getScheduleBroadcastUsers();
    }
    if (!users || users.length === 0) {
      users = await db.getAllUsers();
    }
  } catch (e) {
    logger.warn('Failed to load users in notifyGroupScheduleChanged', { error: e.message });
  }

  const rawUsers = (users || []).filter(u => {
    if (!u || !u.telegram_id || !u.class_name || u.is_banned) return false;
    const uCanonical = edupageService.getCanonicalGroupName(u.class_name) || u.class_name;
    const uNorm = normalizeGroupName(uCanonical);
    const uRawNorm = normalizeGroupName(u.class_name);
    return uNorm === normGroup || uRawNorm === normGroup || (rawNormGroup && (uNorm === rawNormGroup || uRawNorm === rawNormGroup));
  });

  const matchingUsers = deduplicateUsers(rawUsers);
  if (matchingUsers.length === 0) return;

  let oldSchedule = null;
  const redis = getRedisClient();
  if (redis) {
    try {
      const snapJson = await redis.get(`cache:schedule:active_snapshot:${normGroup}`);
      if (snapJson) oldSchedule = JSON.parse(snapJson);
    } catch {}
  }

  const rawSchedule = await edupageService.getRawSchedule(canonicalGroupName);
  const currentSimplified = getSimplifiedSchedule(rawSchedule);

  let diffs = [];
  if (oldSchedule) {
    diffs = diffGroupSchedules(oldSchedule, currentSimplified);
  }
  if (!diffs || diffs.length === 0) {
    diffs = [{ type: 'SCHEDULE_FULL_OVERVIEW', schedule: currentSimplified }];
  }

  logger.info(`📢 Proactively dispatching alerts to ${matchingUsers.length} enrolled students of ${canonicalGroupName} (triggered by on-demand stale refresh).`);
  await dispatchGroupAlerts(canonicalGroupName, diffs, matchingUsers, newHash, currentSimplified);
}

async function checkScheduleChanges(forceOrOptions = false) {
  if (isChecking) {
    if (Date.now() - (lastCheckStartedAt || 0) > 5 * 60 * 1000) {
      logger.warn('Previous schedule check was stuck for >5m; auto-resetting isChecking lock.');
      isChecking = false;
    } else {
      logger.debug('Schedule check already in progress, skipping iteration');
      return { checked: false, reason: 'in_progress' };
    }
  }

  let forceDeepCheck = false;
  let forceCheckAllActive = false;
  let targetNorm = null;

  if (typeof forceOrOptions === 'boolean') {
    forceDeepCheck = forceOrOptions;
  } else if (typeof forceOrOptions === 'string') {
    const clean = forceOrOptions.trim();
    if (clean === 'force' || clean === 'true') {
      forceDeepCheck = true;
      forceCheckAllActive = true;
    } else {
      const canonical = edupageService.getCanonicalGroupName(clean) || clean;
      targetNorm = normalizeGroupName(canonical);
      forceDeepCheck = true;
    }
  } else if (typeof forceOrOptions === 'object' && forceOrOptions !== null) {
    forceDeepCheck = !!forceOrOptions.force;
    forceCheckAllActive = !!forceOrOptions.forceAllActive;
    if (forceOrOptions.targetGroup) {
      const canonical = edupageService.getCanonicalGroupName(forceOrOptions.targetGroup) || forceOrOptions.targetGroup;
      targetNorm = normalizeGroupName(canonical);
    }
  }

  isChecking = true;
  lastCheckStartedAt = Date.now();
  lastCheckStatus = 'checking';
  const t0 = Date.now();
  const redis = getRedisClient();
  const watcherLock = await acquireDistributedLock(redis, 'cron:schedule_watcher', 120000);
  if (!watcherLock.acquired) {
    isChecking = false;
    logger.debug('Schedule check skipped: another instance holds distributed watcher lock');
    return { checked: false, reason: 'distributed_lock_busy' };
  }

  try {

    if (!isBaselineReady && redis) {
      try {
        const [storedHashes, storedSig, storedRawHash] = await Promise.all([
          redis.get(REDIS_WATCHER_KEY),
          redis.get(REDIS_SIG_KEY),
          redis.get(REDIS_EVALUATED_RAW_HASH_KEY),
        ]);
        if (storedHashes) {
          const parsed = JSON.parse(storedHashes);
          for (const [cid, val] of Object.entries(parsed)) {
            groupSnapshots.set(String(cid), val);
          }
          if (groupSnapshots.size > 0) {
            isBaselineReady = true;
            logger.info('Schedule watcher baseline restored from Redis', { count: groupSnapshots.size });
          }
        }
        if (storedSig) lastKnownSignature = storedSig;
        if (storedRawHash) lastEvaluatedRawHash = storedRawHash;
      } catch (err) {
        logger.warn('Failed to read schedule baseline from Redis', { error: err.message });
      }
    }

    const isDeepIntervalReached = (Date.now() - lastDeepCheckAt >= DEEP_CHECK_INTERVAL_MS);
    const isMaxSkipsReached = (consecutiveTier1Skips >= MAX_CONSECUTIVE_TIER1_SKIPS);
    const shouldSkipTier1 = forceDeepCheck ||
                            forceCheckAllActive ||
                            targetNorm ||
                            !isBaselineReady ||
                            isDeepIntervalReached ||
                            isMaxSkipsReached;

    if (!shouldSkipTier1) {
      try {
        const sig = await edupageService.getMetadataSignature();
        if (sig && lastKnownSignature && sig === lastKnownSignature) {
          consecutiveTier1Skips++;
          tier1SkipsCount++;
          lastCheckedAt = Date.now();
          lastCheckStatus = 'ok_tier1_unchanged';
          logger.debug('Schedule Watcher: Tier 1 signature match (332-byte probe), live timetable unchanged', {
            sig,
            consecutiveTier1Skips,
            maxSkipsBeforeDeep: MAX_CONSECUTIVE_TIER1_SKIPS,
            tier1SkipsCount,
            durationMs: Date.now() - t0,
          });
          isChecking = false;
          return {
            checked: true,
            unchanged: true,
            changedGroupsCount: 0,
            changedGroups: [],
            durationMs: Date.now() - t0,
            reason: 'tier1_signature_match',
          };
        }
        if (sig) {
          lastKnownSignature = sig;
          if (redis) redis.set(REDIS_SIG_KEY, sig, 'EX', 86400 * 7).catch(() => {});
        }
        consecutiveTier1Skips = 0;
      } catch (tier1Err) {
        logger.debug('Tier 1 signature check failed, proceeding to full check', { error: tier1Err.message });
      }
    }

    consecutiveTier1Skips = 0;
    deepChecksCount++;
    // RAM-005: Atomic snapshot swap evicts removed classIds instead of accumulating forever
    if (nextSnapshots.size > 0) {
      groupSnapshots.clear();
      for (const [k, v] of nextSnapshots.entries()) {
        groupSnapshots.set(k, v);
      }
    }

    lastDeepCheckAt = Date.now();
    const indexedDb = await edupageService.getIndexedDatabase(true);
    if (!indexedDb?.schedulesByClassId || !indexedDb?.classesById || indexedDb.classesById.size < 50) {
      isChecking = false;
      lastCheckStatus = 'error_empty_tables';
      return { checked: false, reason: 'empty_tables' };
    }

    if (indexedDb.isFromCircuitBreakerFallback) {
      lastCheckedAt = Date.now();
      lastCheckStatus = 'warn_circuit_breaker_cache';
      logger.warn('Schedule Watcher: EduPage network currently unreachable (Circuit Breaker active). Serving cached timetable without falsely overwriting baselines.');
      isChecking = false;
      return {
        checked: false,
        unchanged: true,
        changedGroupsCount: 0,
        changedGroups: [],
        durationMs: Date.now() - t0,
        reason: 'circuit_breaker_active',
      };
    }

    const liveRawHash = edupageService.getLastRawTimetableHash();
    const isAlreadyEvaluated = Boolean(
      isBaselineReady &&
      liveRawHash &&
      lastEvaluatedRawHash &&
      liveRawHash === lastEvaluatedRawHash &&
      indexedDb.isUnchanged &&
      !forceDeepCheck &&
      !forceCheckAllActive &&
      !targetNorm
    );

    if (isAlreadyEvaluated) {
      tier1SkipsCount++;
      lastCheckedAt = Date.now();
      lastCheckStatus = 'ok_unchanged';
      logger.debug('Schedule Watcher: EduPage timetable verified unchanged and already evaluated', {
        durationMs: Date.now() - t0,
        rawHash: liveRawHash,
      });
      return {
        checked: true,
        unchanged: true,
        changedGroupsCount: 0,
        changedGroups: [],
        durationMs: Date.now() - t0,
        reason: 'raw_payload_unchanged',
      };
    }

    const db = getDbService();
    let broadcastUsers = [];
    try {
      if (typeof db.getScheduleBroadcastUsers === 'function') {
        broadcastUsers = await db.getScheduleBroadcastUsers();
      }
      if (!broadcastUsers || broadcastUsers.length === 0) {
        broadcastUsers = await db.getAllUsers();
      }
    } catch (e) {
      logger.warn('Failed to load users for schedule change alerts', { error: e.message });
    }

    const usersByGroupNorm = new Map();
    for (const u of (broadcastUsers || [])) {
      if (!u.telegram_id || !u.class_name || u.is_banned) continue;
      const uCanonical = edupageService.getCanonicalGroupName(u.class_name) || u.class_name;
      const uNorm = normalizeGroupName(uCanonical);
      const uRawNorm = normalizeGroupName(u.class_name);

      if (uNorm) {
        if (!usersByGroupNorm.has(uNorm)) usersByGroupNorm.set(uNorm, []);
        usersByGroupNorm.get(uNorm).push(u);
      }
      if (uRawNorm && uRawNorm !== uNorm) {
        if (!usersByGroupNorm.has(uRawNorm)) usersByGroupNorm.set(uRawNorm, []);
        usersByGroupNorm.get(uRawNorm).push(u);
      }
    }

    const cachedTimetablesMap = new Map();
    try {
      if (typeof db.getAllCachedTimetables === 'function') {
        const cachedRows = await db.getAllCachedTimetables();
        for (const row of (cachedRows || [])) {
          if (row.group_normalized && row.schedule_hash) {
            if (!cachedTimetablesMap.has(row.group_normalized)) {
              cachedTimetablesMap.set(row.group_normalized, new Set());
            }
            cachedTimetablesMap.get(row.group_normalized).add(row.schedule_hash);
          }
        }
      }
    } catch (e) {
      logger.debug('Could not load cached timetables for watcher comparison', { error: e.message });
    }

    const alertedHashesMap = new Map();
    const activeSnapshotsMap = new Map();
    if (redis && typeof redis.pipeline === 'function') {
      try {
        const activeNorms = Array.from(usersByGroupNorm.keys());
        if (activeNorms.length > 0) {
          const pipeline = redis.pipeline();
          for (const n of activeNorms) {
            pipeline.get(`cache:schedule:last_alerted_hash:${n}`);
            pipeline.get(`cache:schedule:active_snapshot:${n}`);
          }
          const results = await pipeline.exec();
          if (Array.isArray(results)) {
            for (let i = 0; i < activeNorms.length; i++) {
              const hashRes = results[i * 2];
              const snapRes = results[i * 2 + 1];
              const n = activeNorms[i];
              if (hashRes && !hashRes[0] && hashRes[1]) alertedHashesMap.set(n, hashRes[1]);
              if (snapRes && !snapRes[0] && snapRes[1]) {
                try {
                  activeSnapshotsMap.set(n, JSON.parse(snapRes[1]));
                } catch {}
              }
            }
          }
        }
      } catch (e) {
        logger.debug('Could not load alerted hashes/snapshots from Redis', { error: e.message });
      }
    }

    const changedGroups = [];
    const newHashesForRedis = {};
    const nextSnapshots = new Map();

    let rustBatchMap = null;
    const rustOpts = (typeof forceOrOptions === 'object' && forceOrOptions !== null)
      ? { userId: forceOrOptions.userId, chatId: forceOrOptions.chatId, isAdmin: forceOrOptions.isAdmin, bypassFlag: forceOrOptions.bypassFlag }
      : {};
    if (rustBridge.isFlagEnabled(rustBridge.FEATURE_RUST_INDEXER, rustOpts)) {
      const batchItems = [];
      for (const [classId, currentRawSchedule] of indexedDb.schedulesByClassId.entries()) {
        const c = indexedDb.classesById.get(classId);
        if (!c) continue;
        const gName = (c.name || c.short || '').trim();
        if (!gName || gName.includes('FAKULTET') || gName.includes('KURS')) continue;
        const canonical = edupageService.getCanonicalGroupName(gName) || gName;
        const norm = normalizeGroupName(canonical);
        const rawNorm = normalizeGroupName(gName);
        if (!norm) continue;
        const hasActiveUsers = (usersByGroupNorm.has(norm) && usersByGroupNorm.get(norm).length > 0) ||
                               (rawNorm && usersByGroupNorm.has(rawNorm) && usersByGroupNorm.get(rawNorm).length > 0);
        batchItems.push({ classId: String(classId), schedule: currentRawSchedule, includeSimplified: hasActiveUsers });
      }
      const rustResults = await rustBridge.computeScheduleHashesBatch(batchItems, rustOpts);
      if (Array.isArray(rustResults)) {
        rustBatchMap = new Map();
        for (const item of rustResults) {
          if (item && item.classId) {
            rustBatchMap.set(String(item.classId), { hash: item.hash, simplified: item.simplified || null });
          }
        }
      }
    }

    for (const [classId, currentRawSchedule] of indexedDb.schedulesByClassId.entries()) {
      const c = indexedDb.classesById.get(classId);
      if (!c) continue;

      const gName = (c.name || c.short || '').trim();
      if (!gName || gName.includes('FAKULTET') || gName.includes('KURS')) continue;

      const canonical = edupageService.getCanonicalGroupName(gName) || gName;
      const norm = normalizeGroupName(canonical);
      const rawNorm = normalizeGroupName(gName);
      if (!norm) continue;

      const cidStr = String(classId);
      const rustEntry = rustBatchMap ? rustBatchMap.get(cidStr) : null;
      let currentSimplified = rustEntry ? rustEntry.simplified : getSimplifiedSchedule(currentRawSchedule);
      const ensureSimplified = () => {
        if (!currentSimplified) {
          currentSimplified = getSimplifiedSchedule(currentRawSchedule);
        }
        return currentSimplified;
      };
      const currentHash = rustEntry ? rustEntry.hash : computeScheduleHash(currentSimplified, true);
      const oldEntry = groupSnapshots.get(cidStr);
      const oldSchedule = oldEntry?.schedule || activeSnapshotsMap.get(norm) || (rawNorm ? activeSnapshotsMap.get(rawNorm) : null);
      const oldHash = oldEntry?.hash;
      const dbCachedHashSet = cachedTimetablesMap.get(norm) || (rawNorm ? cachedTimetablesMap.get(rawNorm) : null);
      const isDbCacheStale = dbCachedHashSet && dbCachedHashSet.size > 0 && !dbCachedHashSet.has(currentHash);
      const lastAlertedHash = alertedHashesMap.get(norm) || (rawNorm ? alertedHashesMap.get(rawNorm) : null);
      const hasActiveUsers = (usersByGroupNorm.has(norm) && usersByGroupNorm.get(norm).length > 0) ||
                             (rawNorm && usersByGroupNorm.has(rawNorm) && usersByGroupNorm.get(rawNorm).length > 0);
      const isTargetGroup = targetNorm && (targetNorm === norm || targetNorm === rawNorm);

      if (hasActiveUsers) {
        newHashesForRedis[cidStr] = { hash: currentHash, schedule: ensureSimplified(), groupName: canonical, norm };
      } else {
        newHashesForRedis[cidStr] = { hash: currentHash, groupName: canonical, norm };
      }

      if (hasActiveUsers && !lastAlertedHash && !isDbCacheStale && !isTargetGroup && !forceCheckAllActive) {
        alertedHashesMap.set(norm, currentHash);
        if (redis) {
          redis.set(`cache:schedule:last_alerted_hash:${norm}`, currentHash, 'EX', 86400 * 30).catch(() => {});
          redis.set(`cache:schedule:active_snapshot:${norm}`, JSON.stringify(ensureSimplified()), 'EX', 86400 * 30).catch(() => {});
        }
      }

      const hasSentRecentAlert = recentAlertsSent.has(`${norm}:${currentHash}`) ||
                                 Boolean(rawNorm && recentAlertsSent.has(`${rawNorm}:${currentHash}`));

      let hasChanged = false;
      let diffs = [];

      const computeDiffs = async () => {
        const simplified = ensureSimplified();
        if (rustBatchMap) {
          return rustBridge.diffSchedules(oldSchedule || {}, simplified, {
            ...rustOpts,
            fallback: () => diffGroupSchedules(oldSchedule || {}, simplified),
          });
        }
        return diffGroupSchedules(oldSchedule || {}, simplified);
      };

      if (isBaselineReady && oldEntry && oldHash && oldHash !== currentHash) {
        hasChanged = true;
        diffs = await computeDiffs();
      } else if (hasActiveUsers && isDbCacheStale && !hasSentRecentAlert) {
        logger.info(`🚨 Stale DB/CDN cache detected for active group "${canonical}" (EduPage: ${currentHash.slice(0, 10)}...)`);
        hasChanged = true;
        diffs = await computeDiffs();
      } else if (hasActiveUsers && lastAlertedHash && lastAlertedHash !== currentHash && !hasSentRecentAlert) {
        logger.info(`📢 Schedule hash changed since last alert for "${canonical}" (Alerted: ${lastAlertedHash.slice(0, 10)}... -> Current: ${currentHash.slice(0, 10)}...)`);
        hasChanged = true;
        diffs = await computeDiffs();
      } else if (hasActiveUsers && (forceCheckAllActive || isTargetGroup) && !hasSentRecentAlert) {
        logger.info(`📢 Force checking active group "${canonical}" (Current: ${currentHash.slice(0, 10)}...)`);
        hasChanged = true;
        diffs = await computeDiffs();
      }

      if (hasChanged) {
        const simplified = ensureSimplified();
        if (!diffs || diffs.length === 0) diffs = [{ type: 'SCHEDULE_FULL_OVERVIEW', schedule: simplified }];
        changedGroups.push({ classId: cidStr, groupName: canonical, norm, rawNorm, diffs, currentHash, schedule: simplified });
      }

      nextSnapshots.set(cidStr, hasActiveUsers ? {
        hash: currentHash,
        schedule: ensureSimplified(),
        groupName: canonical,
        norm,
      } : {
        hash: currentHash,
        groupName: canonical,
        norm,
      });

      if (hasActiveUsers && hasChanged && redis) {
        redis.set(`cache:schedule:active_snapshot:${norm}`, JSON.stringify(currentSimplified), 'EX', 86400 * 30).catch(() => {});
      }
    }

    // SCH-004: Reconcile groups whose schedules disappeared completely from the new snapshot
    if (isBaselineReady) {
      for (const [prevClassId, prevSnap] of groupSnapshots.entries()) {
        if (indexedDb.schedulesByClassId.has(prevClassId)) continue;
        if (!prevSnap || !prevSnap.hash) continue;
        const norm = prevSnap.norm || normalizeGroupName(prevSnap.groupName || '');
        if (norm && usersByGroupNorm.has(norm) && usersByGroupNorm.get(norm).length > 0) {
          const prevSched = prevSnap.schedule || {};
          const removedDiffs = diffGroupSchedules(prevSched, {});
          if (removedDiffs.length > 0 || Object.keys(prevSched).length > 0) {
            changedGroups.push({
              classId: String(prevClassId),
              groupName: prevSnap.groupName || String(prevClassId),
              norm,
              rawNorm: norm,
              reason: 'schedule_removed',
              diffs: removedDiffs.length > 0 ? removedDiffs : [{ type: 'SCHEDULE_REMOVED' }],
              currentHash: null,
              schedule: {},
            });
          }
        }
      }
    }

    // RAM-005: Atomic snapshot swap evicts removed classIds instead of accumulating forever
    if (nextSnapshots.size > 0) {
      groupSnapshots.clear();
      for (const [k, v] of nextSnapshots.entries()) {
        groupSnapshots.set(k, v);
      }
    }

    lastDeepCheckAt = Date.now();

    if (!isBaselineReady) {
      isBaselineReady = true;
      logger.info('✅ Initial schedule baseline snapshot established', {
        groupsCount: groupSnapshots.size,
        durationMs: Date.now() - t0,
      });
    }

    if (changedGroups.length > 0) {
      logger.info(`🚨 Processing schedule changes for ${changedGroups.length} groups...`, {
        groups: changedGroups.map(g => g.groupName),
      });

      let activeChangesCount = 0;
      for (const item of changedGroups) {
        const matchingUsers = [
          ...(usersByGroupNorm.get(item.norm) || []),
          ...(item.rawNorm && item.rawNorm !== item.norm ? (usersByGroupNorm.get(item.rawNorm) || []) : []),
        ];
        const uniqueMatching = deduplicateUsers(matchingUsers);

        if (uniqueMatching.length === 0) {
          logger.debug(`Schedule changed for inactive group "${item.groupName}" (0 registered users). Image rendering skipped to save resources.`);
          await scheduleService.invalidateImageCache(item.groupName).catch(() => {});
        } else {
          activeChangesCount++;
          logger.info(`📢 Active group "${item.groupName}" changed! Alerting ${uniqueMatching.length} enrolled users.`);
          await dispatchGroupAlerts(item.groupName, item.diffs, uniqueMatching, item.currentHash, item.schedule);
        }
      }
      logger.info(`Schedule change processing finished: ${activeChangesCount} active groups alerted, ${changedGroups.length - activeChangesCount} inactive groups skipped.`);
    } else {
      logger.debug('Schedule check completed: no changes detected', { durationMs: Date.now() - t0 });
    }

    const currentLiveRawHash = edupageService.getLastRawTimetableHash();
    if (!lastKnownSignature) {
      try {
        const initialSig = await edupageService.getMetadataSignature();
        if (initialSig) {
          lastKnownSignature = initialSig;
          if (redis) redis.set(REDIS_SIG_KEY, initialSig, 'EX', 86400 * 7).catch(() => {});
        }
      } catch {}
    }
    if (currentLiveRawHash) {
      lastEvaluatedRawHash = currentLiveRawHash;
      if (redis) {
        redis.set(REDIS_EVALUATED_RAW_HASH_KEY, currentLiveRawHash, 'EX', 86400 * 7).catch(() => {});
      }
    }

    if (redis) {
      redis.set(REDIS_WATCHER_KEY, JSON.stringify(newHashesForRedis), 'EX', 24 * 60 * 60).catch(err => {
        logger.warn('Failed to save schedule watcher hashes in Redis', { error: err.message });
      });
    }

    lastCheckedAt = Date.now();
    lastCheckStatus = 'ok';

    const ResourceController = require('../infrastructure/resource-budget/ResourceController');
    ResourceController.maybeTriggerMemoryPressureGc({ reason: 'scheduleDiffService.checkScheduleChanges' });

    return {
      checked: true,
      skippedTier1: false,
      changedGroupsCount: changedGroups.length,
      changedGroups: changedGroups.map(g => g.groupName),
      durationMs: Date.now() - t0,
    };
  } catch (err) {
    lastCheckStatus = `error: ${err.message}`;
    logger.error('Error during schedule watcher check', { error: err.message, stack: err.stack });
    return { checked: false, error: err.message };
  } finally {
    await releaseDistributedLock(redis, watcherLock).catch(() => {});
    isChecking = false;
  }
}

async function forceAlertGroup(groupName) {
  const canonical = edupageService.getCanonicalGroupName(groupName) || groupName;
  const norm = normalizeGroupName(canonical);
  const rawNorm = normalizeGroupName(groupName);

  const indexedDb = await edupageService.getIndexedDatabase(false);
  const classId = indexedDb?.classesByName?.get(canonical) || indexedDb?.classesByName?.get(norm);
  const rawSchedule = indexedDb?.schedulesByClassId?.get(classId) || await edupageService.getRawSchedule(canonical);
  const currentHash = computeScheduleHash(rawSchedule);

  const db = getDbService();
  let users = [];
  try {
    if (typeof db.getScheduleBroadcastUsers === 'function') {
      users = await db.getScheduleBroadcastUsers();
    }
    if (!users || users.length === 0) {
      users = await db.getAllUsers();
    }
  } catch (e) {
    logger.warn('Failed to load users for forceAlertGroup', { error: e.message });
  }

  const matchingUsers = (users || []).filter(u => {
    if (!u || !u.telegram_id || !u.class_name || u.is_banned) return false;
    const uCanonical = edupageService.getCanonicalGroupName(u.class_name) || u.class_name;
    const uNorm = normalizeGroupName(uCanonical);
    const uRawNorm = normalizeGroupName(u.class_name);
    return uNorm === norm || uRawNorm === norm || uNorm === rawNorm || uRawNorm === rawNorm;
  });

  const uniqueUsers = deduplicateUsers(matchingUsers);

  if (uniqueUsers.length === 0) {
    return { success: false, error: 'Guruhda ro\'yxatdan o\'tgan talabalar topilmadi', groupName: canonical, usersCount: 0 };
  }

  const currentSimplified = getSimplifiedSchedule(rawSchedule);

  let oldSchedule = groupSnapshots.get(String(classId))?.schedule;
  const redis = getRedisClient();
  if (!oldSchedule && redis) {
    try {
      const snapJson = await redis.get(`cache:schedule:active_snapshot:${norm}`);
      if (snapJson) oldSchedule = JSON.parse(snapJson);
    } catch {}
  }

  let diffs = [];
  if (oldSchedule) {
    diffs = diffGroupSchedules(oldSchedule, currentSimplified);
  }
  if (!diffs || diffs.length === 0) {
    diffs = [{ type: 'SCHEDULE_FULL_OVERVIEW', schedule: currentSimplified }];
  }

  recentAlertsSent.delete(`${norm}:${currentHash}`);
  if (rawNorm) recentAlertsSent.delete(`${rawNorm}:${currentHash}`);

  logger.info(`📢 Force alerting ${uniqueUsers.length} enrolled users of ${canonical}...`);
  await dispatchGroupAlerts(canonical, diffs, uniqueUsers, currentHash, currentSimplified);

  return { success: true, groupName: canonical, usersCount: uniqueUsers.length, currentHash, diffCount: diffs.length };
}

function getWatcherStatus() {
  return {
    isBaselineReady,
    isChecking,
    trackedGroupsCount: groupSnapshots.size,
    lastKnownSignature,
    lastEvaluatedRawHash,
    consecutiveTier1Skips,
    tier1SkipsCount,
    deepChecksCount,
    lastCheckedAt: lastCheckedAt ? new Date(lastCheckedAt).toISOString() : null,
    lastDeepCheckAt: lastDeepCheckAt ? new Date(lastDeepCheckAt).toISOString() : null,
    lastCheckStatus,
  };
}

module.exports = {
  setBotInstance,
  notifyGroupScheduleChanged,
  checkScheduleChanges,
  forceAlertGroup,
  diffGroupSchedules,
  computeScheduleHash,
  getSimplifiedSchedule,
  formatChangeAlert,
  getWatcherStatus,
  dispatchGroupAlerts,
  deduplicateUsers,
};
