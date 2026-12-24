'use strict';

/**
 * Smart Weather Alert Dispatcher
 *
 * Runs alongside the 5-minute Smart Schedule interval tick:
 * - Zero-API-call early exit on Sundays or when 0 users have FEATURE_SMART_WEATHER enabled
 * - Single global Open-Meteo fetch shared across all subscribers
 * - Shift-aware pre-class weather briefing (default 90 min before 1st class, or custom / shift_aware)
 * - Pre-dismissal outdoor weather & sudden temperature drop alert (default 30 min before last class ends)
 * - Holiday/vacation suppression via holidayService
 */

const logger = require('../core/logger');
const { truncateText, TTLMap, timeToMinutes } = require('../core/utils');
const { acquireDistributedLock, releaseDistributedLock } = require('../core/mutex');
const edupageService = require('./edupageService');
const scheduleService = require('./scheduleService');
const holidayService = require('./holidayService');
const weatherService = require('./weatherService');
const weatherRepository = require('../repositories/weatherRepository');
const featureFlagService = require('./featureFlagService');
const errorReporter = require('./errorReporterService');

let _dbService = null;
function getDbService() {
  if (!_dbService) {
    try {
      _dbService = require('./dbService');
    } catch {
      _dbService = { getAllActiveScheduleSubscribers: async () => [], markUserBlocked: async () => {} };
    }
  }
  return _dbService;
}

function getRedisClient() {
  if (!process.env.REDIS_URL) return null;
  try {
    const r = require('./redisService');
    if (r && !r.isDummy) return r;
  } catch {}
  return null;
}

const localWeatherDedupe = new TTLMap(60 * 60 * 1000, 5000);
let isWeatherTickRunning = false;

async function acquireWeatherLock(key, ttlSeconds = 64800) {
  const now = Date.now();
  if (localWeatherDedupe.has(key) && localWeatherDedupe.get(key) > now) {
    return false;
  }
  localWeatherDedupe.set(key, now + ttlSeconds * 1000);

  const redis = getRedisClient();
  if (redis && (redis.status === 'ready' || typeof redis.set === 'function')) {
    try {
      const res = await redis.set(key, '1', 'EX', ttlSeconds, 'NX');
      return res === 'OK';
    } catch (err) {
      logger.debug('Redis acquireWeatherLock error', { key, error: err.message });
    }
  }
  return true;
}

function clearLocalWeatherDedupe() {
  localWeatherDedupe.clear();
}

function computePreClassWeatherTargetMin(prefs, { arrivalMin, isAfternoonShift }) {
  let targetPreMin = -1;
  let timingLabel = '';

  if (prefs.pre_class_mode === 'shift_aware') {
    targetPreMin = isAfternoonShift ? 11 * 60 + 30 : 6 * 60 + 30;
    timingLabel = isAfternoonShift ? '2-smena (Avto: 11:30)' : '1-smena (Avto: 06:30)';
  } else if (prefs.pre_class_mode === 'custom_time') {
    const customStr = isAfternoonShift
      ? (prefs.custom_afternoon_time || prefs.custom_morning_time || '11:30')
      : (prefs.custom_morning_time || '06:30');
    targetPreMin = timeToMinutes(customStr);
    timingLabel = `Belgilangan vaqt (${customStr})`;
  } else {
    const offset = Number(prefs.pre_class_offset_min) || 90;
    targetPreMin = arrivalMin - offset;
    timingLabel = `1-darsdan ${offset} daqiqa oldin`;
  }

  return { targetPreMin, timingLabel };
}

function isWeatherCoincidingWithBriefing(currentMinFromMidnight, targetPreMin) {
  if (!Number.isFinite(currentMinFromMidnight) || !Number.isFinite(targetPreMin) || targetPreMin < 0) {
    return false;
  }
  return (
    (currentMinFromMidnight >= targetPreMin && currentMinFromMidnight < targetPreMin + 10) ||
    Math.abs(currentMinFromMidnight - targetPreMin) <= 5
  );
}

async function sendWeatherAlertMessage(bot, chatId, htmlMessage, options = {}) {
  if (!bot || !chatId || !htmlMessage) return false;
  try {
    const safeText = truncateText(htmlMessage, 4000);
    if (options?.widgetPayload) {
      const weatherHandler = require('../handlers/weatherHandler');
      const compactKb = { inline_keyboard: [[{ text: '⚙️ Sozlamalar', callback_data: 'weather_settings' }]] };
      await weatherHandler.sendWeatherWidgetOrFallback(
        bot.telegram,
        chatId,
        chatId,
        options.widgetPayload,
        safeText,
        compactKb,
        { isPrivate: true }
      );
      return true;
    }
    await bot.telegram.sendMessage(chatId, safeText, {
      parse_mode: 'HTML',
    });
    return true;
  } catch (err) {
    const isBlocked =
      err?.response?.error_code === 403 ||
      /blocked|deactivated|chat not found/i.test(err?.message);
    if (isBlocked) {
      getDbService().markUserBlocked(chatId, true).catch(() => {});
      return false;
    }

    const retryAfterSec = err?.response?.parameters?.retry_after || err?.parameters?.retry_after;
    if (retryAfterSec && retryAfterSec <= 30) {
      await new Promise((r) => setTimeout(r, (retryAfterSec + 1) * 1000));
    }

    if (options?.throwOnTransient || options?.throwOnTransientError) {
      throw err;
    }

    logger.warn('sendWeatherAlertMessage failed', { chatId, error: err?.message });
    return false;
  }
}

async function runWeatherIntervalTick(bot, options = {}) {
  if (isWeatherTickRunning) return;
  isWeatherTickRunning = true;

  const cronRedis = getRedisClient();
  const cronLock = await acquireDistributedLock(cronRedis, 'cron:smart_weather_tick', 45000);
  if (!cronLock.acquired) {
    isWeatherTickRunning = false;
    return;
  }

  try {
    const nowTashkent = options?.nowOverride
      ? edupageService.getTashkentNow(options.nowOverride)
      : edupageService.getTashkentNow();
    const dayOfWeek = (nowTashkent.getDay() + 6) % 7;

    // Sunday is a universal day off — zero API calls
    if (dayOfWeek === 6) {
      return;
    }

    const currentMinFromMidnight = nowTashkent.getHours() * 60 + nowTashkent.getMinutes();
    const yyyy = nowTashkent.getFullYear();
    const mm = String(nowTashkent.getMonth() + 1).padStart(2, '0');
    const dd = String(nowTashkent.getDate()).padStart(2, '0');
    const todayIso = `${yyyy}-${mm}-${dd}`;

    const db = getDbService();
    const subscribers = (await db.getAllActiveScheduleSubscribers()) || [];
    if (subscribers.length === 0) {
      return;
    }

    const prefsMap = await weatherRepository.getAllWeatherSettingsMap();
    const eligibleUsers = [];
    for (const user of subscribers) {
      const uid = user.telegram_id;
      if (!uid || !user.group_name) continue;
      if (!(await featureFlagService.isFeatureEnabled('FEATURE_SMART_WEATHER', uid))) continue;
      const prefs = prefsMap.get(Number(uid)) || weatherRepository.DEFAULT_WEATHER_SETTINGS;
      if (prefs.weather_enabled === false) continue;
      eligibleUsers.push({ user, prefs });
    }

    // Early exit: zero HTTP calls if no eligible users
    if (eligibleUsers.length === 0) {
      return;
    }

    const todayHolidayStatus = await holidayService.getDateStatus(todayIso).catch(() => null);
    const forecast = options?.forecastOverride || (await weatherService.getTashkentForecast());
    if (!forecast) return;

    const { broadcastQueue, ensureQueueResumed } = require('../jobs/queues');
    const useQueue = Boolean(
      !options?.forecastOverride &&
      broadcastQueue &&
      !broadcastQueue.isDummy &&
      typeof broadcastQueue.addBulk === 'function' &&
      process.env.REDIS_URL &&
      cronRedis &&
      !cronRedis.isDummy
    );
    const queuedJobs = [];
    const groupScheduleCache = new Map();

    const getCachedLessons = (groupName) => {
      if (!groupScheduleCache.has(groupName)) {
        groupScheduleCache.set(groupName, scheduleService.getGroupScheduleForDay(groupName, dayOfWeek, nowTashkent));
      }
      return groupScheduleCache.get(groupName);
    };

    for (const { user, prefs } of eligibleUsers) {
      const uid = user.telegram_id;
      const groupName = user.group_name;

      // Respect holiday / admin vacation days off
      if (todayHolidayStatus && todayHolidayStatus.isDayOff && !todayHolidayStatus.isSunday) {
        if (await featureFlagService.isFeatureEnabled('FEATURE_SMART_HOLIDAYS', uid)) {
          continue;
        }
      }

      const todayLessons = getCachedLessons(groupName);
      if (!todayLessons || todayLessons.length === 0) continue;

      // Smart remote suppression: distance-learning students with no physical rooms do not need commute/pre-dismissal weather alerts
      if (edupageService.isDayRemoteOnly(todayLessons)) continue;

      const physicalLessons = edupageService.getPhysicalLessonsOfDay(todayLessons);
      const commuteLessons = physicalLessons.length > 0 ? physicalLessons : todayLessons;
      const { firstLesson, lastLesson, isAfternoonShift } = edupageService.getFirstAndLastLessonOfDay(commuteLessons);
      if (!firstLesson || !lastLesson) continue;

      const pStart = edupageService.PERIOD_TIMINGS[firstLesson.period];
      const pEnd = edupageService.PERIOD_TIMINGS[lastLesson.period];
      const arrivalMin = timeToMinutes(firstLesson.startTime || (pStart ? pStart.start : '08:00'));
      const dismissalMin = timeToMinutes(lastLesson.endTime || (pEnd ? pEnd.end : '12:20'));
      if (arrivalMin < 0 || dismissalMin < 0) continue;

      // 1. Pre-Class Smart Weather Briefing
      if (prefs.pre_class_enabled !== false && prefs.pre_class_mode !== 'disabled') {
        const { targetPreMin, timingLabel } = computePreClassWeatherTargetMin(prefs, {
          arrivalMin,
          isAfternoonShift,
        });

        if (targetPreMin >= 0 && currentMinFromMidnight >= targetPreMin && currentMinFromMidnight < targetPreMin + 10) {
          const preLockKey = `weather_pre:${uid}:${todayIso}`;
          if (await acquireWeatherLock(preLockKey, 64800)) {
            const analysis = weatherService.analyzeCommuteWeather(forecast, {
              dateIso: todayIso,
              arrivalMin,
              dismissalMin,
              nowMin: currentMinFromMidnight,
              tempDropThresholdC: prefs.temp_drop_threshold_c,
            });
            const cardHtml = weatherService.formatPreClassWeatherCard(analysis, {
              groupName,
              firstLesson,
              lastLesson,
              shiftLabel: isAfternoonShift ? '2-smena' : '1-smena',
              timingLabel,
              clothingTipsEnabled: prefs.clothing_tips_enabled !== false,
            });
            const widgetOn = await featureFlagService.isFeatureEnabled('FEATURE_WEATHER_WIDGET', uid);
            const widgetPayload = widgetOn
              ? weatherService.buildWeatherWidgetPayload(forecast, analysis, {
                  mode: 'pre',
                  groupName,
                  shiftLabel: isAfternoonShift ? '2-smena' : '1-smena',
                  timingLabel,
                  firstLesson,
                  lastLesson,
                  clothingTipsEnabled: prefs.clothing_tips_enabled !== false,
                  prefs,
                })
              : null;
            if (useQueue) {
              queuedJobs.push({
                name: 'weather-alert',
                data: { userId: uid, message: cardHtml, widgetPayload, targetDateIso: todayIso, enqueuedAt: Date.now() },
                opts: { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
              });
            } else {
              const sent = await sendWeatherAlertMessage(bot, uid, cardHtml, { widgetPayload });
              if (sent) await new Promise((r) => setTimeout(r, 40));
            }
          }
        }
      }

      // 2. Pre-Dismissal Outdoor Weather & Sudden-Drop Alert
      if (prefs.pre_dismissal_enabled !== false) {
        const endOffset = Number(prefs.pre_dismissal_offset_min) || 30;
        const targetEndMin = dismissalMin - endOffset;

        if (targetEndMin >= 0 && currentMinFromMidnight >= targetEndMin && currentMinFromMidnight < targetEndMin + 10) {
          const analysis = weatherService.analyzeCommuteWeather(forecast, {
            dateIso: todayIso,
            arrivalMin,
            dismissalMin,
            nowMin: currentMinFromMidnight,
            tempDropThresholdC: prefs.temp_drop_threshold_c,
          });

          const alertsOnly = prefs.pre_dismissal_mode === 'alerts_only';
          if (!alertsOnly || analysis.hasAlertCondition) {
            const endLockKey = `weather_end:${uid}:${todayIso}`;
            if (await acquireWeatherLock(endLockKey, 64800)) {
              const minutesUntilEnd = Math.max(5, dismissalMin - currentMinFromMidnight);
              const cardHtml = weatherService.formatPreDismissalWeatherCard(analysis, {
                groupName,
                firstLesson,
                lastLesson,
                minutesUntilEnd,
                clothingTipsEnabled: prefs.clothing_tips_enabled !== false,
              });
              const widgetOn = await featureFlagService.isFeatureEnabled('FEATURE_WEATHER_WIDGET', uid);
              const widgetPayload = widgetOn
                ? weatherService.buildWeatherWidgetPayload(forecast, analysis, {
                    mode: 'end',
                    groupName,
                    shiftLabel: isAfternoonShift ? '2-smena' : '1-smena',
                    firstLesson,
                    lastLesson,
                    minutesUntilEnd,
                    clothingTipsEnabled: prefs.clothing_tips_enabled !== false,
                    prefs,
                  })
                : null;
              if (useQueue) {
                queuedJobs.push({
                  name: 'weather-alert',
                  data: { userId: uid, message: cardHtml, widgetPayload, targetDateIso: todayIso, enqueuedAt: Date.now() },
                  opts: { attempts: 3, backoff: { type: 'exponential', delay: 2000 } },
                });
              } else {
                const sent = await sendWeatherAlertMessage(bot, uid, cardHtml, { widgetPayload });
                if (sent) await new Promise((r) => setTimeout(r, 40));
              }
            }
          }
        }
      }
    }

    if (useQueue && queuedJobs.length > 0) {
      await ensureQueueResumed(broadcastQueue, 'broadcastQueue');
      for (let i = 0; i < queuedJobs.length; i += 100) {
        await broadcastQueue.addBulk(queuedJobs.slice(i, i + 100));
      }
      logger.info('Smart weather interval tick enqueued jobs via BullMQ', { count: queuedJobs.length });
    }
  } catch (err) {
    if (weatherService.isUpstreamWeatherError && weatherService.isUpstreamWeatherError(err)) {
      logger.warn('runWeatherIntervalTick skipped due to upstream weather outage', { error: err.message });
    } else {
      logger.error('runWeatherIntervalTick error', { error: err.message });
      errorReporter.report(err, { source: 'weatherAlertDispatcher', featureKey: 'FEATURE_SMART_WEATHER' }).catch(() => {});
    }
  } finally {
    await releaseDistributedLock(cronRedis, cronLock).catch(() => {});
    isWeatherTickRunning = false;
  }
}

module.exports = {
  runWeatherIntervalTick,
  sendWeatherAlertMessage,
  acquireWeatherLock,
  clearLocalWeatherDedupe,
  computePreClassWeatherTargetMin,
  isWeatherCoincidingWithBriefing,
};
