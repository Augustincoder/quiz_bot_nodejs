'use strict';

const { Worker } = require('bullmq');
const redisConnection = require('../services/redisService');
const { escapeHtml, truncateText, sanitizeUtf8 } = require('../core/utils');
const logger = require('../core/logger');
const dbService = require('../services/dbService');
const { classifyTelegramBlockError } = require('../core/telegramResilience');
const broadcastProgressService = require('../services/broadcastProgressService');
const { JOB_MAX_AGE_MS, isJobStale, evaluateJobFreshness } = require('./jobFreshness');

// Two-phase delivery ledger + idempotency tracking for BullMQ at-least-once jobs (Bug 52).
// Pre-send claim uses NX lock; confirmation sets permanent 24h ledger state ('sent').
// Release on pre-send transient error allows BullMQ retry while protecting concurrent duplicate execution.
async function claimDeliverySlot(jobId, userId) {
  if (!jobId || !userId) return { claimed: true, state: 'untracked' };
  try {
    const sentSetKey = `bullmq:job_sent:${jobId}`;
    if (typeof redisConnection.sismember === 'function') {
      if ((await redisConnection.sismember(sentSetKey, String(userId))) === 1) {
        return { claimed: false, state: 'sent' };
      }
    } else if (typeof redisConnection.smembers === 'function') {
      const mem = await redisConnection.smembers(sentSetKey);
      if (Array.isArray(mem) && mem.includes(String(userId))) {
        return { claimed: false, state: 'sent' };
      }
    }

    const ledgerKey = `bullmq:ledger:${jobId}:${userId}`;
    if (typeof redisConnection.set === 'function') {
      const ok = await redisConnection.set(ledgerKey, 'claiming', 'EX', 86400, 'NX');
      if (ok !== 'OK') {
        const current = await redisConnection.get?.(ledgerKey).catch(() => null);
        return { claimed: false, state: current || 'claiming' };
      }
    }
    return { claimed: true, state: 'claiming', ledgerKey };
  } catch (err) {
    logger.warn('Failed to claim delivery ledger slot in Redis', { jobId, userId, error: err.message });
    return { claimed: true, state: 'fallback' };
  }
}

async function releaseDeliveryClaim(jobId, userId) {
  if (!jobId || !userId) return;
  try {
    const ledgerKey = `bullmq:ledger:${jobId}:${userId}`;
    const cur = await redisConnection.get?.(ledgerKey).catch(() => null);
    if (cur === 'claiming' && typeof redisConnection.del === 'function') {
      await redisConnection.del(ledgerKey);
    }
  } catch {}
}

async function isUserSentInJob(jobId, userId) {
  if (!jobId || !userId) return false;
  try {
    const ledgerKey = `bullmq:ledger:${jobId}:${userId}`;
    const ledgerVal = await redisConnection.get?.(ledgerKey).catch(() => null);
    if (ledgerVal === 'sent') return true;

    const key = `bullmq:job_sent:${jobId}`;
    if (typeof redisConnection.sismember === 'function') {
      return (await redisConnection.sismember(key, String(userId))) === 1;
    }
    const mem = await redisConnection.smembers(key);
    return Array.isArray(mem) && mem.includes(String(userId));
  } catch (err) {
    logger.warn('Failed to check job sent status in Redis', { jobId, userId, error: err.message });
    return false;
  }
}

async function markUserSentInJob(jobId, userId) {
  if (!jobId || !userId) return;
  try {
    const key = `bullmq:job_sent:${jobId}`;
    await redisConnection.sadd(key, String(userId));
    await redisConnection.expire(key, 86400); // 24-hour TTL for idempotency record
    const ledgerKey = `bullmq:ledger:${jobId}:${userId}`;
    await redisConnection.set?.(ledgerKey, 'sent', 'EX', 86400);
  } catch (err) {
    logger.warn('Failed to mark user sent in Redis', { jobId, userId, error: err.message });
  }
}

function initWorkers(bot, scheduleService) {
  if (!process.env.REDIS_URL || redisConnection.isDummy) {
    logger.info('REDIS_URL not configured. Background BullMQ queue workers will not run in standalone mode.');
    return { broadcastWorker: null, quizTimerWorker: null };
  }

  const broadcastWorkerConn = redisConnection.createWorkerConnection();
  const broadcastWorker = new Worker('broadcastQueue', async (job) => {
    const freshness = evaluateJobFreshness(job);
    if (freshness.stale) {
      logger.warn('Dropping stale BullMQ job before delivery', {
        jobId: job.id,
        name: job.name || 'legacy-schedule',
        reason: freshness.reason,
        ageSec: freshness.ageSec,
        targetDateIso: freshness.targetDateIso,
      });
      // QUE-10: Account dropped stale broadcast items in progress totals
      if (job.name === 'send-broadcast-item' && job.data?.broadcastId) {
        await broadcastProgressService.recordBroadcastOutcome(bot.telegram, job.data.broadcastId, 'failed').catch(() => {});
      }
      return;
    }

    const sendBroadcastPayload = async (uid, payload) => {
      const { message, hasMedia, sourceChatId, sourceMessageId, isAlbum, albumPayload, albumCaption } = payload;
      try {
        if (isAlbum && Array.isArray(albumPayload)) {
          await bot.telegram.sendMediaGroup(uid, albumPayload);
        } else if (hasMedia && sourceChatId && sourceMessageId) {
          await bot.telegram.copyMessage(uid, sourceChatId, sourceMessageId);
        } else {
          await bot.telegram.sendMessage(uid, message, { parse_mode: 'HTML' });
        }
      } catch (sendErr) {
        if (sendErr?.message?.includes("can't parse entities")) {
          if (isAlbum && Array.isArray(albumPayload)) {
            const fallbackAlbum = albumPayload.map((item, idx) => ({
              type: item.type,
              media: item.media,
              ...(idx === 0 && albumCaption ? { caption: albumCaption } : {}),
            }));
            await bot.telegram.sendMediaGroup(uid, fallbackAlbum);
          } else if (!hasMedia) {
            await bot.telegram.sendMessage(uid, message);
          } else {
            throw sendErr;
          }
        } else {
          throw sendErr;
        }
      }
    };

    const deliverBroadcastTarget = async (uid, payload) => {
      if (job.id) {
        const claim = await claimDeliverySlot(job.id, uid);
        if (!claim.claimed) {
          logger.info('User delivery already claimed or sent in ledger, skipping duplicate', { jobId: job.id, userId: uid, state: claim.state });
          return 'duplicate';
        }
      }
      try {
        await sendBroadcastPayload(uid, payload);
        if (job.id) await markUserSentInJob(job.id, uid);
        return 'sent';
      } catch (err) {
        const blockReason = classifyTelegramBlockError(err);
        if (blockReason) {
          logger.debug('User blocked bot during broadcast, marking blocked', { userId: uid, reason: blockReason });
          dbService.markUserBlocked(uid, true, blockReason).catch(() => {});
          if (job.id) await markUserSentInJob(job.id, uid);
          return 'blocked';
        }
        const retrySec = err?.response?.parameters?.retry_after || err?.parameters?.retry_after;
        // QUE-08: Inline retry only for short waits (<= 5s); longer waits delegate to BullMQ backoff
        if (retrySec && retrySec <= 5) {
          logger.warn(`Broadcast rate limit hit. Waiting ${retrySec}s`, { userId: uid });
          await new Promise(r => setTimeout(r, (retrySec + 1) * 1000));
          try {
            await sendBroadcastPayload(uid, payload);
            if (job.id) await markUserSentInJob(job.id, uid);
            return 'sent';
          } catch (retryErr) {
            const retryBlockReason = classifyTelegramBlockError(retryErr);
            if (retryBlockReason) {
              logger.debug('User blocked bot during broadcast retry, marking blocked', { userId: uid, reason: retryBlockReason });
              dbService.markUserBlocked(uid, true, retryBlockReason).catch(() => {});
              if (job.id) await markUserSentInJob(job.id, uid);
              return 'blocked';
            } else {
              if (job.id) await releaseDeliveryClaim(job.id, uid);
              logger.error('Broadcast retry failed after backoff, re-throwing for BullMQ', { userId: uid, error: retryErr.message });
              throw retryErr;
            }
          }
        } else {
          if (job.id) await releaseDeliveryClaim(job.id, uid);
          if (retrySec && err && typeof err === 'object') err.retryAfterMs = retrySec * 1000;
          logger.error('Broadcast failed for user, throwing for BullMQ retry', { userId: uid, error: err.message });
          throw err;
        }
      }
    };

    if (job.name === 'send-broadcast-item') {
      const uid = job.data?.targetUserId || job.data?.userId;
      if (!uid) return;
      const broadcastId = job.data?.broadcastId;
      try {
        const outcome = await deliverBroadcastTarget(uid, job.data);
        if (broadcastId && (outcome === 'sent' || outcome === 'blocked')) {
          await broadcastProgressService.recordBroadcastOutcome(bot.telegram, broadcastId, outcome).catch(() => {});
        }
      } catch (err) {
        const maxAttempts = Number(job.opts?.attempts) || 1;
        const isFinalAttempt = (Number(job.attemptsMade) || 0) + 1 >= maxAttempts;
        if (broadcastId && isFinalAttempt) {
          await broadcastProgressService.recordBroadcastOutcome(bot.telegram, broadcastId, 'failed').catch(() => {});
        }
        throw err;
      }
      return;
    }

    if (job.name === 'schedule-change-alert') {
      const { userId, message, users, recipients } = job.data;
      const safeMessage = sanitizeUtf8(message);
      const targetUsers = Array.isArray(users)
        ? users
        : Array.isArray(recipients)
          ? recipients
          : userId ? [userId] : [];

      for (const target of targetUsers) {
        const uid = typeof target === 'object' ? (target.id || target.telegram_id || target.userId) : target;
        if (!uid) continue;

        if (job.id && await isUserSentInJob(job.id, uid)) {
          logger.info('User already received alert in previous attempt of this job, skipping duplicate send', { jobId: job.id, userId: uid });
          continue;
        }

        try {
          await bot.telegram.sendMessage(uid, safeMessage, { parse_mode: 'HTML' });
          if (job.id) await markUserSentInJob(job.id, uid);
        } catch (err) {
          const blockReason = classifyTelegramBlockError(err);
          if (blockReason) {
            logger.debug('User blocked bot or deactivated during alert, marking blocked', { userId: uid, reason: blockReason });
            dbService.markUserBlocked(uid, true, blockReason).catch(() => {});
            if (job.id) await markUserSentInJob(job.id, uid);
            continue; // Terminal state, continue to next user without failing whole batch
          }
          const retrySec = err?.response?.parameters?.retry_after || err?.parameters?.retry_after;
          if (retrySec && retrySec <= 30) {
            logger.warn(`Alert rate limit hit. Waiting ${retrySec}s`, { userId: uid });
            await new Promise(r => setTimeout(r, (retrySec + 1) * 1000));
            try {
              await bot.telegram.sendMessage(uid, safeMessage, { parse_mode: 'HTML' });
              if (job.id) await markUserSentInJob(job.id, uid);
            } catch (retryErr) {
              const retryBlockReason = classifyTelegramBlockError(retryErr);
              if (retryBlockReason) {
                logger.debug('User blocked bot during rate limit retry, marking blocked', { userId: uid, reason: retryBlockReason });
                dbService.markUserBlocked(uid, true, retryBlockReason).catch(() => {});
                if (job.id) await markUserSentInJob(job.id, uid);
              } else {
                logger.error('Alert retry failed after backoff, re-throwing for BullMQ', { userId: uid, error: retryErr.message });
                throw retryErr;
              }
            }
          } else {
            logger.error('Alert sending failed, flagging job for BullMQ retry', { userId: uid, error: err.message });
            throw err; // Allow BullMQ attempts and backoff to retry remaining users
          }
        }
      }
      return;
    }

    if (job.name === 'holiday-greeting') {
      const { userId, message } = job.data || {};
      if (!userId || !message) return;
      if (job.id && await isUserSentInJob(job.id, userId)) return;
      const scheduleWatcher = require('../services/scheduleWatcherService');
      const ok = await scheduleWatcher.sendHolidayGreetingCard(bot, userId, message, { throwOnTransient: true });
      if (job.id && ok !== false) await markUserSentInJob(job.id, userId);
      return;
    }

    if (job.name === 'weather-alert') {
      const { userId, message, widgetPayload } = job.data || {};
      if (!userId || !message) return;
      if (job.id && await isUserSentInJob(job.id, userId)) return;
      const weatherAlertDispatcher = require('../services/weatherAlertDispatcher');
      const ok = await weatherAlertDispatcher.sendWeatherAlertMessage(bot, userId, message, { throwOnTransient: true, widgetPayload });
      if (job.id && ok !== false) await markUserSentInJob(job.id, userId);
      return;
    }

    if (job.name === 'smart-briefing') {
      const { userId, groupName, dayOfWeek, reasonHeader, weatherFooterHtml, weatherDetailsButton } = job.data || {};
      if (!userId || !groupName) return;
      if (job.id && await isUserSentInJob(job.id, userId)) return;
      const scheduleWatcher = require('../services/scheduleWatcherService');
      const ok = await scheduleWatcher.sendDailyBriefingCard(bot, userId, groupName, dayOfWeek, reasonHeader, {
        throwOnTransient: true,
        weatherFooterHtml,
        weatherDetailsButton,
      });
      if (job.id && ok !== false) await markUserSentInJob(job.id, userId);
      return;
    }

    if (job.name === 'pre-end-bell') {
      const { userId, currentLesson, nextLesson, buildingChangeAlertEnabled } = job.data || {};
      if (!userId || !nextLesson) return;
      if (job.id && await isUserSentInJob(job.id, userId)) return;
      const scheduleWatcher = require('../services/scheduleWatcherService');
      const ok = await scheduleWatcher.sendPreEndBellAlert(bot, userId, currentLesson, nextLesson, buildingChangeAlertEnabled !== false, { throwOnTransient: true });
      if (job.id && ok !== false) await markUserSentInJob(job.id, userId);
      return;
    }

    if (job.name === 'note-reminder') {
      const { note, recipients, titleHeader, targetStatus } = job.data || {};
      if (!note) return;
      const scheduleWatcher = require('../services/scheduleWatcherService');
      const outcome = await scheduleWatcher.deliverNoteReminder(bot, note, [], titleHeader, recipients, {
        jobId: job.id,
        isUserSentInJob,
        markUserSentInJob,
        throwOnTransient: true,
      });
      // QUE-02: Update note status ONLY after delivery confirmation
      if (targetStatus && outcome && (
        outcome.delivered > 0 ||
        outcome.skippedAlreadySent > 0 ||
        (outcome.total > 0 && outcome.blocked === outcome.total)
      )) {
        const dbService = require('../services/dbService');
        await dbService.updateNoteStatus(note.id, null, targetStatus).catch(() => {});
      }
      return;
    }

    if (job.name === 'batch-broadcast' || Array.isArray(job.data.users) || Array.isArray(job.data.recipients)) {
      const targetUsers = Array.isArray(job.data.users)
        ? job.data.users
        : Array.isArray(job.data.recipients)
          ? job.data.recipients
          : [];

      for (let i = 0; i < targetUsers.length; i++) {
        const target = targetUsers[i];
        const uid = typeof target === 'object' ? (target.id || target.telegram_id || target.userId) : target;
        if (!uid) continue;
        await deliverBroadcastTarget(uid, job.data);
        if (i < targetUsers.length - 1) {
          await new Promise(r => setTimeout(r, 45));
        }
      }
      return;
    }

    const { userId, className, dayOfWeek, isTomorrow } = job.data;
    if (!userId || !className) {
      logger.warn('Broadcast job skipped: missing userId or className', { data: job.data });
      return;
    }

    if (job.id && await isUserSentInJob(job.id, userId)) {
      logger.info('User already received broadcast in previous attempt of this job, skipping duplicate send', { jobId: job.id, userId });
      return;
    }

    // 1. Sunday is a universal day off — never broadcast
    if (dayOfWeek === 6) {
      logger.debug('Broadcast schedule skipped: Sunday is a day off', { className, userId });
      return;
    }

    // 1b. Holiday / Admin Vacation check (if FEATURE_SMART_HOLIDAYS is enabled for user)
    try {
      const featureFlagService = require('../services/featureFlagService');
      if (await featureFlagService.isFeatureEnabled('FEATURE_SMART_HOLIDAYS', userId)) {
        const holidayService = require('../services/holidayService');
        const targetDateIso = job.data.targetDateIso || (isTomorrow
          ? holidayService.addDaysToIso(holidayService.toTashkentIsoDate(), 1)
          : holidayService.toTashkentIsoDate());
        const hStatus = await holidayService.getDateStatus(targetDateIso);
        if (hStatus.isDayOff && !hStatus.isSunday) {
          logger.debug('Broadcast schedule skipped: holiday/vacation day off', { className, userId, targetDateIso });
          return;
        }
      }
    } catch {}

    const scheduleText = await scheduleService.fetchTodaySchedule(className, dayOfWeek);

    // 2. If an error occurred while generating schedule, throw so BullMQ can retry
    if (scheduleText && (scheduleText.includes('xatolik') || scheduleText.startsWith('❌'))) {
      logger.warn('Schedule fetch error during broadcast, throwing for BullMQ retry', { className, userId });
      throw new Error(`Schedule fetch error for group ${className}: ${scheduleText}`);
    }

    // 3. If there are NO lessons scheduled for this group on this day, DO NOT send empty "dars yo'q" notification!
    const hasNoLessons = !scheduleText ||
      scheduleText.includes('Jadval topilmadi') ||
      scheduleText.includes('kiritilmagan') ||
      scheduleText.includes("darslar yo'q") ||
      scheduleText.includes("dars yo'q") ||
      scheduleText.includes("dam olish kuni") ||
      !scheduleText.includes('-para');

    if (hasNoLessons) {
      logger.debug('Broadcast schedule skipped: no lessons for group on this day', {
        className,
        dayOfWeek,
        isTomorrow,
        userId,
      });
      return;
    }
      const greeting = isTomorrow ? '🌙 <b>Xayrli tun!</b> Ertangi dars jadvalingiz:' : '🌤 <b>Xayrli tong!</b> Bugungi dars jadvalingiz:';
      let msg = `${greeting}\n\n🎓 <b>Guruh: ${escapeHtml(className)}</b>\n\n${scheduleText}`;
      if (msg.length > 4000) {
        msg = truncateText(msg, 3950);
      } else {
        msg = sanitizeUtf8(msg);
      }

      try {
        await bot.telegram.sendMessage(userId, msg, { parse_mode: 'HTML' });
        if (job.id) await markUserSentInJob(job.id, userId);
      } catch (err) {
        const blockReason = classifyTelegramBlockError(err);
        if (blockReason) {
          logger.debug('Broadcast user blocked bot or deactivated, marking blocked', { userId, reason: blockReason });
          dbService.markUserBlocked(userId, true, blockReason).catch(() => {});
          if (job.id) await markUserSentInJob(job.id, userId);
          return; // Terminal state, do not retry
        }
        const retrySec = err?.response?.parameters?.retry_after || err?.parameters?.retry_after;
        if (retrySec && retrySec <= 30) {
          logger.warn(`Broadcast rate limit hit. Waiting ${retrySec}s`, { userId });
          await new Promise(r => setTimeout(r, (retrySec + 1) * 1000));
          await bot.telegram.sendMessage(userId, msg, { parse_mode: 'HTML' });
          if (job.id) await markUserSentInJob(job.id, userId);
        } else {
          logger.error('Broadcast message sending failed, flagging for BullMQ retry', { userId, error: err.message });
          throw err; // Trigger BullMQ retry
        }
      }
  }, {
    connection: broadcastWorkerConn,
    concurrency: 10,
    limiter: { max: 25, duration: 1000 },
    lockDuration: 60000,
    maxStalledCount: 2,
  });

  const quizTimerWorkerConn = redisConnection.createWorkerConnection();
  const quizGame = require('../handlers/quizGame');
  const sessionService = require('../services/sessionService');
  const quizTimerWorker = new Worker('quizTimerQueue', async (job) => {
    if (job.data?.isMarathonWait) {
      const { chatId, attemptId, expectedBlockIdx } = job.data;
      const session = await sessionService.getActiveTest(chatId);
      if (
        session &&
        session.isMarathon &&
        session.questionState === 'PREPARING' &&
        (!attemptId || !session.attemptId || session.attemptId === attemptId) &&
        (expectedBlockIdx == null || session.currentBlockIdx === expectedBlockIdx)
      ) {
        // Q-13: Set forceStopped & explicit finishReason so next block is never prepared again
        session.forceStopped = true;
        session.finishReason = 'MARATHON_WAIT_TIMEOUT';
        await sessionService.setActiveTest(chatId, session);
        const { finishTest } = require('../handlers/coreQuiz');
        await finishTest(chatId, bot.telegram);
      }
      return;
    }
    const { chatId, expectedIdx, pollId, attemptId } = job.data;
    await quizGame.questionTimeout(chatId, expectedIdx, pollId, bot.telegram, attemptId || null);
  }, {
    connection: quizTimerWorkerConn,
    concurrency: 25,
    limiter: { max: 25, duration: 1000 },
    lockDuration: 60000,
    maxStalledCount: 2,
  });

  broadcastWorker.on('completed', job => {
    logger.debug('Broadcast job completed', { jobId: job.id });
  });
  broadcastWorker.on('failed', (job, err) => {
    logger.error('Broadcast job failed', { jobId: job?.id, error: err?.message });
  });
  broadcastWorker.on('error', err => {
    logger.error('Broadcast worker Redis error', { error: err?.message });
  });

  quizTimerWorker.on('error', err => {
    logger.error('Quiz timer worker Redis error', { error: err?.message });
  });

  logger.info('👷 BullMQ workers initialized successfully');
  return { broadcastWorker, quizTimerWorker, broadcastWorkerConn, quizTimerWorkerConn };
}

initWorkers.claimDeliverySlot = claimDeliverySlot;
initWorkers.releaseDeliveryClaim = releaseDeliveryClaim;
initWorkers.isUserSentInJob = isUserSentInJob;
initWorkers.markUserSentInJob = markUserSentInJob;
initWorkers.isJobStale = isJobStale;
initWorkers.evaluateJobFreshness = evaluateJobFreshness;
initWorkers.JOB_MAX_AGE_MS = JOB_MAX_AGE_MS;

module.exports = initWorkers;