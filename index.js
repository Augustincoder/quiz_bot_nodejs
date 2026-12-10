"use strict";
process.env.TZ = process.env.TZ || "Asia/Tashkent";
require("dotenv").config();

// Enforce IPv4-first DNS order across all outbound connections (Telegram, PostgreSQL, EduPage)
const dns = require("dns");
if (typeof dns.setDefaultResultOrder === "function") {
  dns.setDefaultResultOrder("ipv4first");
}


const { Telegraf } = require("telegraf");
const express = require("express");
const http = require("http");
const crypto = require("crypto");
const cors = require("cors");
const Sentry = require("@sentry/node");

const logger = require("./src/core/logger");
const cron = require("node-cron");
const redisConnection = require("./src/services/redisService");
const { broadcastQueue, quizTimerQueue, sharedQueueConn, ensureQueueResumed, purgeStaleQueuedJobs } = require("./src/jobs/queues");
const initWorkers = require("./src/jobs/workers");
const { loadAllTests, syncUserNames } = require("./src/core/loader");
const scheduleService = require("./src/services/scheduleService");
const edupageService = require("./src/services/edupageService");
const scheduleWatcher = require("./src/services/scheduleWatcherService");
const watchdogService = require("./src/services/watchdogService");
const rustBridge = require("./src/services/rustBridge");
const { BOT_TOKEN, APP_URL } = require("./src/config/config");
const dbService = require("./src/services/dbService");
const { getState, States, isAdmin, clearState, resetUserFlows, getTashkentDayOfWeek, isMainMenuButton, setCachedBotUsername } = require("./src/core/utils");
const { rateLimiterMiddleware } = require("./src/core/rateLimiter");
const { initSocket } = require("./src/socket");
const {
  createTelegramHttpsAgent,
  wrapTelegramWithRetry,
  isTransientTelegramNetworkError,
} = require("./src/core/telegramResilience");

// ─── Sentry Initialization ──────────────────────────────────
// Note: nodeProfilingIntegration omitted to prevent native C++ symbol table leaks in 512MB RAM container
if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    tracesSampleRate: 0.1,
    environment: process.env.NODE_ENV || "production",
  });
}

const errorReporter = require("./src/services/errorReporterService");
errorReporter.initGlobalErrorHooks();

// ─── Unhandled Error Safety Net ──────────────────────────────
process.on("unhandledRejection", async (reason) => {
  logger.error("Unhandled Rejection:", reason);
  try {
    await errorReporter.report(reason, { source: "unhandledRejection" });
  } catch {}
  Sentry.captureException(reason);
  await Sentry.flush(2000);
});

process.on("uncaughtException", async (err) => {
  const hardExitTimer = setTimeout(() => process.exit(1), 3000);
  hardExitTimer.unref();
  logger.error("Uncaught Exception:", err);
  try {
    await errorReporter.report(err, { source: "uncaughtException" });
  } catch {}
  Sentry.captureException(err);
  await Sentry.flush(2000).catch(() => {});
  process.exit(1);
});

// ─── Bot & Workers Setup ─────────────────────────────────────
const telegramAgent = createTelegramHttpsAgent({ keepAlive: true });
const bot = new Telegraf(BOT_TOKEN, {
  telegram: { agent: telegramAgent, webhookReply: false },
});
wrapTelegramWithRetry(bot.telegram);
scheduleWatcher.setBotInstance(bot);
let _workers = null;
let _cronJobs = [];

// ─── Handlers ────────────────────────────────────────────────
const handlers = {
  start: require("./src/handlers/startHandler"),
  profile: require("./src/handlers/profileHandler"),
  schedule: require("./src/handlers/scheduleHandler"),
  testCreation: require("./src/handlers/testCreation"),
  admin: require("./src/handlers/adminHandlers"),
  stats: require("./src/handlers/statsHandlers"),
  quiz: require("./src/handlers/quizGame"),
  ai: require("./src/handlers/aiHandlers"),
  shelf: require("./src/handlers/shelfHandlers"),
  aiTests: require("./src/handlers/aiTestsHandlers"),
  contact: require("./src/handlers/contactAdmin"),
  notes: require("./src/handlers/noteHandler"),
  donate: require("./src/handlers/donateHandler"),
  cram: require("./src/handlers/cramReviewHandler"),
  featureFlags: require("./src/handlers/featureFlagAdminHandler"),
  universalHub: require("./src/handlers/universalTestHub"),
  holidays: require("./src/handlers/holidayAdminHandler"),
  weather: require("./src/handlers/weatherHandler"),
};


// ═══ MIDDLEWARE STACK ═════════════════════════════════════════

// 0. Telegram Bot API 10.4 widget_query / shared_widget_query kontekst normalizatsiyasi
bot.use(async (ctx, next) => {
  const wq = ctx.update?.widget_query || ctx.update?.shared_widget_query;
  if (wq) {
    if (!ctx.from && wq.from) {
      Object.defineProperty(ctx, "from", { value: wq.from, configurable: true });
    }
    const resolvedChat = wq.message?.chat || wq.chat || (wq.from ? { id: wq.from.id, type: "private" } : null);
    if (!ctx.chat && resolvedChat) {
      Object.defineProperty(ctx, "chat", { value: resolvedChat, configurable: true });
    }
  }
  return next();
});

// 1. Rate Limiter
bot.use(rateLimiterMiddleware());

// 2. CallbackQuery 10s timeout safety wrapper (Bug 55 fix)
bot.use(async (ctx, next) => {
  if (ctx.callbackQuery && typeof ctx.answerCbQuery === "function") {
    const origAnswerCb = ctx.answerCbQuery.bind(ctx);
    ctx.answerCbQuery = async (...args) => {
      try {
        return await origAnswerCb(...args);
      } catch (err) {
        const msg = String(err?.message || err);
        if (msg.includes("query is too old") || msg.includes("query ID is invalid")) {
          return false;
        }
        throw err;
      }
    };
  }
  return next();
});

// 3. Redis Session Middleware (Endi widget_query uchun ham ctx.session to'liq yuklanadi va saqlanadi!)
bot.use(async (ctx, next) => {
  const ignoredUpdates = ["poll_answer", "poll", "my_chat_member", "chat_member"];
  if (ignoredUpdates.includes(ctx.updateType)) return next();

  // Skip ordinary group text chatter to avoid Redis session reads/writes on every message
  if (ctx.chat?.type && ctx.chat.type !== 'private') {
    const text = (ctx.message?.text || '').trim();
    if (!ctx.callbackQuery && !text.startsWith('/') && !ctx.update?.widget_query && !ctx.update?.shared_widget_query) {
      return next();
    }
  }

  const userId = ctx.from?.id || ctx.chat?.id;
  if (!userId) return next();

  const key = `tg_session:${userId}`;
  let originalSessionStr = '{"state":null,"data":{}}';

  try {
    const sessionData = await redisConnection.get(key);
    if (sessionData) originalSessionStr = sessionData;
  } catch (err) {
    logger.error("Session Redis read error:", { error: err.message });
  }

  try {
    ctx.session = JSON.parse(originalSessionStr);
  } catch {
    ctx.session = { state: null, data: {} };
  }

  try {
    await next();
  } finally {
    // Save session to Redis if modified, or DEL if session was cleared
    try {
      const sess = ctx.session;
      const isEmpty = !sess || (!sess.state && (!sess.data || Object.keys(sess.data).length === 0));

      if (isEmpty) {
        if (originalSessionStr !== '{"state":null,"data":{}}' || ctx._lastSyncedSessionStr || ctx._sessionDirty) {
          await redisConnection.del(key);
        }
      } else {
        const newSessionStr = JSON.stringify(sess);
        const baseSessionStr = ctx._lastSyncedSessionStr || originalSessionStr;
        if (baseSessionStr !== newSessionStr) {
          // Senior-level Atomic CAS Session Write (1 RTT in normal flow, merges only on conflict)
          if (typeof redisConnection.eval === 'function') {
            const luaCas = `
              local cur = redis.call('GET', KEYS[1])
              if (not cur) or (cur == ARGV[1]) then
                redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
                return 'OK'
              else
                return cur
              end
            `;
            const casRes = await redisConnection.eval(luaCas, 1, key, baseSessionStr, newSessionStr, 86400).catch(() => null);
            if (casRes && casRes !== 'OK') {
              try {
                const latestSess = JSON.parse(casRes);
                sess.data = { ...(latestSess.data || {}), ...(sess.data || {}) };
                if (sess.state === JSON.parse(baseSessionStr).state && latestSess.state) {
                  sess.state = latestSess.state;
                }
                await redisConnection.set(key, JSON.stringify(sess), "EX", 86400);
              } catch {
                await redisConnection.set(key, newSessionStr, "EX", 86400);
              }
            } else if (!casRes) {
              await redisConnection.set(key, newSessionStr, "EX", 86400);
            }
          } else {
            await redisConnection.set(key, newSessionStr, "EX", 86400);
          }
        }
      }
    } catch (err) {
      logger.error("Session Redis write error:", { error: err.message });
    }
  }
});

// 4. Ban Check Middleware
bot.use(async (ctx, next) => {
  const userId = ctx.from?.id;
  if (userId && !isAdmin(userId)) {
    const text = (ctx.message?.text || '').trim();
    const isStart = text.startsWith('/start');

    // Skip ordinary group chat chatter from ban checks to prevent bot from interacting
    if (ctx.chat?.type && ctx.chat.type !== 'private') {
      if (!ctx.callbackQuery && !text.startsWith('/') && !ctx.update?.widget_query && !ctx.update?.shared_widget_query) {
        return next();
      }
    }

    if (isStart || require("./src/repositories/userRepository").localBlockedUsers.has(String(userId))) {
      dbService.markUserBlocked(userId, false, 'active').catch(() => {});
    }

    const isBanned = await dbService.isUserBanned(userId, isStart);
    if (isBanned) {
      if (ctx.callbackQuery) {
        return ctx.answerCbQuery("⛔ Siz botdan bloklangansiz!", { show_alert: true }).catch(() => {});
      }
      if (ctx.update?.widget_query || ctx.update?.shared_widget_query) {
        const qId = (ctx.update.widget_query || ctx.update.shared_widget_query).id;
        return ctx.telegram?.callApi("answerWidgetQuery", { widget_query_id: qId, data: "BANNED" }).catch(() => {});
      }
      if (ctx.chat?.type && ctx.chat.type !== 'private') {
        return; // Silently ignore banned user in group
      }
      return ctx.reply("⛔ <b>Siz botdan bloklangansiz!</b>\n\nQoidabuzarlik sababli sizga kirish cheklangan.", { parse_mode: "HTML" }).catch(() => {});
    }
  }
  return next();
});

// 5. Telegram Bot API 10.4 HTML Widget Queries Middleware (Sessiya va Ban tekshiruvidan KEYIN!)
bot.use(async (ctx, next) => {
  if (ctx.update?.widget_query) {
    const q = ctx.update.widget_query;
    const rawData = String(q.data || '');
    if ((rawData.startsWith('w:') || rawData.includes('"t":"w"')) && handlers.weather?.handleWeatherWidgetQuery) {
      return handlers.weather.handleWeatherWidgetQuery(ctx, q);
    }
    if (rawData.includes('docx') && handlers.testCreation?.handleDocxWidgetQuery) {
      return handlers.testCreation.handleDocxWidgetQuery(ctx, q);
    }
    if (handlers.cram?.handleWidgetQuery) {
      return handlers.cram.handleWidgetQuery(ctx, q);
    }
  }
  if (ctx.update?.shared_widget_query) {
    const sq = ctx.update.shared_widget_query;
    const rawData = String(sq.data || '');
    if ((rawData.startsWith('w:') || rawData.includes('"t":"w"')) && handlers.weather?.handleWeatherSharedWidgetQuery) {
      return handlers.weather.handleWeatherSharedWidgetQuery(ctx, sq);
    }
    if (rawData.includes('docx') && handlers.testCreation?.handleDocxSharedWidgetQuery) {
      return handlers.testCreation.handleDocxSharedWidgetQuery(ctx, sq);
    }
    if (handlers.cram?.handleSharedWidgetQuery) {
      return handlers.cram.handleSharedWidgetQuery(ctx, sq);
    }
  }
  return next();
});

// ═══ GLOBAL ERROR HANDLER ════════════════════════════════════
bot.catch((err, ctx) => {
  const errMsg = err?.message || "";
  const benignErrors = [
    "bot was blocked by the user",
    "user is deactivated",
    "message is not modified",
    "message to edit not found",
    "message can't be deleted",
    "query is too old",
    "Too Many Requests",
    "chat not found",
    "have no rights to send a message",
    "replied message not found",
  ];

  if (benignErrors.some(be => errMsg.includes(be))) return;

  if (isTransientTelegramNetworkError(err)) {
    logger.warn(`Telegram transient network error after retries [${ctx?.updateType}]: ${errMsg}`, {
      code: err?.code || err?.cause?.code,
      updateType: ctx?.updateType,
      fromId: ctx?.from?.id,
      chatId: ctx?.chat?.id,
    });
    if (ctx?.callbackQuery) {
      ctx.answerCbQuery("⚠️ Tarmoqda vaqtinchalik uzilish. Qaytadan urinib ko'ring.", { show_alert: false }).catch(() => {});
    } else if (ctx?.chat?.type === "private") {
      ctx.reply("⚠️ Tarmoqda vaqtinchalik uzilish yuz berdi. Qaytadan urinib ko'ring.").catch(() => {});
    }
    return;
  }

  if (process.env.SENTRY_DSN) {
    Sentry.withScope((scope) => {
      scope.setUser({ id: ctx?.from?.id, username: ctx?.from?.username });
      scope.setContext("telegram", {
        updateType: ctx?.updateType,
        chatId: ctx?.chat?.id,
        callbackData: ctx?.callbackQuery?.data,
      });
      Sentry.captureException(err);
    });
  }

  logger.error(`Bot error [${ctx?.updateType}]: ${errMsg}`, {
    stack: err?.stack,
    updateType: ctx?.updateType,
    fromId: ctx?.from?.id,
    fromUsername: ctx?.from?.username,
    chatId: ctx?.chat?.id,
    callbackData: ctx?.callbackQuery?.data,
  });

  // Prevent UI freeze
  if (ctx?.callbackQuery) {
    ctx.answerCbQuery("⚠️ Xatolik yuz berdi. Qaytadan urinib ko'ring.", { show_alert: true }).catch(() => {});
  } else if (ctx?.chat?.type === "private") {
    ctx.reply("⚠️ Texnik xatolik yuz berdi. Iltimos qaytadan urinib ko'ring yoki /start bosing.").catch(() => {});
  }
});

// ═══ REGISTER HANDLERS ═══════════════════════════════════════
Object.values(handlers).forEach(h => h.register && h.register(bot));
bot.action("noop", (ctx) => ctx.answerCbQuery().catch(() => {}));
bot.action("ignore", (ctx) => ctx.answerCbQuery().catch(() => {}));

bot.command("testcron_bugun", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Faqat bot adminlari uchun!");
  await ctx.reply("⏳ Bugungi jadval tarqatish jarayoni boshlanmoqda...");
  await queueSchedules(false);
  return ctx.reply("✅ Bugungi dars jadvali tarqatish vazifasi navbatga qo'shildi!");
});

bot.command("testcron_ertaga", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Faqat bot adminlari uchun!");
  await ctx.reply("⏳ Ertangi jadval tarqatish jarayoni boshlanmoqda...");
  await queueSchedules(true);
  return ctx.reply("✅ Ertangi dars jadvali tarqatish vazifasi navbatga qo'shildi!");
});

bot.command("check_schedule", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Faqat bot adminlari uchun!");
  const text = (ctx.message?.text || "").trim();
  const arg = text.replace(/^\/check_schedule\s*/i, "").trim();

  await ctx.reply("🔍 Dars jadvalidagi o'zgarishlar tekshirilmoqda...");
  const res = await scheduleWatcher.checkScheduleChanges(arg || true);
  const status = scheduleWatcher.getWatcherStatus();
  const msg =
    "📊 <b>Dars jadvali kuzatuvchisi (Watcher) holati:</b>\n\n" +
    `• Holat: <b>${status.lastCheckStatus}</b>\n` +
    `• Kuzatilayotgan guruhlar: <b>${status.trackedGroupsCount} ta</b>\n` +
    `• O'zgarish aniqlangan guruhlar: <b>${res.changedGroupsCount || 0} ta</b>\n` +
    (res.changedGroups?.length ? `• Guruhlar: <code>${res.changedGroups.join(", ")}</code>\n` : "") +
    `• Tekshiruv vaqti: <b>${res.durationMs || 0} ms</b>\n` +
    `• Baza tayyor: <b>${status.isBaselineReady ? "Ha ✅" : "Yo'q ⏳"}</b>`;
  return ctx.reply(msg, { parse_mode: "HTML" });
});

// ─── Smart Schedule v2: /note, /groupnote, /mynotes ─────────
bot.command("note", (ctx) => handlers.notes.handleNoteCommand(ctx, false));
bot.command("groupnote", (ctx) => handlers.notes.handleNoteCommand(ctx, true));
bot.command("mynotes", (ctx) => handlers.notes.handleMyNotesCommand(ctx));
bot.action(/^(?:no:|ns:|np:|nc:|nd:|nsz:|note_)/, (ctx) => handlers.notes.handleNoteCallback(ctx));

bot.command(["send_schedule_alert", "alert_group"], async (ctx) => {

  if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Faqat bot adminlari uchun!");
  const text = (ctx.message?.text || "").trim();
  const groupArg = text.replace(/^\/(send_schedule_alert|alert_group)\s*/i, "").trim();

  if (!groupArg) {
    return ctx.reply("⚠️ Guruh nomini ko'rsating.\nMasalan: <code>/send_schedule_alert 56i</code> yoki <code>/send_schedule_alert BHA-56/24i</code>", { parse_mode: "HTML" });
  }

  await ctx.reply(`⏳ "<b>${groupArg}</b>" guruhi uchun dars jadvali yangilanishi tekshirilmoqda va xabar yuborilmoqda...`, { parse_mode: "HTML" });
  const res = await scheduleWatcher.forceAlertGroup(groupArg);
  if (res.success) {
    return ctx.reply(`✅ <b>${res.groupName}</b> guruhining <b>${res.usersCount} nafar</b> talabasiga dars jadvali yangilanishi haqida xabar muvaffaqiyatli yuborildi!`, { parse_mode: "HTML" });
  } else {
    return ctx.reply(`⚠️ Xabar yuborilmadi: ${res.error || "Guruhda ro'yxatdan o'tgan talabalar topilmadi"}.`);
  }
});

bot.command(["prewarm_active", "prewarm_start"], async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Faqat bot adminlari uchun!");
  const timetableCdnService = require("./src/services/timetableCdnService");
  const status = timetableCdnService.getWorkerStatus();

  if (status.isRunning) {
    return ctx.reply(
      `⚠️ Pre-warm jarayoni ayni paytda allaqachon ishlamoqda!\n\n` +
      `• Hozirgi guruh: <code>${status.currentGroup || "Noma'lum"}</code> [${status.currentTheme || ""}]\n` +
      `• Holat: ${status.processed} / ${status.total}\n` +
      `Batafsil ko'rish uchun: /prewarm_status`,
      { parse_mode: "HTML" }
    );
  }

  const res = await timetableCdnService.prewarmAllTimetables(bot.telegram, {
    activeOnly: true,
    delayMs: 2500,
  });

  if (res.status === "started") {
    return ctx.reply(
      "🚀 <b>Faol guruhlar dars jadvali rasmlarini kanalga to'ldirish boshlandi!</b>\n\n" +
      "• Rejim: Faol talabalar guruhlari (ketma-ket, concurrency=1)\n" +
      "• Mavzular: 1 yoki 2 ta mavzu yuklangan bo'lsa, qolganlari to'ldiriladi; agar barchasi tayyor bo'lsa o'tkazib yuboriladi.\n" +
      "• Holatni kuzatish: /prewarm_status\n" +
      "• To'xtatish: /prewarm_stop",
      { parse_mode: "HTML" }
    );
  } else {
    return ctx.reply(`⚠️ Prewarm boshlanmadi: ${res.status}`);
  }
});

bot.command("prewarm_status", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Faqat bot adminlari uchun!");
  const timetableCdnService = require("./src/services/timetableCdnService");
  const st = timetableCdnService.getWorkerStatus();

  const isRunning = st.isRunning;
  const elapsedSec = st.startTime ? Math.round((Date.now() - st.startTime) / 1000) : 0;
  const elapsedMin = (elapsedSec / 60).toFixed(1);
  const percent = st.total > 0 ? ((st.processed / st.total) * 100).toFixed(1) : "0";

  const msg =
    "📊 <b>Timetable CDN Pre-warm Worker holati:</b>\n\n" +
    `• Holat: <b>${isRunning ? "Ishlamoqda 🟢" : "To'xtatilgan / Kutilmoqda ⚪"}</b>\n` +
    (st.mode ? `• Rejim: <code>${st.mode}</code>\n` : "") +
    `• Jarayon: <b>${st.processed || 0} / ${st.total || 0}</b> (${percent}%)\n` +
    `• Yangi yuklangan: <b>${st.generated || 0} ta</b>\n` +
    `• O'tkazib yuborilgan (tayyor): <b>${st.skipped || 0} ta</b>\n` +
    `• Xatolik: <b>${st.failed || 0} ta</b>\n` +
    (isRunning && st.currentGroup ? `• Hozirgi guruh: <code>${st.currentGroup}</code> [${st.currentTheme || ""}]\n` : "") +
    (st.startTime ? `• Sarflangan vaqt: <b>${elapsedMin} daqiqa</b>\n` : "") +
    `\n💡 <i>Har kuni tungi 02:00 dan 05:00 gacha faol guruhlar jadval rasmlari avtomatik to'ldirib boriladi.</i>`;

  return ctx.reply(msg, { parse_mode: "HTML" });
});

bot.command("prewarm_stop", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Faqat bot adminlari uchun!");
  const timetableCdnService = require("./src/services/timetableCdnService");
  const stopped = timetableCdnService.stopPrewarmWorker();
  if (stopped) {
    return ctx.reply("🛑 <b>Pre-warm jarayonini to'xtatish signali yuborildi.</b>\nJoriy rasm yuklanishi bilan to'xtaydi.", { parse_mode: "HTML" });
  } else {
    return ctx.reply("ℹ️ Pre-warm jarayoni ayni paytda ishlamayapti.");
  }
});

bot.command("unban", async (ctx) => {
  if (!isAdmin(ctx.from?.id)) return ctx.reply("⛔ Faqat bot adminlari uchun!");
  const parts = (ctx.message?.text || '').trim().split(/\s+/);
  const targetId = parts[1];
  if (!targetId || !/^\d+$/.test(targetId)) {
    return ctx.reply("❌ <b>Foydalanish:</b> <code>/unban &lt;telegram_id&gt;</code>", { parse_mode: "HTML" });
  }

  const success = await dbService.unbanUser(targetId);
  if (success) {
    await ctx.reply(`✅ Foydalanuvchi <code>${targetId}</code> muvaffaqiyatli bandan chiqarildi va barcha keshlar tozalandi.`, { parse_mode: "HTML" });
    await ctx.telegram.sendMessage(
      targetId,
      `🎉 <b>Xushxabar!</b>\n\nSizning hisobingiz blokdan chiqarildi. Botdan foydalanish uchun /start buyrug'ini bosing.`,
      { parse_mode: "HTML" }
    ).catch(() => {});
  } else {
    await ctx.reply(`❌ <code>${targetId}</code> ni bandan chiqarishda xatolik yuz berdi.`, { parse_mode: "HTML" });
  }
});

// ═══ GLOBAL TEXT STATE ROUTER ════════════════════════════════
bot.on("message", async (ctx, next) => {
  // Wizard va state'lar faqat shaxsiy (private) chatda ishlashi shart (BUG-02 fix)
  if (ctx.chat?.type !== "private") return next();

  // Check active /note wizard first (handles user sending text, photo, docx, voice for notes)
  if (handlers.notes && typeof handlers.notes.handleNoteWizardInput === "function") {
    let passedThrough = false;
    await handlers.notes.handleNoteWizardInput(ctx, () => {
      passedThrough = true;
    });
    if (!passedThrough) return;
  }

  // Admin direct reply routing (handles admin replying to forwarded contact messages)
  const userId = ctx.from?.id;
  if (isAdmin(userId) && ctx.message?.reply_to_message && handlers.contact?.handleContactMessages) {
    return handlers.contact.handleContactMessages(ctx, next);
  }

  const state = getState(ctx);
  if (!state) return next();

  const text = (ctx.message?.text || '').trim();
  const isCommand = text.startsWith('/');
  const isMenu = isMainMenuButton(text);

  // Bug 48 fix: Stale wizard state bleed prevention
  // If user enters a command or menu button, immediately clear pending wizard state and let command/menu run
  if (isCommand || isMenu) {
    await resetUserFlows(ctx.from?.id, ctx);
    return next();
  }

  // Admin states guard
  const isAdminState =
    state.startsWith("admin:") ||
    state.startsWith("adm_create:") ||
    state === States.ADMIN_WARNING;

  if (isAdminState && !isAdmin(userId)) {
    clearState(ctx);
    logger.warn(`Unauthorized attempt to access admin state "${state}" by user ${userId}`);
    return ctx.reply("⛔ Bu amal faqat bot adminlari uchun!");
  }

  const stateMap = {
    // User test creation
    [States.CREATE_SUBJECT]: () => handlers.testCreation.onSubjectInput(ctx),
    [States.CREATE_NAME]: () => handlers.testCreation.onNameInput(ctx),
    [States.CREATE_QUESTIONS]: () => ctx.message.document ? handlers.testCreation.onDocxFile(ctx) : handlers.testCreation.onQuestionMessage(ctx),
    [States.CREATE_AI_IMAGE]: () => ctx.message.photo ? handlers.testCreation.onAiImageInput(ctx) : ctx.reply("⚠️ Iltimos, kitob yoki matnning rasmini yuboring."),
    [States.CREATE_AI_TEXT]: () => handlers.testCreation.onAiTextInput(ctx),
    [States.CREATE_AI_QUESTIONS]: () => handlers.testCreation.onAiQuestionsInput(ctx),
    [States.AI_ESSAY_ANALYSIS]: () => handlers.ai.onEssayInput(ctx),
    [States.CREATE_SHELF_FOLDER]: () => handlers.shelf.onNewFolderInput(ctx),
    [States.SET_CLASS]: () => handlers.profile.onSetClassInput(ctx),
    'sched:custom_time': () => handlers.schedule.onCustomTimeInput ? handlers.schedule.onCustomTimeInput(ctx) : next(),

    // Admin test creation & management
    [States.ADM_CREATE_TEST_ID]: () => handlers.admin.onAdmTestId(ctx),
    [States.ADM_CREATE_CONTENT]: () => ctx.message.document ? handlers.admin.onAdmDocxContent(ctx) : handlers.admin.onAdmTextContent(ctx),
    [States.ADM_WAITING_TIMETABLE_UPLOAD]: () => handlers.admin.onTimetableUploadMessage(ctx),
    [States.ADMIN_SEARCH_USER]: () => handlers.admin.onAdminSearchInput(ctx),
    [States.ADMIN_BROADCAST]: () => handlers.admin.onBroadcastMessage(ctx),
    [States.ADMIN_BROADCAST_GROUP]: () => handlers.admin.onBroadcastGroupInput(ctx),
    [States.ADMIN_BROADCAST_CONFIRM]: () => handlers.admin.onBroadcastConfirmInput(ctx),
    [States.ADMIN_REPLY]: () => handlers.admin.onReplyMessage(ctx),
    [States.ADMIN_WARNING]: () => handlers.contact.onAdminWarningInput && handlers.contact.onAdminWarningInput(ctx),
    [States.ADMIN_HOLIDAY_ADD]: () => handlers.holidays.onHolidayAddInput && handlers.holidays.onHolidayAddInput(ctx),
    [States.ADMIN_HOLIDAY_GREETING]: () => handlers.holidays.onHolidayGreetingInput && handlers.holidays.onHolidayGreetingInput(ctx),
    [States.ADMIN_BETA_ADD]: () => handlers.featureFlags.onBetaAddInput && handlers.featureFlags.onBetaAddInput(ctx),
    [States.WEATHER_CUSTOM_MORNING]: () => handlers.weather.onCustomWeatherTimeInput && handlers.weather.onCustomWeatherTimeInput(ctx, 'morning'),
    [States.WEATHER_CUSTOM_AFTERNOON]: () => handlers.weather.onCustomWeatherTimeInput && handlers.weather.onCustomWeatherTimeInput(ctx, 'afternoon'),

    // Admin AI tests generator
    [States.ADMIN_AI_TESTS_TEXT]: () => handlers.aiTests.onAiTestsText(ctx),
    [States.ADMIN_AI_TESTS_IMAGE]: () => handlers.aiTests.onAiTestsImage(ctx),
    [States.ADMIN_AI_TESTS_IMAGE_WAIT]: () => handlers.aiTests.onAiTestsImage(ctx),
    [States.ADMIN_AI_TESTS_ADAPTIVE_USER]: () => handlers.aiTests.onAiTestsAdaptiveUser(ctx),
    [States.ADMIN_AI_TESTS_ADAPTIVE_COUNT]: () => handlers.aiTests.onAiTestsAdaptiveCount(ctx),

    // User feedback / contact
    [States.USER_CONTACT]: () => handlers.contact.handleContactMessages ? handlers.contact.handleContactMessages(ctx, next) : handlers.admin.onContactMessage(ctx),
    [States.DONATE_SCREENSHOT]: () => handlers.donate.onDonateScreenshot(ctx, next),
  };

  if (stateMap[state]) return stateMap[state]();
  return next();
});


bot.on("poll_answer", async (ctx) => {
  await handlers.quiz.handlePollAnswer(ctx.pollAnswer, ctx.telegram);
});

bot.on("my_chat_member", async (ctx) => {
  try {
    const member = ctx.myChatMember;
    if (!member || member.chat?.type !== "private" || !member.from?.id) return;
    const uid = member.from.id;
    const nextStatus = member.new_chat_member?.status;
    if (nextStatus === "kicked") {
      await dbService.markUserBlocked(uid, true, "blocked");
    } else if (nextStatus === "member") {
      await dbService.markUserBlocked(uid, false, "active");
    }
  } catch (err) {
    logger.debug("my_chat_member handler error:", { error: err.message });
  }
});

// ═══ SCHEDULE BROADCAST ENGINE ═══════════════════════════════
async function queueSchedules(isTomorrow = false) {
  logger.info(`⏰ ${isTomorrow ? "Ertangi" : "Bugungi"} jadval tarqatish vazifasi boshlanmoqda...`);
  try {
    // 1. Pre-warm / ensure cache is fresh
    await scheduleService.warmUpCache();

    // 2. Fetch users from DB (filtered: active, valid group, not banned, not blocked)
    let users = await dbService.getScheduleBroadcastUsers();
    if (!users || users.length === 0) {
      const all = await dbService.getAllUsers();
      users = (all || []).filter((u) => u.class_name && !u.is_banned);
    }
    if (!users || users.length === 0) return;

    // 3. Compute target day in Asia/Tashkent safely
    let dayOfWeek = getTashkentDayOfWeek();
    if (isTomorrow) {
      dayOfWeek = (dayOfWeek + 1) % 7;
    }

    // Sunday (6) is a day off — no classes ever
    if (dayOfWeek === 6) {
      logger.info("Yakshanba kuni dars bo'lmaydi, jadval tarqatish o'tkazib yuborildi.");
      return;
    }

    const holidayService = require("./src/services/holidayService");
    const featureFlagService = require("./src/services/featureFlagService");
    const todayIso = holidayService.toTashkentIsoDate();
    const targetDateIso = isTomorrow ? holidayService.addDaysToIso(todayIso, 1) : todayIso;
    const targetStatus = await holidayService.getDateStatus(targetDateIso).catch(() => null);

    // Pre-filter: only include users whose groups actually have lessons on target day!
    const db = await edupageService.getIndexedDatabase().catch(() => null);
    const classesWithLessons = new Set();
    if (db && db.schedulesByClassId) {
      for (const [classId, sched] of db.schedulesByClassId.entries()) {
        const dayLessons = sched[dayOfWeek];
        if (dayLessons && Object.keys(dayLessons).length > 0) {
          classesWithLessons.add(classId);
        }
      }
    }

    const classIdCache = new Map();
    const eligibleUsers = users.filter((u) => {
      if (!u.class_name || !u.telegram_id) return false;
      if (db && classesWithLessons.size > 0) {
        let classId;
        if (classIdCache.has(u.class_name)) {
          classId = classIdCache.get(u.class_name);
        } else {
          classId = edupageService.findClassId(db, u.class_name);
          classIdCache.set(u.class_name, classId);
        }
        if (classId && !classesWithLessons.has(classId)) {
          return false; // Skip groups without lessons on this day (e.g. Saturday for 94% of groups)
        }
      }
      return true;
    });

    if (eligibleUsers.length === 0) {
      logger.info(`Dars jadvali yuborish uchun faol darslari bor talabalar topilmadi (dayOfWeek: ${dayOfWeek}).`);
      return;
    }

    // Filter by user notification preference (both, morning, evening, silent) via fast batched mget
    const targetPeriod = isTomorrow ? 'evening' : 'morning';
    const userPrefs = await dbService.getUserNotificationPreferences(
      eligibleUsers.map((u) => u.telegram_id)
    );
    const finalRecipients = eligibleUsers.filter((u, idx) => {
      const pref = userPrefs[idx] || 'both';
      if (pref === 'silent') return false; // Sokin rejim: daily routine schedules skipped
      if (pref === 'both') return true;
      return pref === targetPeriod;
    });

    if (finalRecipients.length === 0) {
      logger.info(`Dars jadvali yuborish uchun faol sozlamali talabalar topilmadi (period: ${targetPeriod}).`);
      return;
    }

    // 4. Holiday gating & BullMQ batching
    let scheduleRecipients = finalRecipients;
    if (targetStatus && targetStatus.isDayOff && !targetStatus.isSunday) {
      const holidayEnabled = [];
      const holidayDisabled = [];
      for (const u of finalRecipients) {
        if (await featureFlagService.isFeatureEnabled("FEATURE_SMART_HOLIDAYS", u.telegram_id)) {
          holidayEnabled.push(u);
        } else {
          holidayDisabled.push(u);
        }
      }
      scheduleRecipients = holidayDisabled;

      const shouldGreet = isTomorrow ? targetStatus.shouldSendEveningNotice : targetStatus.shouldSendMorningGreeting;
      if (shouldGreet && holidayEnabled.length > 0) {
        const nextStudyDay = holidayService.getNextStudyDay(targetDateIso);
        const { acquireNotificationLock } = require("./src/services/smartScheduleDispatcher");
        const greetJobs = [];
        for (const u of holidayEnabled) {
          const lockKey = isTomorrow
            ? `holiday_eve_sent:${u.telegram_id}:${targetDateIso}`
            : `holiday_greet_sent:${u.telegram_id}:${targetDateIso}`;
          if (!(await acquireNotificationLock(lockKey, 64800))) continue;
          const message = isTomorrow
            ? holidayService.formatEveningHolidayNotice(targetStatus, { groupName: u.class_name, nextStudyDay })
            : holidayService.formatHolidayGreetingMessage(targetStatus, { groupName: u.class_name, nextStudyDay });
          greetJobs.push({
            name: "holiday-greeting",
            data: { userId: u.telegram_id, message, targetDateIso, enqueuedAt: Date.now() },
            opts: { priority: 5, attempts: 3, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: 100, removeOnFail: 500 },
          });
        }
        await ensureQueueResumed(broadcastQueue, "broadcastQueue");
        for (let i = 0; i < greetJobs.length; i += 250) {
          await broadcastQueue.addBulk(greetJobs.slice(i, i + 250));
        }
        logger.info(`🎉 ${greetJobs.length} ta foydalanuvchi uchun bayram tabrigi navbatga qo'shildi (${targetDateIso}).`);
      }
    }

    await ensureQueueResumed(broadcastQueue, "broadcastQueue");
    const BATCH_SIZE = 250;
    for (let i = 0; i < scheduleRecipients.length; i += BATCH_SIZE) {
      const chunk = scheduleRecipients.slice(i, i + BATCH_SIZE).map((user) => ({
        name: "send-schedule",
        data: {
          userId: user.telegram_id,
          className: user.class_name,
          dayOfWeek,
          isTomorrow,
          targetDateIso,
          enqueuedAt: Date.now(),
        },
        opts: {
          priority: 5, // Priority 5 for routine scheduled broadcast (Priority 1 is for urgent change alerts)
          attempts: 3,
          backoff: { type: "exponential", delay: 5000 },
          removeOnComplete: 100,
          removeOnFail: 500,
        },
      }));

      await broadcastQueue.addBulk(chunk);
    }

    logger.info(`✅ Jami ${scheduleRecipients.length} ta foydalanuvchi uchun dars jadvali BullMQ navbatiga tizildi (Filtrlandi: ${eligibleUsers.length - finalRecipients.length} ta shaxsiy sozlama bo'yicha)`);
  } catch (error) {
    logger.error("Schedule broadcast error:", { error: error.message });
  }
}

// ═══ GRACEFUL SHUTDOWN ═══════════════════════════════════════
let _isShuttingDown = false;
let _httpServer = null;

async function gracefulShutdown(signal) {
  if (_isShuttingDown) return;
  _isShuttingDown = true;
  logger.info(`⚡ ${signal} received — graceful shutdown started`);

  try {
    try {
      watchdogService.stopWatchdog();
      const timetableCdnService = require('./src/services/timetableCdnService');
      timetableCdnService.stopPrewarmWorker();
    } catch {}
    _cronJobs.forEach((job) => job?.stop());
    try { bot.stop(signal); } catch {}

    if (_httpServer) {
      await new Promise(r => _httpServer.close(r)).catch(() => {});
    }

    await Promise.allSettled([
      _workers?.broadcastWorker?.close(),
      _workers?.quizTimerWorker?.close(),
    ]);

    await Promise.allSettled([
      broadcastQueue.close(),
      quizTimerQueue.close(),
      sharedQueueConn?.quit?.(),
      _workers?.broadcastWorkerConn?.quit?.(),
      _workers?.quizTimerWorkerConn?.quit?.(),
    ]);

    await Sentry.flush(3000);
    await redisConnection.quit().catch(() => {});
    try {
      const { pool } = require('./src/lib/postgres');
      if (pool) {
        await pool.end().catch(() => {});
      }
    } catch {}
    logger.info('✅ Graceful shutdown completed');
  } catch (err) {
    logger.error('Shutdown error:', { error: err.message });
  } finally {
    process.exit(0);
  }
}

process.once("SIGINT", () => gracefulShutdown("SIGINT"));
process.once("SIGTERM", () => gracefulShutdown("SIGTERM"));

// ═══ MAIN STARTUP ════════════════════════════════════════════
async function main() {
  const isProduction = process.env.NODE_ENV === "production";
  const missingInfra = [];
  if (!process.env.DATABASE_URL) missingInfra.push("DATABASE_URL");
  if (!process.env.REDIS_URL) missingInfra.push("REDIS_URL");
  if (isProduction && missingInfra.length > 0) {
    const msg = `CRITICAL INFRASTRUCTURE MISSING IN PRODUCTION (${missingInfra.join(", ")}). Distributed locks, shared sessions, and persistent queues operate in DEGRADED single-instance mode.`;
    logger.error(msg);
    if (process.env.STRICT_INFRA_CHECKS === "true") {
      throw new Error(msg);
    }
  }

  await loadAllTests();
  await syncUserNames();
  await dbService.initUserRepository().catch(() => {});

  // Initialize Feature Flag Governance & pre-load states from Redis
  try {
    const featureFlagService = require("./src/services/featureFlagService");
    await featureFlagService.init();
    logger.info("🎛 Feature Flag Governance xizmati ishga tushirildi");
  } catch (err) {
    logger.warn("Feature Flag xizmatini yuklashda xatolik:", { error: err.message });
  }

  // Initialize Smart Holiday & Admin Vacation Calendar Service
  try {
    const holidayService = require("./src/services/holidayService");
    await holidayService.init();
    logger.info("🎉 Bayram va Ta'til Aqlli Taqvim xizmati ishga tushirildi");
  } catch (err) {
    logger.warn("Bayram taqvimi xizmatini yuklashda xatolik:", { error: err.message });
  }

  // Initialize Smart Weather Settings Repository (auto-bootstraps DB table)
  try {
    const weatherRepository = require("./src/repositories/weatherRepository");
    await weatherRepository.init();
    logger.info("🌦 Aqlli Ob-havo sozlamalari bazasi tayyor");
  } catch (err) {
    logger.warn("Ob-havo omborini yuklashda xatolik:", { error: err.message });
  }

  // Pre-load EduPage Timetable from L3 Disk Cache into RAM (Zero cold-start delay)
  try {
    await edupageService.getIndexedDatabase();
    logger.info("📅 EduPage dars jadvali xotiraga muvaffaqiyatli yuklandi");
  } catch (err) {
    logger.warn("EduPage dars jadvalini yuklash fonda davom etadi:", { error: err.message });
  }

  await purgeStaleQueuedJobs(broadcastQueue, "broadcastQueue").catch(() => {});
  _workers = initWorkers(bot, scheduleService);
  await broadcastQueue.resume();
  await quizTimerQueue.resume();

  // Rolling-deploy self-heal: if an older container paused the shared Redis queue during SIGTERM,
  // re-verify and resume shortly after boot so jobs never stall silently.
  for (const delayMs of [15000, 60000]) {
    const healTimer = setTimeout(() => {
      ensureQueueResumed(broadcastQueue, "broadcastQueue").catch(() => {});
      ensureQueueResumed(quizTimerQueue, "quizTimerQueue").catch(() => {});
    }, delayMs);
    if (healTimer.unref) healTimer.unref();
  }


  // Timetable CDN background prewarm (Opt-in only via AUTO_PREWARM_CDN=true to prevent OOM on Render)
  const { TIMETABLE_STORAGE_CHANNEL_ID } = require('./src/config/config');
  if (TIMETABLE_STORAGE_CHANNEL_ID && process.env.AUTO_PREWARM_CDN === 'true') {
    setTimeout(() => {
      try {
        const timetableCdnService = require('./src/services/timetableCdnService');
        timetableCdnService.prewarmAllTimetables(bot.telegram, { activeOnly: false }).catch((err) => {
          logger.warn('Timetable CDN background prewarm deferred', { error: err.message });
        });
      } catch (e) {
        logger.warn('Could not initialize timetable CDN prewarm', { error: e.message });
      }
    }, 15000);
  } else {
    logger.info('ℹ️ Timetable CDN prewarm worker is idle on startup (Run `npm run upload:cdn` locally for bulk pre-warming)');
  }

  // ═══ Cron Tasks (Asia/Tashkent) ══════════════════════════════
  // Note: Legacy morning (07:30) and evening (21:00) broad broadcasts have been replaced by
  // Smart Schedule v2.0 minute tick (minuteCron) which handles shift-aware, custom time, and offset briefings.
  // queueSchedules(false/true) remains available for manual admin testing (/testcron_bugun, /testcron_ertaga).

  // 1. Realtime Schedule Watcher (Har kuni, shu jumladan Shanba va Yakshanba: 07:00 dan 21:55 gacha har 5 daqiqada)
  // Universitet dispetcherlari dars jadvali o'zgarishlarini asosan Shanba va Yakshanba kunlari kiritishini hisobga olgan holda
  // dam olish kunlarida ham hafta kunlari kabi to'liq va uzluksiz har 5 daqiqada tekshiriladi.
  const watcherDayCron = cron.schedule("*/5 7-21 * * *", () => {
    scheduleWatcher.checkScheduleChanges(false).catch(err => {
      logger.error("Watcher daytime cron error:", { error: err.message });
    });
  }, {
    timezone: "Asia/Tashkent",
  });

  // 2. Realtime Schedule Watcher (Tungi sokin soatlarda har 30 daqiqada — 22:05 dan 06:35 gacha)
  const watcherNightCron = cron.schedule("5,35 22-23,0-6 * * *", () => {
    scheduleWatcher.checkScheduleChanges(false).catch(err => {
      logger.error("Watcher night cron error:", { error: err.message });
    });
  }, {
    timezone: "Asia/Tashkent",
  });

  // 3. Tungi 02:00 dan 05:00 gacha faol guruhlar jadval rasmlarini kanalga to'ldirish (Nightly Theme Completion Worker)
  // Har kuni 02:00 da boshlanadi va 05:00 gacha yetishmagan mavzularni (light/dark/vibrant) bittalab to'ldiradi
  const nightPrewarmStartCron = cron.schedule("00 02 * * *", () => {
    logger.info("🌙 Nightly timetable theme completion worker started (02:00 Asia/Tashkent)...");
    const timetableCdnService = require("./src/services/timetableCdnService");
    timetableCdnService.prewarmAllTimetables(bot.telegram, {
      activeOnly: true,
      stopHourTashkent: 5,
      delayMs: 2500,
    }).catch((err) => {
      logger.error("Nightly timetable prewarm error:", { error: err.message });
    });
  }, {
    timezone: "Asia/Tashkent",
  });

  // 4. Tungi 05:00 da worker to'xtatiladi (Fail-safe hard cutoff)
  const nightPrewarmStopCron = cron.schedule("00 05 * * *", () => {
    logger.info("🛑 Nightly timetable theme completion worker stopping (05:00 Asia/Tashkent cutoff)...");
    const timetableCdnService = require("./src/services/timetableCdnService");
    timetableCdnService.stopPrewarmWorker();
  }, {
    timezone: "Asia/Tashkent",
  });

  // 5. Smart Schedule v2.0 & Smart Weather: 5-minute interval scheduler (05:00 - 23:55 Asia/Tashkent)
  const weatherAlertDispatcher = require("./src/services/weatherAlertDispatcher");
  const intervalCron = cron.schedule("*/5 5-23 * * *", async () => {
    try {
      await scheduleWatcher.runSmartScheduleIntervalTick(bot);
    } catch (err) {
      logger.error("Smart schedule interval tick error:", { error: err.message });
    }
    try {
      await weatherAlertDispatcher.runWeatherIntervalTick(bot);
    } catch (err) {
      logger.error("Smart weather interval tick error:", { error: err.message });
    }
  }, {
    timezone: "Asia/Tashkent",
  });

  _cronJobs = [
    watcherDayCron,
    watcherNightCron,
    nightPrewarmStartCron,
    nightPrewarmStopCron,
    intervalCron,
  ];
  logger.info("⏰ Dars jadvali avtomatik tarqatish, Smart Schedule v2 10-daqiqalik keshga mos dispetcher, Realtime Watcher va Tungi CDN Worker faollashtirildi");
  watchdogService.startWatchdog();

  // Initial watcher snapshot baseline in background
  scheduleWatcher.checkScheduleChanges(false).catch((err) => {
    logger.warn("Initial schedule watcher check deferred", { error: err.message });
  });


  // Web Server & Socket.io
  const app = express();
  app.set("trust proxy", 1);
  const server = http.createServer(app);
  _httpServer = server;
  const adminRouter = require("./src/api/admin");
  const widgetRouter = require("./src/widgets/widgetServer");

  // Security Hardening Headers
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!req.path.startsWith("/widget")) {
      res.setHeader("X-Frame-Options", "DENY");
    }
    res.setHeader("X-XSS-Protection", "1; mode=block");
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
  });

  const corsOrigin = process.env.FRONTEND_URL || (process.env.NODE_ENV === "production" ? false : "*");
  const globalCors = cors({ origin: corsOrigin });
  app.use((req, res, next) => {
    if (req.path.startsWith("/widget")) return next();
    return globalCors(req, res, next);
  });

  const useWebhook = process.env.USE_WEBHOOK === "true" && typeof APP_URL === "string" && /^https:\/\/.+/i.test(APP_URL.trim());
  const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ||
    crypto.createHmac("sha256", "wh_v1").update(BOT_TOKEN).digest("hex").slice(0, 32);

  if (useWebhook) {
    app.use(bot.webhookCallback("/tg-webhook", { secretToken: WEBHOOK_SECRET }));
  }

  const defaultJsonParser = express.json({ limit: "2mb" });
  app.use((req, res, next) => {
    if (req.path === "/api/admin/timetable/upload") return next();
    return defaultJsonParser(req, res, next);
  });
  const healthRouter = require("./src/api/health").createHealthRouter();
  app.use("/api/admin", adminRouter);
  app.use("/widget", widgetRouter);
  app.use(healthRouter);
  app.get("/", (_, res) => res.send("Bot 100% aktiv va ishlab turibdi! 🚀"));

  // Express Global Error Handler
  app.use((err, req, res, next) => {
    logger.error("Express Error:", { error: err?.message, stack: err?.stack });
    if (res.headersSent) return next(err);
    res.status(err.status || 500).json({ error: err.message || "Internal Server Error" });
  });

  initSocket(server);

  const port = parseInt(process.env.PORT || "8080", 10);
  server.listen(port, "0.0.0.0", () => {
    logger.info(`🌐 Web & Socket.io server started on port ${port}`);
    logger.info("🦀 Rust NAPI-RS native core status", rustBridge.getStatus());
  });

  // Cache bot identity once at startup to eliminate redundant network getMe() calls
  try {
    const me = await bot.telegram.getMe();
    if (me) {
      bot.botInfo = me;
      setCachedBotUsername(me.username);
    }
  } catch (err) {
    logger.warn("Startup getMe() deferred:", { error: err.message });
  }

  const ALLOWED_UPDATES = [
    "message",
    "callback_query",
    "poll",
    "poll_answer",
    "widget_query",
    "shared_widget_query",
    "my_chat_member",
    "chat_member",
  ];

  if (useWebhook) {
    const webhookUrl = `${APP_URL.trim().replace(/\/+$/, "")}/tg-webhook`;
    await bot.telegram.setWebhook(webhookUrl, {
      secret_token: WEBHOOK_SECRET,
      drop_pending_updates: false,
      allowed_updates: ALLOWED_UPDATES,
    });
    logger.info("🤖 Bot successfully launched in WEBHOOK mode", { webhookUrl });
  } else {
    await bot.telegram.deleteWebhook({ drop_pending_updates: false });
    await bot.launch({ dropPendingUpdates: false, allowedUpdates: ALLOWED_UPDATES });
    logger.info("🤖 Bot successfully launched in POLLING mode");
  }
}

main().catch((err) => {
  logger.error("Startup error:", err);
  process.exit(1);
});
