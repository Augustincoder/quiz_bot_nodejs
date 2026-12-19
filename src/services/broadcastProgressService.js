'use strict';

/**
 * Broadcast Progress Service
 *
 * Tracks live BullMQ broadcast progress (sent / blocked / failed / processed) in Redis
 * with bounded in-memory TTLMap fallback, throttles Telegram message edits (2.5s),
 * and sends a guaranteed single atomic completion report when all jobs finish.
 */

const { Markup } = require('telegraf');
const logger = require('../core/logger');
const { TTLMap, progressBar, safeCallbackData, escapeHtml } = require('../core/utils');

const RUN_TTL_SEC = 86400; // 24 hours
const EDIT_THROTTLE_MS = 2500;
const localRuns = new TTLMap(RUN_TTL_SEC * 1000, 100);

function getRedis() {
  if (!process.env.REDIS_URL) return null;
  try {
    const r = require('./redisService');
    if (r && !r.isDummy) return r;
  } catch {}
  return null;
}

function keysFor(broadcastId) {
  const prefix = `bc:run:${broadcastId}`;
  return {
    meta: `${prefix}:meta`,
    sent: `${prefix}:sent`,
    blocked: `${prefix}:blocked`,
    failed: `${prefix}:failed`,
    done: `${prefix}:done`,
    editLock: `${prefix}:edit_lock`,
    finished: `${prefix}:finished`,
  };
}

/**
 * Initializes a new broadcast tracking run.
 */
async function initBroadcastRun({ broadcastId, adminChatId, progressMessageId, total, startedAt = Date.now(), audienceLabel = null }) {
  if (!broadcastId) return null;
  const meta = {
    broadcastId: String(broadcastId),
    adminChatId,
    progressMessageId,
    total: Math.max(0, Number(total) || 0),
    startedAt: Number(startedAt) || Date.now(),
    audienceLabel: audienceLabel ? String(audienceLabel) : null,
  };

  localRuns.set(meta.broadcastId, {
    ...meta,
    sent: 0,
    blocked: 0,
    failed: 0,
    processed: 0,
    finished: false,
    lastEditAt: 0,
  });

  const redis = getRedis();
  if (redis) {
    const k = keysFor(meta.broadcastId);
    try {
      await Promise.all([
        redis.set(k.meta, JSON.stringify(meta), 'EX', RUN_TTL_SEC),
        redis.set(k.sent, '0', 'EX', RUN_TTL_SEC),
        redis.set(k.blocked, '0', 'EX', RUN_TTL_SEC),
        redis.set(k.failed, '0', 'EX', RUN_TTL_SEC),
        redis.set(k.done, '0', 'EX', RUN_TTL_SEC),
      ]);
    } catch (err) {
      logger.warn('broadcastProgressService.initBroadcastRun Redis error', { broadcastId, error: err.message });
    }
  }

  return meta;
}

/**
 * Fetches current progress snapshot for a broadcast run.
 */
async function getBroadcastSnapshot(broadcastId) {
  if (!broadcastId) return null;
  const id = String(broadcastId);
  const redis = getRedis();

  if (redis) {
    const k = keysFor(id);
    try {
      const [metaRaw, sentRaw, blockedRaw, failedRaw, doneRaw, finishedRaw] = await redis.mget([
        k.meta,
        k.sent,
        k.blocked,
        k.failed,
        k.done,
        k.finished,
      ]);
      if (metaRaw) {
        const meta = JSON.parse(metaRaw);
        const sent = parseInt(sentRaw || '0', 10) || 0;
        const blocked = parseInt(blockedRaw || '0', 10) || 0;
        const failed = parseInt(failedRaw || '0', 10) || 0;
        const processed = parseInt(doneRaw || '0', 10) || (sent + blocked + failed);
        return {
          ...meta,
          sent,
          blocked,
          failed,
          processed,
          finished: Boolean(finishedRaw) || (meta.total > 0 && processed >= meta.total),
        };
      }
    } catch (err) {
      logger.debug('broadcastProgressService.getBroadcastSnapshot Redis error', { broadcastId: id, error: err.message });
    }
  }

  const local = localRuns.get(id);
  if (!local) return null;
  return {
    broadcastId: local.broadcastId,
    adminChatId: local.adminChatId,
    progressMessageId: local.progressMessageId,
    total: local.total,
    startedAt: local.startedAt,
    audienceLabel: local.audienceLabel || null,
    sent: local.sent,
    blocked: local.blocked,
    failed: local.failed,
    processed: local.processed,
    finished: Boolean(local.finished) || (local.total > 0 && local.processed >= local.total),
  };
}

/**
 * Formats live or final broadcast progress message in HTML.
 */
function formatBroadcastProgressText(snapshot, isFinal = false) {
  const total = Math.max(0, Number(snapshot?.total) || 0);
  const sent = Math.max(0, Number(snapshot?.sent) || 0);
  const blocked = Math.max(0, Number(snapshot?.blocked) || 0);
  const failed = Math.max(0, Number(snapshot?.failed) || 0);
  const processed = Math.max(0, Number(snapshot?.processed) || 0);
  const startedAt = Number(snapshot?.startedAt) || Date.now();

  const percent = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 100;
  const successPct = total > 0 ? Math.round((sent / total) * 100) : 0;
  const elapsedSec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  const audienceLine = snapshot?.audienceLabel
    ? `🎯 Auditoriya: <b>${escapeHtml(String(snapshot.audienceLabel))}</b>\n`
    : '';

  if (isFinal) {
    return (
      `✅ <b>YUBORISH YAKUNLANDI!</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      audienceLine +
      `📊 <b>Natijalar:</b>\n` +
      `├─ Jami: <b>${total} ta</b>\n` +
      `├─ ✅ Yuborildi: <b>${sent} ta</b>\n` +
      `├─ 🔴 Bloklagan: <b>${blocked} ta</b>\n` +
      `└─ ⚠️ Xato: <b>${failed} ta</b>\n\n` +
      `🎯 Muvaffaqiyat: <b>${successPct}%</b>\n` +
      `⏱ Davomiyligi: <b>${elapsedSec} soniya</b>`
    );
  }

  const bar = progressBar(Math.min(processed, Math.max(total, 1)), Math.max(total, 1));
  return (
    `📤 <b>OMMAVIY XABAR YUBORILMOQDA (LIVE)...</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    audienceLine +
    `${bar} <b>${percent}%</b> (${processed}/${total})\n\n` +
    `✅ Yuborildi: <b>${sent}</b>\n` +
    `🔴 Bloklagan: <b>${blocked}</b>\n` +
    `⚠️ Xato: <b>${failed}</b>\n` +
    `⏱ Vaqt: <b>${elapsedSec}s</b>\n\n` +
    `<i>Xabarlar Telegram limitlariga mos ravishda yuborilmoqda. Tugagach yakuniy hisobot chiqadi.</i>`
  );
}

/**
 * Builds inline keyboard for live or final broadcast message.
 */
function buildBroadcastProgressKeyboard(broadcastId, isFinal = false) {
  if (isFinal) {
    return Markup.inlineKeyboard([[Markup.button.callback('🔙 Dashboard', 'admin_panel_main')]]);
  }
  return Markup.inlineKeyboard([
    [Markup.button.callback('🔄 Holatni yangilash', safeCallbackData(`admin_bc_refresh_${broadcastId}`))],
  ]);
}

async function releaseFinalEditClaim(broadcastId) {
  const redis = getRedis();
  if (redis) {
    try {
      await redis.del?.(keysFor(broadcastId).finished);
    } catch {}
  }
  const local = localRuns.get(broadcastId);
  if (local) local.finished = false;
}

const INCR_OUTCOME_LUA = `
local outcomeKey = KEYS[1]
local doneKey = KEYS[2]
local ttl = tonumber(ARGV[1])
local o = redis.call('INCR', outcomeKey)
redis.call('EXPIRE', outcomeKey, ttl)
local d = redis.call('INCR', doneKey)
redis.call('EXPIRE', doneKey, ttl)
return {o, d}
`;
async function tryClaimFinalEdit(broadcastId) {
  const redis = getRedis();
  if (redis) {
    try {
      const res = await redis.set(keysFor(broadcastId).finished, '1', 'EX', RUN_TTL_SEC, 'NX');
      return res === 'OK';
    } catch {}
  }
  const local = localRuns.get(broadcastId);
  if (!local || local.finished) return false;
  local.finished = true;
  return true;
}

async function tryAcquireThrottleLock(broadcastId) {
  const redis = getRedis();
  if (redis) {
    try {
      const res = await redis.set(keysFor(broadcastId).editLock, '1', 'PX', EDIT_THROTTLE_MS, 'NX');
      return res === 'OK';
    } catch {}
  }
  const local = localRuns.get(broadcastId);
  if (!local) return false;
  const now = Date.now();
  if (now - (local.lastEditAt || 0) < EDIT_THROTTLE_MS) return false;
  local.lastEditAt = now;
  return true;
}

/**
 * Records a single recipient delivery outcome ('sent' | 'blocked' | 'failed')
 * and updates the admin's progress message (throttled live or guaranteed final).
 */
async function recordBroadcastOutcome(telegram, broadcastId, outcome) {
  if (!broadcastId) return null;
  const id = String(broadcastId);
  const validOutcome = outcome === 'blocked' ? 'blocked' : (outcome === 'failed' ? 'failed' : 'sent');

  const local = localRuns.get(id);
  if (local) {
    local[validOutcome] = (local[validOutcome] || 0) + 1;
    local.processed = (local.processed || 0) + 1;
  }

  const redis = getRedis();
  if (redis) {
    const k = keysFor(id);
    try {
      const outcomeKey = validOutcome === 'blocked' ? k.blocked : (validOutcome === 'failed' ? k.failed : k.sent);
      if (typeof redis.eval === 'function') {
        await redis.eval(INCR_OUTCOME_LUA, 2, outcomeKey, k.done, String(RUN_TTL_SEC));
      } else if (typeof redis.multi === 'function') {
        await redis
          .multi()
          .incr(outcomeKey)
          .expire(outcomeKey, RUN_TTL_SEC)
          .incr(k.done)
          .expire(k.done, RUN_TTL_SEC)
          .exec();
      } else {
        await Promise.all([
          redis.incr(outcomeKey).then(() => redis.expire(outcomeKey, RUN_TTL_SEC)),
          redis.incr(k.done).then(() => redis.expire(k.done, RUN_TTL_SEC)),
        ]);
      }
    } catch (err) {
      logger.debug('broadcastProgressService.recordBroadcastOutcome Redis error', { broadcastId: id, error: err.message });
    }
  }

  const snapshot = await getBroadcastSnapshot(id);
  if (!snapshot) return null;

  const isDone = snapshot.total > 0 && snapshot.processed >= snapshot.total;
  if (isDone) {
    const claimed = await tryClaimFinalEdit(id);
    if (claimed) {
      const elapsedSec = Math.max(0, Math.round((Date.now() - snapshot.startedAt) / 1000));
      logger.info('admin:broadcast:done', {
        broadcastId: id,
        total: snapshot.total,
        sent: snapshot.sent,
        blocked: snapshot.blocked,
        failed: snapshot.failed,
        durationSec: elapsedSec,
      });
      let finalEditSucceeded = true;
      if (telegram && typeof telegram.editMessageText === 'function' && snapshot.adminChatId && snapshot.progressMessageId) {
        const text = formatBroadcastProgressText(snapshot, true);
        const kb = buildBroadcastProgressKeyboard(id, true);
        try {
          await telegram.editMessageText(snapshot.adminChatId, snapshot.progressMessageId, undefined, text, {
            parse_mode: 'HTML',
            ...kb,
          });
        } catch (editErr) {
          const msg = String(editErr?.message || '');
          if (!/message is not modified/i.test(msg)) {
            finalEditSucceeded = false;
            logger.warn('broadcastProgressService final edit failed; releasing finished claim for retry', {
              broadcastId: id,
              error: msg,
            });
            await releaseFinalEditClaim(id);
          }
        }
      }
      return { ...snapshot, finished: finalEditSucceeded };
    }
    return { ...snapshot, finished: true };
  }

  const canEdit = await tryAcquireThrottleLock(id);
  if (canEdit && telegram && typeof telegram.editMessageText === 'function' && snapshot.adminChatId && snapshot.progressMessageId) {
    const text = formatBroadcastProgressText(snapshot, false);
    const kb = buildBroadcastProgressKeyboard(id, false);
    await telegram
      .editMessageText(snapshot.adminChatId, snapshot.progressMessageId, undefined, text, {
        parse_mode: 'HTML',
        ...kb,
      })
      .catch(() => {});
  }

  return snapshot;
}

/**
 * Manual refresh handler when admin taps "Holatni yangilash".
 */
async function refreshBroadcastProgressMessage(ctx, broadcastId) {
  const snapshot = await getBroadcastSnapshot(broadcastId);
  if (!snapshot) {
    await ctx.answerCbQuery?.('ℹ️ Ushbu broadcast holati muddati tugagan yoki topilmadi.', { show_alert: true }).catch(() => {});
    return null;
  }

  const isFinal = Boolean(snapshot.finished) || (snapshot.total > 0 && snapshot.processed >= snapshot.total);
  const text = formatBroadcastProgressText(snapshot, isFinal);
  const kb = buildBroadcastProgressKeyboard(broadcastId, isFinal);

  await ctx.answerCbQuery?.(isFinal ? '✅ Yakunlandi' : '🔄 Yangilandi').catch(() => {});
  if (ctx.telegram && typeof ctx.telegram.editMessageText === 'function' && snapshot.adminChatId && snapshot.progressMessageId) {
    await ctx.telegram
      .editMessageText(snapshot.adminChatId, snapshot.progressMessageId, undefined, text, {
        parse_mode: 'HTML',
        ...kb,
      })
      .catch(() => {});
  }
  return snapshot;
}

function clearLocalBroadcastRuns() {
  localRuns.clear();
}

module.exports = {
  initBroadcastRun,
  getBroadcastSnapshot,
  formatBroadcastProgressText,
  buildBroadcastProgressKeyboard,
  recordBroadcastOutcome,
  refreshBroadcastProgressMessage,
  clearLocalBroadcastRuns,
};
