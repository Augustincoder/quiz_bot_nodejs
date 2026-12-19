'use strict';

const logger = require('../core/logger');
const edupageService = require('./edupageService');
const scheduleService = require('./scheduleService');
const { normalizeGroupName } = require('./edupageService');
const { escapeHtml, truncateText, TTLMap, timeToMinutes } = require('../core/utils');
const { acquireDistributedLock, releaseDistributedLock } = require('../core/mutex');
const holidayService = require('./holidayService');
const { evaluateAcademicDayStatus } = require('../domain/schedule/AcademicCalendar');
const featureFlagService = require('./featureFlagService');
const errorReporter = require('./errorReporterService');

let _dbService = null;
function getDbService() {
  if (!_dbService) {
    try {
      _dbService = require('./dbService');
    } catch (e) {
      logger.warn('dbService unavailable in smartScheduleDispatcher', { error: e.message });
      _dbService = { getAllUsers: async () => [] };
    }
  }
  return _dbService;
}

function getRedisClient() {
  if (!process.env.REDIS_URL) return null;
  try {
    return require('./redisService');
  } catch {
    return null;
  }
}

const minuteLocalDedupe = new TTLMap(60 * 60 * 1000, 3000);

async function acquireNotificationLock(key, ttlSeconds = 72000) {
  const now = Date.now();
  if (minuteLocalDedupe.has(key) && minuteLocalDedupe.get(key) > now) {
    return false;
  }
  minuteLocalDedupe.set(key, now + ttlSeconds * 1000);

  const redis = getRedisClient();
  if (redis && !redis.isDummy && (redis.status === 'ready' || typeof redis.set === 'function')) {
    try {
      const res = await redis.set(key, '1', 'EX', ttlSeconds, 'NX');
      return res === 'OK';
    } catch (err) {
      logger.debug('Redis acquireNotificationLock error:', { key, error: err.message });
    }
  }
  return true;
}

/**
 * Releases acquired notification locks if enqueueing (addBulk) fails (QUE-01).
 * @param {string[]} lockKeys
 */
async function releaseNotificationLocks(lockKeys) {
  if (!Array.isArray(lockKeys) || lockKeys.length === 0) return 0;
  const unique = [...new Set(lockKeys.filter(Boolean))];
  for (const key of unique) {
    minuteLocalDedupe.delete(key);
  }
  const redis = getRedisClient();
  if (redis && !redis.isDummy && typeof redis.del === 'function') {
    try {
      await redis.del(...unique);
    } catch (err) {
      logger.debug('Redis releaseNotificationLocks error:', { count: unique.length, error: err.message });
    }
  }
  return unique.length;
}

/**
 * Handles Telegram send failures uniformly: marks 403/deactivated users as blocked (terminal)
 * and rethrows transient errors (429/5xx/network) when invoked from BullMQ retryable jobs.
 */
async function handleDispatcherSendError(err, chatId, options = {}, contextLabel = 'dispatch') {
  const isBlocked = err?.response?.error_code === 403 ||
    /blocked|deactivated|chat not found/i.test(err?.message);
  if (isBlocked) {
    getDbService().markUserBlocked(chatId, true).catch(() => {});
    return 'blocked';
  }

  const retryAfterSec = err?.response?.parameters?.retry_after || err?.parameters?.retry_after;
  if (retryAfterSec && retryAfterSec <= 30) {
    await new Promise(r => setTimeout(r, (retryAfterSec + 1) * 1000));
  }

  if (options?.throwOnTransient || options?.throwOnTransientError) {
    throw err;
  }

  logger.warn(`${contextLabel} failed for user`, { chatId, error: err?.message });
  return 'failed';
}

async function sendHolidayGreetingCard(bot, chatId, htmlMessage, options = {}) {
  if (!bot || !chatId || !htmlMessage) return false;
  try {
    await bot.telegram.sendMessage(chatId, truncateText(htmlMessage, 4000), {
      parse_mode: 'HTML',
    });
    return true;
  } catch (err) {
    await handleDispatcherSendError(err, chatId, options, 'sendHolidayGreetingCard');
    return false;
  }
}

async function sendDailyBriefingCard(bot, chatId, groupName, dayIdx, reasonHeader, options = {}) {
  if (!bot || !chatId || !groupName) return false;
  try {
    const formatted = await scheduleService.fetchTodaySchedule(groupName, dayIdx);
    if (!formatted) {
      logger.debug('sendDailyBriefingCard skipped: empty formatted schedule', { chatId, groupName, dayIdx });
      return false;
    }
    if (formatted.startsWith('❌') && /xatolik/i.test(formatted)) {
      logger.warn('sendDailyBriefingCard schedule fetch error', { chatId, groupName, dayIdx });
      if (options?.throwOnTransient || options?.throwOnTransientError) {
        throw new Error(`Schedule fetch error for ${groupName}`);
      }
      return false;
    }
    if (/darslar yo['’`ʻʼ]?q|dam olish kuni|topilmadi|kiritilmagan/i.test(formatted)) {
      logger.debug('sendDailyBriefingCard skipped: no lessons or group not found', { chatId, groupName, dayIdx });
      return false;
    }

    let fullMessage = `${reasonHeader}\n\n🎓 <b>Guruh: ${escapeHtml(groupName)}</b>\n\n${formatted}`;
    const footer = options?.weatherFooterHtml ? String(options.weatherFooterHtml).trim() : '';
    if (footer) {
      const maxHeadLen = Math.max(400, 3980 - footer.length);
      fullMessage = `${truncateText(fullMessage, maxHeadLen)}\n\n${footer}`;
    } else {
      fullMessage = truncateText(fullMessage, 4000);
    }

    const sendOpts = { parse_mode: 'HTML' };
    if (options?.weatherDetailsButton) {
      sendOpts.reply_markup = {
        inline_keyboard: [[{ text: '🌦 Ob-havo batafsil', callback_data: 'w_brief_details' }]],
      };
    }

    await bot.telegram.sendMessage(chatId, fullMessage, sendOpts);
    return true;
  } catch (err) {
    await handleDispatcherSendError(err, chatId, options, 'sendDailyBriefingCard');
    return false;
  }
}

async function sendPreEndBellAlert(bot, chatId, currentLesson, nextLesson, buildingChangeAlertEnabled = true, options = {}) {
  if (!bot || !chatId || !nextLesson) return false;
  const currRoom = currentLesson.room || currentLesson.classroom || 'Noma\'lum';
  const nextRoom = nextLesson.room || nextLesson.classroom || 'Noma\'lum';
  const currBld = edupageService.extractBuildingCode(currRoom);
  const nextBld = edupageService.extractBuildingCode(nextRoom);

  let buildingAlert = '';
  if (buildingChangeAlertEnabled && currBld && nextBld && currBld !== nextBld) {
    buildingAlert = `\n⚠️ <b>DIQQAT: Keyingi dars BOSHQA BINODA! (${currBld} ➔ ${nextBld})</b>`;
  }

  const nextType = edupageService.normalizeLessonType(nextLesson);
  const typeLabel = nextType === 'practice' ? '✍️ Amaliyot' : (nextType === 'lecture' ? "📖 Ma'ruza" : (nextType === 'lab' ? '🔬 Laboratoriya' : '📘 Dars'));

  const text =
    `🔔 <b>5 daqiqadan so‘ng ${currentLesson.period}-para tugaydi!</b>\n\n` +
    `👉 <b>Keyingi dars (${nextLesson.period}-para • ${nextLesson.startTime}):</b>\n` +
    `📘 <b>${escapeHtml(nextLesson.subject)}</b> (${typeLabel})\n` +
    `📍 <b>Xona:</b> <code>${escapeHtml(nextRoom)}</code>${buildingAlert}\n` +
    (nextLesson.teacher ? `👨‍🏫 <b>O‘qituvchi:</b> ${escapeHtml(nextLesson.teacher)}` : '');

  try {
    await bot.telegram.sendMessage(chatId, text, { parse_mode: 'HTML' });
    return true;
  } catch (err) {
    await handleDispatcherSendError(err, chatId, options, 'sendPreEndBellAlert');
    return false;
  }
}

/**
 * Indexes subscribers by normalized group name once per scheduler tick (PERF-006).
 * @param {Array<object>} subscribers
 * @returns {Map<string, Array<object>>}
 */
function indexSubscribersByGroup(subscribers) {
  const byGroup = new Map();
  if (!Array.isArray(subscribers)) return byGroup;
  for (const sub of subscribers) {
    if (!sub || !sub.group_name) continue;
    const norm = normalizeGroupName(sub.group_name);
    if (!norm) continue;
    let bucket = byGroup.get(norm);
    if (!bucket) {
      bucket = [];
      byGroup.set(norm, bucket);
    }
    bucket.push(sub);
  }
  return byGroup;
}

async function resolveNoteRecipients(note, subscribers, subscribersByGroup = null) {
  const db = getDbService();
  let recipients = [Number(note.creator_id)];

  if (note.is_group_shared && note.group_name) {
    const targetNorm = normalizeGroupName(note.group_name);
    const groupSubs = subscribersByGroup instanceof Map
      ? (subscribersByGroup.get(targetNorm) || [])
      : (subscribers || []).filter(u => normalizeGroupName(u.group_name) === targetNorm);
    const fromSubs = groupSubs.map(u => Number(u.telegram_id));
    let fromDb = [];
    if (fromSubs.length === 0) {
      const groupUsers = await db.getUsersByClassName(note.group_name).catch(() => []);
      fromDb = (groupUsers || []).map(u => Number(u.telegram_id)).filter(Boolean);
    }
    recipients = Array.from(new Set([...fromDb, ...fromSubs, Number(note.creator_id)]));
  }
  return recipients;
}

async function deliverNoteReminder(bot, note, subscribers, titleHeader, precomputedRecipients = null, options = {}) {
  const summary = { total: 0, delivered: 0, blocked: 0, failed: 0, skippedAlreadySent: 0 };
  if (!bot || !note) return summary;
  const { jobId, isUserSentInJob, markUserSentInJob } = options || {};
  const recipients = Array.isArray(precomputedRecipients) && precomputedRecipients.length > 0
    ? precomputedRecipients
    : await resolveNoteRecipients(note, subscribers);
  summary.total = recipients.length;

  const safeTitle = `${titleHeader}\n\n` +
    `📘 <b>Fan:</b> ${escapeHtml(note.subject_name)}\n` +
    `📝 <b>Topshiriq:</b>\n<i>${escapeHtml(note.note_text || '')}</i>`;

  const { getNoteActionsKeyboard } = require('../keyboards/keyboards');

  for (const targetId of recipients) {
    if (jobId && typeof isUserSentInJob === 'function') {
      if (await isUserSentInJob(jobId, targetId)) {
        summary.skippedAlreadySent++;
        continue;
      }
    }

    const isOwner = String(targetId) === String(note.creator_id);
    const replyMarkup = isOwner ? getNoteActionsKeyboard(note.id)?.reply_markup : undefined;

    try {
      if (note.media_type === 'photo' && note.media_file_id) {
        await bot.telegram.sendPhoto(targetId, note.media_file_id, {
          caption: truncateText(safeTitle, 1024),
          parse_mode: 'HTML',
          reply_markup: replyMarkup,
        });
      } else if (note.media_type === 'document' && note.media_file_id) {
        await bot.telegram.sendDocument(targetId, note.media_file_id, {
          caption: truncateText(safeTitle, 1024),
          parse_mode: 'HTML',
          reply_markup: replyMarkup,
        });
      } else if (note.media_type === 'voice' && note.media_file_id) {
        await bot.telegram.sendVoice(targetId, note.media_file_id, {
          caption: truncateText(safeTitle, 1024),
          parse_mode: 'HTML',
          reply_markup: replyMarkup,
        });
      } else {
        await bot.telegram.sendMessage(targetId, truncateText(safeTitle, 4000), {
          parse_mode: 'HTML',
          reply_markup: replyMarkup,
        });
      }
      if (jobId && typeof markUserSentInJob === 'function') {
        await markUserSentInJob(jobId, targetId);
      }
      summary.delivered++;
      await new Promise(r => setTimeout(r, 40));
    } catch (sendErr) {
      const outcome = await handleDispatcherSendError(sendErr, targetId, options, 'deliverNoteReminder');
      if (outcome === 'blocked') {
        summary.blocked++;
        if (jobId && typeof markUserSentInJob === 'function') {
          await markUserSentInJob(jobId, targetId);
        }
      } else {
        summary.failed++;
      }
    }
  }
  return summary;
}

let isIntervalTickRunning = false;

async function runSmartScheduleIntervalTick(bot, options = {}) {
  if (isIntervalTickRunning) return;
  isIntervalTickRunning = true;

  const cronRedis = getRedisClient();
  const cronLock = await acquireDistributedLock(cronRedis, 'cron:smart_schedule_tick', 45000);
  if (!cronLock.acquired) {
    isIntervalTickRunning = false;
    logger.debug('runSmartScheduleIntervalTick skipped: another instance holds distributed cron lock');
    return;
  }

  try {
    const db = getDbService();
    const redis = cronRedis;
    const { broadcastQueue, ensureQueueResumed } = require('../jobs/queues');
    const useQueue = Boolean(
      broadcastQueue &&
      !broadcastQueue.isDummy &&
      typeof broadcastQueue.addBulk === 'function' &&
      process.env.REDIS_URL &&
      redis &&
      !redis.isDummy
    );
    const queuedJobs = [];
    const queuedJobLockKeys = [];
    const enqueueJobWithLock = (job, lockKey) => {
      queuedJobs.push(job);
      queuedJobLockKeys.push(lockKey || null);
    };

    const nowTashkent = options?.nowOverride
      ? edupageService.getTashkentNow(options.nowOverride)
      : edupageService.getTashkentNow();
    const dayOfWeek = (nowTashkent.getDay() + 6) % 7;
    const nowHours = nowTashkent.getHours();
    const nowMins = nowTashkent.getMinutes();
    const currentMinFromMidnight = nowHours * 60 + nowMins;
    const currentHHMM = `${String(nowHours).padStart(2, '0')}:${String(nowMins).padStart(2, '0')}`;
    const isTimeInWindow = (targetHHMM, windowMinutes = 10) => {
      if (!targetHHMM) return false;
      const [th, tm] = targetHHMM.split(':').map(Number);
      const targetMin = (th || 0) * 60 + (tm || 0);
      return currentMinFromMidnight >= targetMin && currentMinFromMidnight < targetMin + windowMinutes;
    };

    const yyyy = nowTashkent.getFullYear();
    const mm = String(nowTashkent.getMonth() + 1).padStart(2, '0');
    const dd = String(nowTashkent.getDate()).padStart(2, '0');
    const todayIso = `${yyyy}-${mm}-${dd}`;

    const tomorrowDate = new Date(nowTashkent.getTime() + 86400000);
    const tomorrowDayOfWeek = (tomorrowDate.getDay() + 6) % 7;
    const tomorrowIso = `${tomorrowDate.getFullYear()}-${String(tomorrowDate.getMonth() + 1).padStart(2, '0')}-${String(tomorrowDate.getDate()).padStart(2, '0')}`;

    let todayStatus = null;
    let tomorrowStatus = null;
    let nextStudyDayAfterToday = null;
    let nextStudyDayAfterTomorrow = null;
    try {
      todayStatus = await holidayService.getDateStatus(todayIso);
      tomorrowStatus = await holidayService.getDateStatus(tomorrowIso);
      if (todayStatus && todayStatus.isDayOff && !todayStatus.isSunday) {
        nextStudyDayAfterToday = holidayService.getNextStudyDay(todayIso);
      }
      if (tomorrowStatus && tomorrowStatus.isDayOff && !tomorrowStatus.isSunday) {
        nextStudyDayAfterTomorrow = holidayService.getNextStudyDay(tomorrowIso);
      }
    } catch (holErr) {
      logger.warn('Holiday status lookup failed in dispatcher', { error: holErr.message });
      errorReporter.report(holErr, { source: 'smartScheduleDispatcher.holidays', featureKey: 'FEATURE_SMART_HOLIDAYS' }).catch(() => {});
    }

    const subscribers = (await db.getAllActiveScheduleSubscribers()) || [];
    const subscribersByGroup = indexSubscribersByGroup(subscribers);

    if (subscribers.length > 0) {
      if (!edupageService.getCachedIndexedDatabaseSync()) {
        await edupageService.getIndexedDatabase().catch(() => null);
        if (!edupageService.getCachedIndexedDatabaseSync()) {
          logger.warn('runSmartScheduleIntervalTick: EduPage indexed database unavailable');
        }
      }
      const todayAcademic = evaluateAcademicDayStatus(todayIso, {
        isDayOff: false,
        isWorkdayOverride: Boolean(todayStatus?.isOverriddenWorkday),
      });
      const tomorrowAcademic = evaluateAcademicDayStatus(tomorrowIso, {
        isDayOff: false,
        isWorkdayOverride: Boolean(tomorrowStatus?.isOverriddenWorkday),
      });

      const groupTodayScheduleCache = new Map();
      const getCachedTodayLessons = (groupName) => {
        if (!todayAcademic.isStudyDay && !todayStatus?.isOverriddenWorkday) return [];
        const targetDay = dayOfWeek === 6 && todayStatus?.isOverriddenWorkday ? 0 : dayOfWeek;
        if (!groupTodayScheduleCache.has(groupName)) {
          groupTodayScheduleCache.set(groupName, scheduleService.getGroupScheduleForDay(groupName, targetDay, nowTashkent));
        }
        return groupTodayScheduleCache.get(groupName);
      };

      const groupTomorrowScheduleCache = new Map();
      const getCachedTomorrowLessons = (groupName) => {
        if (!tomorrowAcademic.isStudyDay && !tomorrowStatus?.isOverriddenWorkday) return [];
        const targetDay = tomorrowDayOfWeek === 6 && tomorrowStatus?.isOverriddenWorkday ? 0 : tomorrowDayOfWeek;
        if (!groupTomorrowScheduleCache.has(groupName)) {
          groupTomorrowScheduleCache.set(groupName, scheduleService.getGroupScheduleForDay(groupName, targetDay, tomorrowDate));
        }
        return groupTomorrowScheduleCache.get(groupName);
      };

      let weatherPrefsMapCache = null;
      let sharedForecastCache = undefined;
      const getWeatherPrefsMapLazy = async () => {
        if (!weatherPrefsMapCache) {
          const weatherRepository = require('../repositories/weatherRepository');
          weatherPrefsMapCache = await weatherRepository.getAllWeatherSettingsMap();
        }
        return weatherPrefsMapCache;
      };
      const getForecastLazy = async () => {
        if (sharedForecastCache === undefined) {
          const weatherService = require('./weatherService');
          sharedForecastCache = options?.forecastOverride || (await weatherService.getTashkentForecast());
        }
        return sharedForecastCache;
      };

      for (const user of subscribers) {
        const uid = user.telegram_id;
        const groupName = user.group_name;
        if (!groupName || user.notify_mode === 'disabled' || user.schedule_notifications === false) {
          continue;
        }

        const todayLessons = getCachedTodayLessons(groupName);
        const { firstLesson } = edupageService.getFirstAndLastLessonOfDay(todayLessons);

        const holidayFeatureOn = await featureFlagService.isFeatureEnabled('FEATURE_SMART_HOLIDAYS', uid);
        const isTodayHolidayOff = Boolean(holidayFeatureOn && todayStatus && todayStatus.isDayOff && !todayStatus.isSunday);
        const isTomorrowHolidayOff = Boolean(holidayFeatureOn && tomorrowStatus && tomorrowStatus.isDayOff && !tomorrowStatus.isSunday);

        if (isTodayHolidayOff) {
          if (todayStatus.shouldSendMorningGreeting && isTimeInWindow('08:00', 15)) {
            const greetLockKey = `holiday_greet_sent:${uid}:${todayIso}`;
            if (await acquireNotificationLock(greetLockKey, 72000)) {
              const greetingHtml = holidayService.formatHolidayGreetingMessage(todayStatus, {
                groupName,
                nextStudyDay: nextStudyDayAfterToday,
              });
              if (useQueue) {
                queuedJobs.push({
                  name: 'holiday-greeting',
                  data: { userId: uid, message: greetingHtml, targetDateIso: todayIso, enqueuedAt: Date.now() },
                  opts: { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
                });
              } else {
                const sent = await sendHolidayGreetingCard(bot, uid, greetingHtml);
                if (sent) {
                  await new Promise(r => setTimeout(r, 40));
                }
              }
            }
          }
        } else if (dayOfWeek < 6 && firstLesson) {
          const pTiming = edupageService.PERIOD_TIMINGS[firstLesson.period];
          const startStr = firstLesson.startTime || (pTiming ? pTiming.start : '08:00');
          const [sh, sm] = startStr.split(':').map(Number);
          const firstStartMin = (sh || 0) * 60 + (sm || 0);

          let shouldSendBriefing = false;
          let briefingReason = '';

          if (user.notify_mode === 'shift_aware') {
            if (firstStartMin < 13 * 60 && isTimeInWindow('07:00')) {
              shouldSendBriefing = true;
              briefingReason = '☀️ <b>Bugungi dars jadvalingiz (Ertalabki smena):</b>';
            } else if (firstStartMin >= 13 * 60 && isTimeInWindow('11:30')) {
              shouldSendBriefing = true;
              briefingReason = `🌤 <b>Bugungi dars jadvalingiz (2-smena, ${firstLesson.startTime} da boshlanadi):</b>`;
            }
          } else if (user.notify_mode === 'offset_before_first') {
            const offset = Number(user.offset_minutes) || 60;
            const targetMin = firstStartMin - offset;
            if (currentMinFromMidnight === targetMin || (currentMinFromMidnight >= targetMin && currentMinFromMidnight < targetMin + 10)) {
              shouldSendBriefing = true;
              briefingReason = `⏰ <b>Birinchi darsingiz boshlanishiga ${offset} daqiqa qoldi (${firstLesson.startTime}):</b>`;
            }
          } else if (user.notify_mode === 'custom_time') {
            if (user.custom_morning_time && isTimeInWindow(user.custom_morning_time) && currentMinFromMidnight < 18 * 60) {
              shouldSendBriefing = true;
              briefingReason = `🎯 <b>Belgilangan vaqtdagi dars jadvali (${currentHHMM}):</b>`;
            }
          } else if (user.notify_mode === 'standard_both') {
            if (isTimeInWindow('07:30')) {
              shouldSendBriefing = true;
              briefingReason = '☀️ <b>Bugungi dars jadvalingiz:</b>';
            }
          }

          if (shouldSendBriefing) {
            if (holidayFeatureOn && todayStatus && todayStatus.isObservance) {
              briefingReason = `${holidayService.formatObservanceBanner(todayStatus)}\n\n${briefingReason}`;
            }

            let weatherFooterHtml = null;
            let weatherDetailsButton = false;
            try {
              if (!edupageService.isDayRemoteOnly(todayLessons)) {
                const weatherOn = await featureFlagService.isFeatureEnabled('FEATURE_SMART_WEATHER', uid);
                const mergeOn = weatherOn && await featureFlagService.isFeatureEnabled('FEATURE_WEATHER_SCHEDULE_MERGE', uid);
                if (mergeOn) {
                  const weatherRepository = require('../repositories/weatherRepository');
                  const weatherService = require('./weatherService');
                  const weatherAlertDispatcher = require('./weatherAlertDispatcher');
                  const wPrefsMap = await getWeatherPrefsMapLazy();
                  const wPrefs = wPrefsMap.get(Number(uid)) || weatherRepository.DEFAULT_WEATHER_SETTINGS;

                  if (wPrefs.weather_enabled !== false && wPrefs.pre_class_enabled !== false && wPrefs.pre_class_mode !== 'disabled') {
                    const physicalLessons = edupageService.getPhysicalLessonsOfDay(todayLessons);
                    const commuteLessons = physicalLessons.length > 0 ? physicalLessons : todayLessons;
                    const { firstLesson: wFirst, lastLesson: wLast, isAfternoonShift: wAfternoon } =
                      edupageService.getFirstAndLastLessonOfDay(commuteLessons);

                    if (wFirst && wLast) {
                      const wpStart = edupageService.PERIOD_TIMINGS[wFirst.period];
                      const wpEnd = edupageService.PERIOD_TIMINGS[wLast.period];
                      const arrivalMin = timeToMinutes(wFirst.startTime || (wpStart ? wpStart.start : '08:00'));
                      const dismissalMin = timeToMinutes(wLast.endTime || (wpEnd ? wpEnd.end : '12:20'));

                      if (arrivalMin >= 0 && dismissalMin >= 0) {
                        const { targetPreMin } = weatherAlertDispatcher.computePreClassWeatherTargetMin(wPrefs, {
                          arrivalMin,
                          isAfternoonShift: wAfternoon,
                        });
                        if (weatherAlertDispatcher.isWeatherCoincidingWithBriefing(currentMinFromMidnight, targetPreMin)) {
                          const forecast = await getForecastLazy();
                          if (forecast) {
                            const analysis = weatherService.analyzeCommuteWeather(forecast, {
                              dateIso: todayIso,
                              arrivalMin,
                              dismissalMin,
                              nowMin: currentMinFromMidnight,
                              tempDropThresholdC: wPrefs.temp_drop_threshold_c,
                            });
                            weatherFooterHtml = weatherService.formatCompactWeatherFooter(analysis, {
                              firstLesson: wFirst,
                              lastLesson: wLast,
                              clothingTipsEnabled: wPrefs.clothing_tips_enabled !== false,
                            });
                            weatherDetailsButton = Boolean(weatherFooterHtml);
                          }
                        }
                      }
                    }
                  }
                }
              }
            } catch (mergeErr) {
              logger.warn('Weather-schedule merge failed, falling back to timetable only', { userId: uid, error: mergeErr.message });
              errorReporter.report(mergeErr, { source: 'smartScheduleDispatcher.weatherMerge', featureKey: 'FEATURE_WEATHER_SCHEDULE_MERGE' }).catch(() => {});
              weatherFooterHtml = null;
              weatherDetailsButton = false;
            }

            const lockKey = `sched_sent:${uid}:${todayIso}:morning`;
            if (await acquireNotificationLock(lockKey, 64800)) {
              if (weatherFooterHtml) {
                const weatherAlertDispatcher = require('./weatherAlertDispatcher');
                const preLockKey = `weather_pre:${uid}:${todayIso}`;
                const acquiredPreLock = await weatherAlertDispatcher.acquireWeatherLock(preLockKey, 64800);
                if (!acquiredPreLock) {
                  weatherFooterHtml = null;
                  weatherDetailsButton = false;
                }
              }

              if (useQueue) {
                queuedJobs.push({
                  name: 'smart-briefing',
                  data: {
                    userId: uid,
                    groupName,
                    dayOfWeek,
                    targetDateIso: todayIso,
                    enqueuedAt: Date.now(),
                    reasonHeader: briefingReason,
                    ...(weatherFooterHtml ? { weatherFooterHtml, weatherDetailsButton } : {}),
                  },
                  opts: { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
                });
              } else {
                const sent = await sendDailyBriefingCard(bot, uid, groupName, dayOfWeek, briefingReason, {
                  weatherFooterHtml,
                  weatherDetailsButton,
                });
                if (sent) {
                  await new Promise(r => setTimeout(r, 40));
                }
              }
            }
          }
        }

        if (isTomorrowHolidayOff) {
          const inEveningWindow = user.notify_mode === 'custom_time'
            ? (user.custom_evening_time && isTimeInWindow(user.custom_evening_time) && currentMinFromMidnight >= 18 * 60)
            : ((user.notify_mode === 'standard_both' || user.notify_mode === 'shift_aware') && isTimeInWindow('20:00'));

          if (inEveningWindow && tomorrowStatus.shouldSendEveningNotice) {
            const eveLockKey = `holiday_eve_sent:${uid}:${tomorrowIso}`;
            if (await acquireNotificationLock(eveLockKey, 64800)) {
              const eveHtml = holidayService.formatEveningHolidayNotice(tomorrowStatus, {
                groupName,
                nextStudyDay: nextStudyDayAfterTomorrow,
              });
              if (useQueue) {
                queuedJobs.push({
                  name: 'holiday-greeting',
                  data: { userId: uid, message: eveHtml, targetDateIso: tomorrowIso, enqueuedAt: Date.now() },
                  opts: { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
                });
              } else {
                const sent = await sendHolidayGreetingCard(bot, uid, eveHtml);
                if (sent) {
                  await new Promise(r => setTimeout(r, 40));
                }
              }
            }
          }
        } else if (tomorrowDayOfWeek < 6) {
          let shouldSendEvening = false;
          let eveningReason = '';

          if (user.notify_mode === 'custom_time') {
            if (user.custom_evening_time && isTimeInWindow(user.custom_evening_time) && currentMinFromMidnight >= 18 * 60) {
              shouldSendEvening = true;
              eveningReason = `🌙 <b>Ertangi dars jadvali (${currentHHMM}):</b>`;
            }
          } else if (user.notify_mode === 'standard_both' || user.notify_mode === 'shift_aware') {
            if (isTimeInWindow('20:00')) {
              shouldSendEvening = true;
              eveningReason = '🌙 <b>Ertangi kun dars jadvali:</b>';
            }
          }

          if (shouldSendEvening) {
            const tomorrowLessons = getCachedTomorrowLessons(groupName);
            if (tomorrowLessons && tomorrowLessons.length > 0) {
              const lockKey = `sched_sent:${uid}:${todayIso}:evening`;
              if (await acquireNotificationLock(lockKey, 64800)) {
                if (useQueue) {
                  queuedJobs.push({
                    name: 'smart-briefing',
                    data: {
                      userId: uid,
                      groupName,
                      dayOfWeek: tomorrowDayOfWeek,
                      targetDateIso: tomorrowIso,
                      enqueuedAt: Date.now(),
                      reasonHeader: eveningReason,
                    },
                    opts: { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
                  });
                } else {
                  const sent = await sendDailyBriefingCard(bot, uid, groupName, tomorrowDayOfWeek, eveningReason);
                  if (sent) {
                    await new Promise(r => setTimeout(r, 40));
                  }
                }
              }
            }
          }
        }

        if (!isTodayHolidayOff && dayOfWeek < 6 && user.pre_class_5min_bell !== false && todayLessons && todayLessons.length >= 2 && !edupageService.isDayRemoteOnly(todayLessons)) {
          const lessonsByPeriod = new Map();
          for (const l of todayLessons) {
            if (!l || !l.period) continue;
            if (!lessonsByPeriod.has(l.period)) {
              lessonsByPeriod.set(l.period, []);
            }
            lessonsByPeriod.get(l.period).push(l);
          }

          const sortedPeriods = Array.from(lessonsByPeriod.keys()).sort((a, b) => a - b);
          for (let idx = 0; idx < sortedPeriods.length; idx++) {
            const p = sortedPeriods[idx];
            const nextPeriod = p + 1;
            if (!lessonsByPeriod.has(nextPeriod)) continue;

            const pTiming = edupageService.PERIOD_TIMINGS[p];
            const bellMinute = pTiming ? pTiming.bell5MinBeforeEnd : null;

            if (bellMinute && (currentMinFromMidnight === bellMinute || (bellMinute >= currentMinFromMidnight && bellMinute < currentMinFromMidnight + 5))) {
              const currLessons = lessonsByPeriod.get(p);
              const nextLessons = lessonsByPeriod.get(nextPeriod);
              const curr = currLessons[0];
              const next = nextLessons[0];

              if (edupageService.isLessonRemote(next)) {
                continue;
              }

              if (edupageService.isSameDoublePair(curr, next)) {
                continue;
              }

              const lockKey = `bell_5m:${uid}:${todayIso}:${p}`;
              if (await acquireNotificationLock(lockKey, 36000)) {
                if (useQueue) {
                  queuedJobs.push({
                    name: 'pre-end-bell',
                    data: {
                      userId: uid,
                      currentLesson: curr,
                      nextLesson: next,
                      targetDateIso: todayIso,
                      enqueuedAt: Date.now(),
                      buildingChangeAlertEnabled: user.building_change_alert !== false,
                    },
                    opts: { attempts: 3, backoff: { type: 'exponential', delay: 1000 } },
                  });
                } else {
                  const sent = await sendPreEndBellAlert(bot, uid, curr, next, user.building_change_alert !== false);
                  if (sent) {
                    await new Promise(r => setTimeout(r, 40));
                  }
                }
              }
            }
          }
        }
      }
    }

    if (dayOfWeek < 6 && currentMinFromMidnight >= 7 * 60 + 30 && currentMinFromMidnight <= 20 * 60 + 30) {
      const todayNotes = await db.getDueNotesForLesson(null, null, todayIso);
      for (const note of todayNotes) {
        if (note.status !== 'pending' && note.status !== 'notified_evening' && note.status !== 'snoozed') continue;
        if (note.notified_before_class_at) continue;
        if (todayStatus && todayStatus.isDayOff && !todayStatus.isSunday) {
          if (await featureFlagService.isFeatureEnabled('FEATURE_SMART_HOLIDAYS', note.creator_id)) {
            continue;
          }
        }

        const pTiming = edupageService.PERIOD_TIMINGS[note.target_period];
        const startStr = note.target_start_time || (pTiming ? pTiming.start : '08:00');
        const [sh, sm] = startStr.split(':').map(Number);
        const startMin = (sh || 0) * 60 + (sm || 0);

        if (currentMinFromMidnight === startMin - 20 || (currentMinFromMidnight >= startMin - 20 && currentMinFromMidnight < startMin - 15)) {
          const lockKey = `note_rem:${note.id}:${note.target_date || todayIso}:${note.target_period || 0}:pre20m`;
          if (await acquireNotificationLock(lockKey, 36000)) {
            const titleHeader = `⏰ <b>Dars boshlanishiga 20 daqiqa qoldi! (${startStr})</b>`;
            if (useQueue) {
              const recipients = await resolveNoteRecipients(note, subscribers, subscribersByGroup);
              enqueueJobWithLock({
                name: 'note-reminder',
                data: {
                  note,
                  recipients,
                  titleHeader,
                  targetDateIso: note.target_date || todayIso,
                  targetStatus: 'notified_before_class',
                  enqueuedAt: Date.now(),
                },
                opts: { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
              }, lockKey);
            } else {
              const outcome = await deliverNoteReminder(bot, note, subscribers, titleHeader);
              if (outcome && (outcome.delivered > 0 || (outcome.total > 0 && outcome.blocked === outcome.total))) {
                await db.updateNoteStatus(note.id, null, 'notified_before_class');
              }
            }
          }
        }
      }
    }

    if (isTimeInWindow('20:30')) {
      const tomorrowNotes = await db.getDueNotesForLesson(null, null, tomorrowIso);
      for (const note of tomorrowNotes) {
        if (note.status === 'completed' || note.status === 'cancelled') continue;
        if (tomorrowStatus && tomorrowStatus.isDayOff && !tomorrowStatus.isSunday) {
          if (await featureFlagService.isFeatureEnabled('FEATURE_SMART_HOLIDAYS', note.creator_id)) {
            continue;
          }
        }
        const lockKey = `note_rem:${note.id}:${note.target_date || tomorrowIso}:${note.target_period || 0}:evening`;
        const titleHeader = `🌙 <b>Ertangi dars uchun belgilangan topshiriq:</b>\n` +
          `📅 <i>${note.target_period}-para (${note.target_start_time || '08:00'})</i>`;
        if (useQueue) {
          if (await acquireNotificationLock(lockKey, 43200)) {
            const recipients = await resolveNoteRecipients(note, subscribers, subscribersByGroup);
            const targetDateIso = note.target_date || tomorrowIso;
            const safeJobId = `note_${note.id}_${targetDateIso}_${note.target_period || 0}_evening`.replace(/[^a-zA-Z0-9_-]/g, '_');
            // QUE-02: Status is updated ONLY inside workers.js AFTER deliverNoteReminder confirms delivery
            enqueueJobWithLock({
              name: 'note-reminder',
              data: {
                note,
                recipients,
                titleHeader,
                targetDateIso,
                targetStatus: 'notified_evening',
                enqueuedAt: Date.now(),
              },
              opts: { jobId: safeJobId, attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
            }, lockKey);
          }
        } else if (await acquireNotificationLock(lockKey, 43200)) {
          const outcome = await deliverNoteReminder(bot, note, subscribers, titleHeader);
          if (outcome && (outcome.delivered > 0 || (outcome.total > 0 && outcome.blocked === outcome.total))) {
            await db.updateNoteStatus(note.id, null, 'notified_evening');
          }
        }
      }
    }

    if (useQueue && queuedJobs.length > 0) {
      await ensureQueueResumed(broadcastQueue, 'broadcastQueue');
      for (let i = 0; i < queuedJobs.length; i += 100) {
        try {
          await broadcastQueue.addBulk(queuedJobs.slice(i, i + 100));
        } catch (enqueueErr) {
          // QUE-01: Release locks for uncommitted batches so next tick retries safely
          await releaseNotificationLocks(queuedJobLockKeys.slice(i)).catch(() => {});
          throw enqueueErr;
        }
      }
      logger.info('Smart schedule interval tick enqueued jobs via BullMQ', { count: queuedJobs.length });
    }
  } catch (err) {
    logger.error('runSmartScheduleIntervalTick error:', { error: err.message });
  } finally {
    await releaseDistributedLock(cronRedis, cronLock).catch(() => {});
    isIntervalTickRunning = false;
  }
}

module.exports = {
  runSmartScheduleIntervalTick,
  runSmartScheduleMinuteTick: runSmartScheduleIntervalTick,
  sendDailyBriefingCard,
  sendHolidayGreetingCard,
  sendPreEndBellAlert,
  deliverNoteReminder,
  resolveNoteRecipients,
  indexSubscribersByGroup,
  acquireNotificationLock,
  releaseNotificationLocks,
};
