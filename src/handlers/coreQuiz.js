"use strict";

const { Markup } = require("telegraf");
const mutex = require("../core/mutex");
const { SUBJECTS, APP_URL } = require("../config/config");
const dbService = require("../services/dbService");
const sessionService = require("../services/sessionService");
const logger = require("../core/logger");
const {
  userNameCache,
  safePercent,
  grade,
  progressBar,
  escapeHtml,
  truncateText,
  safeCallbackData,
  TTLMap,
  getCachedBotUsername,
} = require("../core/utils");
const redisConnection = require("../services/redisService");
const { buildShareLink } = require("../services/shareService");
const featureFlagService = require("../services/featureFlagService");
const {
  QUIZ_STATES,
  generateAttemptId,
  generateOpId,
  bumpRevision,
  pauseSessionTiming,
  computeActiveElapsedSeconds,
  canProcessPollAnswer,
  canProcessTimeout,
} = require("../domain/quiz/QuizStateMachine");
const groupScoreStore = require("../domain/quiz/groupScoreStore");

const lastGroupQuizCache = new TTLMap(24 * 3600 * 1000, 500);

async function getLastGroupQuiz(chatId) {
  const cid = String(chatId);
  const mem = lastGroupQuizCache.get(cid);
  if (mem) return mem;
  try {
    const raw = await redisConnection.get(`last_group_quiz:${cid}`);
    if (raw) return JSON.parse(raw);
  } catch {}
  return null;
}


// ─── REDIS-BACKED ACTIVE POLLS VA GROUP CACHE ─────────────────────────────
// Endi server o'chib yonsa ham hech bir guruh reytingi yo'qolmaydi!
// Zero Downtime: Redis o'chib qolsa ham in-memory fallback orqali 100% uzluksiz ishlaydi.
const localActivePolls = new TTLMap(15 * 60 * 1000, 2000);
const localGroupCache = new TTLMap(60 * 60 * 1000, 1000);

const activePollsCache = {
  set: async (pollId, data) => {
    localActivePolls.set(String(pollId), data);
    try {
      await redisConnection.set(`poll_cache:${pollId}`, JSON.stringify(data), "EX", 600);
    } catch {}
  },
  get: async (pollId) => {
    try {
      const d = await redisConnection.get(`poll_cache:${pollId}`);
      if (d) return JSON.parse(d);
    } catch {}
    return localActivePolls.get(String(pollId)) ?? null;
  },
  delete: async (pollId) => {
    localActivePolls.delete(String(pollId));
    try {
      await redisConnection.del(`poll_cache:${pollId}`);
    } catch {}
  }
};

const groupTestCache = {
  set: async (chatId, data) => {
    localGroupCache.set(String(chatId), data);
    try {
      await redisConnection.set(`group_cache:${chatId}`, JSON.stringify(data), "EX", 3600);
    } catch {}
  },
  get: async (chatId) => {
    try {
      const d = await redisConnection.get(`group_cache:${chatId}`);
      if (d) return JSON.parse(d);
    } catch {}
    return localGroupCache.get(String(chatId)) ?? null;
  },
  delete: async (chatId) => {
    localGroupCache.delete(String(chatId));
    try {
      await redisConnection.del(`group_cache:${chatId}`);
    } catch {}
  }
};

// Telegram API sekinlashganda yoki uzilganda stopPoll osilib qolmasligi uchun himoya
const safeStopPoll = async (telegram, chatId, msgId) => {
  if (!telegram || !chatId || !msgId) return;
  let timer;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('stopPoll timeout')), 3500);
      if (timer?.unref) timer.unref();
    });
    await Promise.race([
      telegram.stopPoll(chatId, msgId),
      timeoutPromise
    ]);
  } catch {
    /* silent */
  } finally {
    if (timer) clearTimeout(timer);
  }
};

// QUE-04 / QUE-09: Local timer fallback when Redis/BullMQ is unavailable
const localQuestionTimers = new Map(); // chatIdStr -> Timeout

function clearLocalQuestionTimer(chatId) {
  const key = String(chatId);
  const existing = localQuestionTimers.get(key);
  if (existing) {
    clearTimeout(existing);
    localQuestionTimers.delete(key);
  }
}

function scheduleLocalQuestionTimer(chatId, delayMs, onTimeout) {
  clearLocalQuestionTimer(chatId);
  if (localQuestionTimers.size > 500) {
    const oldestKey = localQuestionTimers.keys().next().value;
    if (oldestKey !== undefined) clearLocalQuestionTimer(oldestKey);
  }
  const timer = setTimeout(() => {
    localQuestionTimers.delete(String(chatId));
    Promise.resolve(onTimeout()).catch(() => {});
  }, Math.max(100, Number(delayMs) || 31_000));
  if (timer.unref) timer.unref();
  localQuestionTimers.set(String(chatId), timer);
  return timer;
}

async function cancelSessionTimer(session, chatId) {
  clearLocalQuestionTimer(chatId);
  try {
    const { quizTimerQueue } = require("../jobs/queues");
    if (!quizTimerQueue) return;
    const jId = session?.timerJobId || (session?.pollId ? `timeout_${chatId}_${session?.qIdx}_${session.pollId}` : `timeout_${chatId}_${session?.qIdx}`);
    await quizTimerQueue.getJob(jId).then(j => j && j.remove()).catch(() => {});
    if (!session?.timerJobId && session?.qIdx !== undefined) {
      quizTimerQueue.getJob(`timeout_${chatId}_${session.qIdx}`).then(j => j && j.remove()).catch(() => {});
      quizTimerQueue.getJob(`timeout:${chatId}:${session.qIdx}`).then(j => j && j.remove()).catch(() => {});
    }
  } catch {}
}
// ─── Redis-backed Mistakes Cache ─────────────────────────────
const lastMistakesCache = {
  set: async (chatId, mistakes) => {
    if (!mistakes || mistakes.length === 0) return;
    await redisConnection.set(
      `mistakes:${chatId}`,
      JSON.stringify(mistakes),
      "EX",
      3600,
    );
  },
  get: async (chatId) => {
    const data = await redisConnection.get(`mistakes:${chatId}`);
    return data ? JSON.parse(data) : [];
  },
  clear: async (chatId) => {
    await redisConnection.del(`mistakes:${chatId}`).catch(() => {});
  },
};

function resolveTestName(tId, blockName) {
  const sid = String(tId);
  if (sid === "mock" || sid.startsWith("mock_")) return "🎲 Aralash Test";
  if (sid === "adaptive" || sid.startsWith("adaptive_")) return "🎯 AI Adaptiv Test";
  if (sid === "retry" || sid.startsWith("retry_")) return "🔄 Xatolar ustida ishlash";
  if (sid.startsWith("ugc_")) return `📝 ${blockName || "Maxsus Test"}`;
  return `${tId}-Blok`;
}

// ─── TUGMALARNI YASASH FUNKSIYASI (YANGILANGAN) ───
async function buildFinishButtons(tId, subjectKey, mistakesCount = 0, session = null, meta = {}) {
  const btns = [];
  let hasMarathonNextBtn = false;
  const resultId = meta.resultId || session?.attemptId || null;
  const pendingOpId = meta.pendingOpId || null;
  const shelfSaveCb = pendingOpId
    ? safeCallbackData(`shelf_save_init:${pendingOpId}`, 64)
    : "shelf_save_init";

  // Marafon rejimida keyingi blok tugmasini eng yuqoriga chiqaramiz (Q-12: metadata saqlanadi)
  if (session?.isMarathon && Array.isArray(session.marathonBlocks)) {
    const nextIdx = (session.currentBlockIdx || 0) + 1;
    const nextBlock = session.marathonBlocks[nextIdx];
    if (nextBlock) {
      hasMarathonNextBtn = true;
      const contId = resultId || generateAttemptId();
      const chatKey = session.chatId || session.initiatorId || null;
      if (chatKey) {
        await redisConnection.set(
          `marathon_next:${chatKey}:${contId}`,
          JSON.stringify({
            isOfficial: !(String(tId).startsWith("ugc_") || Boolean(session?.subjectId) || Boolean(session?.creatorId)),
            subjectKey,
            subjectId: session?.subjectId || null,
            creatorId: session?.creatorId || null,
            nextBlockIdx: nextIdx,
            marathonBlocks: session.marathonBlocks,
          }),
          "EX",
          86400
        ).catch(() => {});
      }
      const nextCb = chatKey
        ? safeCallbackData(`marathon_cont_${contId}`, 64)
        : (String(tId).startsWith("ugc_") || session?.subjectId
          ? safeCallbackData(`ugc_start_${nextBlock.id || nextBlock.test_id}`, 64)
          : safeCallbackData(`post_start_${subjectKey}_${nextBlock.id || nextBlock.test_id}`, 64));
      btns.unshift([
        Markup.button.callback(
          `🏃‍♂️ Keyingi marafon bloki (${nextBlock.block_name || `${nextIdx + 1}-Blok`})`,
          nextCb,
        ),
      ]);
    }
  }

  // Agar xatolar bo'lsa, 2 ta tugmani ham chiqaramiz (Q-09: resultId bilan bog'langan)
  if (mistakesCount > 0) {
    const reviewCb = resultId
      ? safeCallbackData(`review_mistakes:${resultId}:0`, 64)
      : "review_mistakes";
    const wmCb = resultId
      ? safeCallbackData(`wm_menu:${resultId}`, 64)
      : safeCallbackData(`wm_menu_${subjectKey}`, 64);
    btns.push([
      Markup.button.callback("❌ Xatolarni ko'rish", reviewCb),
    ]);
    btns.push([
      Markup.button.callback(
        `🔄 Xatolar ustida ishlash (${mistakesCount} ta)`,
        wmCb,
      ),
    ]);
  }

  const sid = String(tId);
  const isUgcSession = sid.startsWith("ugc_") || Boolean(session?.creatorId) || Boolean(session?.subjectId);
  if (isUgcSession) {
    let subjectId = session?.subjectId;
    if (sid === "retry" || sid.startsWith("retry_")) {
      const retryCb = resultId
        ? safeCallbackData(`wm_start_quiz:${resultId}`, 64)
        : safeCallbackData(`wm_start_quiz_${subjectKey}`, 64);
      btns.push([
        Markup.button.callback(
          "🔁 Xatolarni qayta ishlash",
          retryCb,
        ),
      ]);
      if (subjectId) {
        btns.push([
          Markup.button.callback("📚 Fan bloklari", safeCallbackData(`ugc_subj_${subjectId}`, 64)),
        ]);
      }
      btns.push([Markup.button.callback("📥 Javonga saqlash", shelfSaveCb)]);
      btns.push([Markup.button.callback("🏠 Asosiy Menyu", "back_to_main")]);
      return btns;
    }
    const rawTestId = sid.startsWith("ugc_") ? parseInt(sid.replace("ugc_", ""), 10) : parseInt(sid, 10);
    let nextBlock = null;

    // Agar sessionda subjectId bo'lmasa, testDb dan aniqlaymiz
    if (!subjectId && !isNaN(rawTestId)) {
      try {
        const testDb = await dbService.getUserTest(rawTestId);
        if (testDb?.subject_id) subjectId = testDb.subject_id;
      } catch {}
    }

    if (subjectId) {
      try {
        const blocks = await dbService.getSubjectBlocks(subjectId);
        const curIdx = blocks.findIndex((b) => parseInt(b.id, 10) === rawTestId);
        if (curIdx !== -1 && curIdx + 1 < blocks.length) {
          nextBlock = blocks[curIdx + 1];
        }
      } catch (err) {
        console.error("Error finding next UGC block:", err.message);
      }
    }

    if (nextBlock && !hasMarathonNextBtn) {
      btns.push([
        Markup.button.callback(
          `➡️ Keyingi (${nextBlock.block_name})`,
          safeCallbackData(`ugc_start_${nextBlock.id}`, 64),
        ),
      ]);
    }

    if (!isNaN(rawTestId)) {
      btns.push([
        Markup.button.callback(
          "🔁 Qayta ishlash",
          safeCallbackData(`ugc_start_${rawTestId}`, 64),
        ),
      ]);
    }

    if (subjectId) {
      btns.push([
        Markup.button.callback(
          "📚 Fan bloklari",
          safeCallbackData(`ugc_subj_${subjectId}`, 64),
        ),
      ]);
    }

    btns.push([Markup.button.callback("📥 Javonga saqlash", shelfSaveCb)]);
    btns.push([Markup.button.callback("🏠 Asosiy Menyu", "back_to_main")]);
    return btns;
  } else if (sid === "mock" || sid.startsWith("mock_")) {
    btns.push([
      Markup.button.callback("🎲 Yana aralash", safeCallbackData(`mock_${subjectKey}`, 64)),
    ]);
  } else if (sid === "adaptive" || sid.startsWith("adaptive_")) {
    btns.push([
      Markup.button.callback("🎯 Yana adaptiv", safeCallbackData(`adaptive_${subjectKey}`, 64)),
    ]);
  } else if (sid === "retry" || sid.startsWith("retry_")) {
    if (mistakesCount > 0) {
      const retryCb = resultId
        ? safeCallbackData(`wm_start_quiz:${resultId}`, 64)
        : safeCallbackData(`wm_start_quiz_${subjectKey}`, 64);
      btns.push([
        Markup.button.callback("🔁 Xatolarni qayta ishlash", retryCb),
      ]);
    }
    if (sid.startsWith("retry_")) {
      const originalId = parseInt(sid.replace("retry_", ""), 10);
      if (!isNaN(originalId) && originalId > 0 && originalId < 1000000) {
        const memDb = require("../core/bot").memoryDb || {};
        if ((memDb[subjectKey] || {})[originalId]) {
          btns.push([
            Markup.button.callback(
              `🔁 ${originalId}-Blokni qayta ishlash`,
              safeCallbackData(`post_start_${subjectKey}_${originalId}`, 64),
            ),
          ]);
        }
        if (!hasMarathonNextBtn && (memDb[subjectKey] || {})[originalId + 1]) {
          btns.push([
            Markup.button.callback(
              `➡️ Keyingi (${originalId + 1}-Blok)`,
              safeCallbackData(`post_start_${subjectKey}_${originalId + 1}`, 64),
            ),
          ]);
        }
      }
    }
  } else {
    btns.push([
      Markup.button.callback(
        "🔁 Qayta ishlash",
        safeCallbackData(`post_start_${subjectKey}_${tId}`, 64),
      ),
    ]);
    const memDb = require("../core/bot").memoryDb || {};
    if (!hasMarathonNextBtn && (memDb[subjectKey] || {})[tId + 1]) {
      btns.push([
        Markup.button.callback(
          `➡️ Keyingi (${tId + 1}-Blok)`,
          safeCallbackData(`post_start_${subjectKey}_${tId + 1}`, 64),
        ),
      ]);
    }
  }

  btns.push([Markup.button.callback("📥 Javonga saqlash", shelfSaveCb)]);
  btns.push([
    Markup.button.callback("🔙 Fan menyusi", safeCallbackData(`post_subj_${subjectKey}`, 64)),
    Markup.button.callback("🏠 Asosiy", "post_main"),
  ]);

  return btns;
}

async function sendNextQuestion(chatId, telegram) {
  let session;
  try {
    session = await sessionService.getActiveTest(chatId);
    if (!session) return;
    if (session.status === "paused" || session.finished) return;
    if (session.qIdx >= session.sessionQuestions.length)
      return finishTest(chatId, telegram);

    session.transitionLock = null;
    session.questionState = QUIZ_STATES.SENDING;

    const q = session.sessionQuestions[session.qIdx];
    if (!q || typeof q !== 'object') {
      session.technicalSkipped = (session.technicalSkipped || 0) + 1;
      if (!Array.isArray(session.technicalErrors)) session.technicalErrors = [];
      session.technicalErrors.push({ qIdx: session.qIdx, reason: 'invalid_question_object' });
      session.qIdx++;
      bumpRevision(session);
      await sessionService.setActiveTest(chatId, session);
      return sendNextQuestion(chatId, telegram);
    }

    const progress = `[${session.qIdx + 1}/${session.sessionQuestions.length}]`;
    const labels = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];

    // Q-18: Invalid savol uchun sun'iy ["A varianti", "B varianti"] yaratilmaydi — texnik skip qilinadi
    const rawOptions = Array.isArray(q.options) ? q.options.filter((o) => String(o ?? "").trim().length > 0) : [];
    if (rawOptions.length < 2) {
      session.technicalSkipped = (session.technicalSkipped || 0) + 1;
      if (!Array.isArray(session.technicalErrors)) session.technicalErrors = [];
      session.technicalErrors.push({
        qIdx: session.qIdx,
        questionId: q.questionId || `q_${session.qIdx}`,
        reason: 'insufficient_options',
      });
      session.qIdx++;
      bumpRevision(session);
      await sessionService.setActiveTest(chatId, session);
      const skipOpts = { parse_mode: "HTML" };
      if (session.messageThreadId) skipOpts.message_thread_id = session.messageThreadId;
      await telegram.sendMessage(
        chatId,
        `⚠️ <b>Texnik o'tkazib yuborish:</b> ${progress} savolning yetarli variantlari yo'qligi sababli o'tkazildi (xato sifatida hisoblanmadi).`,
        skipOpts,
      ).catch(() => {});
      return sendNextQuestion(chatId, telegram);
    }

    let options = rawOptions.length > 10 ? rawOptions.slice(0, 10) : [...rawOptions];
    let correctIndex = typeof q.correct_index === "number" ? q.correct_index : 0;
    if (correctIndex < 0 || correctIndex >= options.length) {
      correctIndex = 0;
    }
    // Bug #9 fix: Sinxronlash (Poll va savol indeksi 100% mos bo'lishi shart)
    q.options = options;
    q.correct_index = correctIndex;

    const qFull = `${progress} ${q.question || ""}`;
    const needsSplit =
      qFull.length > 255 || options.some((o) => String(o).length > 100);

    let pollQ, pollOpts;
    if (needsSplit) {
      let text =
        `📑 <b>Savol ${progress}</b>\n\n${escapeHtml(q.question || "")}\n\n` +
        options
          .map(
            (opt, i) =>
              `<b>${labels[i] || i + 1})</b> ${escapeHtml(String(opt))}`,
          )
          .join("\n");
      text = truncateText(text, 4000);
      const splitOpts = { parse_mode: "HTML" };
      if (session.messageThreadId) splitOpts.message_thread_id = session.messageThreadId;

      // Retry sendMessage on rate limit (429) or transient network error (BUG-13 fix)
      let sendMsgAttempts = 0;
      let lastSplitErrMsg = '';
      let splitSuccess = false;
      while (sendMsgAttempts < 3) {
        sendMsgAttempts++;
        try {
          await telegram.sendMessage(chatId, text, splitOpts);
          splitSuccess = true;
          break;
        } catch (sErr) {
          lastSplitErrMsg = String(sErr?.message || '');
          if (lastSplitErrMsg.includes('429') || sErr?.parameters?.retry_after) {
            const wait = Math.min((sErr?.parameters?.retry_after || 1) * 1000, 5000);
            await new Promise((r) => setTimeout(r, wait));
          } else if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|502|503|504/.test(lastSplitErrMsg)) {
            if (sendMsgAttempts < 3) {
              await new Promise((r) => setTimeout(r, 1000));
            }
          } else {
            break;
          }
        }
      }

      if (!splitSuccess) {
        const migrateTo = /migrate_to_chat_id/.test(lastSplitErrMsg);
        const isFatalSplitError =
          lastSplitErrMsg.includes('bot was kicked') ||
          lastSplitErrMsg.includes('not a member') ||
          lastSplitErrMsg.includes('bot was blocked') ||
          lastSplitErrMsg.includes('chat not found') ||
          lastSplitErrMsg.includes('TOPIC_CLOSED') ||
          lastSplitErrMsg.includes('chat write forbidden') ||
          lastSplitErrMsg.includes('group chat was upgraded') ||
          migrateTo;
        if (isFatalSplitError) {
          await sessionService.deleteActiveTest(chatId).catch(() => {});
          await sessionService.deleteWaitingRoom(chatId).catch(() => {});
          if (session?.pollId) await sessionService.deletePollChat(session.pollId).catch(() => {});
          await cancelSessionTimer(session, chatId);
          return;
        }
        // Q-04: Uzun savol matni yuborilmasa poll ham yuborilmaydi — xavfsiz pauza qilinadi
        console.warn(`[coreQuiz] split sendMessage failed for ${chatId} (${lastSplitErrMsg}). Safely pausing test without sending orphan poll.`);
        pauseSessionTiming(session);
        session.sendErrors = 0;
        session.transitionLock = null;
        await sessionService.setActiveTest(chatId, session);
        const resumeCb = session.attemptId ? safeCallbackData(`pause_resume:${session.attemptId}`, 64) : "pause_resume";
        const finishCb = session.attemptId ? safeCallbackData(`pause_finish:${session.attemptId}`, 64) : "pause_finish";
        await telegram.sendMessage(
          chatId,
          `⚠️ <b>Savol matnini yuborishda vaqtinchalik xatolik yuz berdi.</b>\n\n` +
          `Test xavfsiz pauza qilindi. Savol o'tkazib yuborilmadi va ballaringiz saqlandi.\n\n` +
          `Davom etish uchun quyidagi tugmani bosing:`,
          {
            ...splitOpts,
            ...Markup.inlineKeyboard([
              [Markup.button.callback("▶️ Davom etish", resumeCb)],
              [Markup.button.callback("🏁 Yakunlash", finishCb)],
            ]),
          }
        ).catch(() => {});
        return;
      }

      pollQ = `${progress} To'g'ri variantni belgilang:`.slice(0, 300);
      pollOpts = options.map((_, i) => `${labels[i] || i + 1} varianti`);
    } else {
      pollQ = qFull.slice(0, 300);
      pollOpts = options.map((o) => (String(o).trim() || "Variant").slice(0, 100));
    }

    // Unikal variantlar tekshiruvi (BUG-05 fix)
    const seenOpts = new Set();
    pollOpts = pollOpts.map((opt, idx) => {
      let candidate = String(opt).trim() || "Variant";
      if (seenOpts.has(candidate.toLowerCase())) {
        const suffix = ` (${idx + 1})`;
        candidate = candidate.slice(0, 100 - suffix.length) + suffix;
      }
      seenOpts.add(candidate.toLowerCase());
      return candidate.slice(0, 100);
    });
    let msg;
    let sendAttempts = 0;
    const maxSendAttempts = 3;
    let explanationError = false;

    while (sendAttempts < maxSendAttempts) {
      sendAttempts++;
      try {
        const pollExtra = {
          type: "quiz",
          correct_option_id: correctIndex,
          is_anonymous: false,
          open_period: 30,
        };
        if (session.messageThreadId) {
          pollExtra.message_thread_id = session.messageThreadId;
        }
        if (q.explanation && !explanationError) {
          const { safeTruncateExplanation } = require("../core/questionUtils");
          const exp = safeTruncateExplanation(escapeHtml(String(q.explanation).trim()), 200);
          pollExtra.explanation = exp;
          pollExtra.explanation_parse_mode = "HTML";
        }
        msg = await telegram.sendPoll(chatId, pollQ, pollOpts, pollExtra);
        break;
      } catch (e) {
        const errMsg = String(e?.message || '');
        const isTransientNetwork =
          errMsg.includes('ETIMEDOUT') ||
          errMsg.includes('ECONNRESET') ||
          errMsg.includes('ECONNREFUSED') ||
          errMsg.includes('502') ||
          errMsg.includes('503') ||
          errMsg.includes('504');

        // Transient network error -> wait 1s and retry without logging to error stream
        if (isTransientNetwork && sendAttempts < maxSendAttempts) {
          console.warn(`[coreQuiz] Transient network error on sendPoll for ${chatId} (attempt ${sendAttempts}/${maxSendAttempts}): ${errMsg}. Retrying after 1s...`);
          await new Promise(r => setTimeout(r, 1000));
          continue;
        }

        console.error(`sendPoll error [${chatId}] attempt ${sendAttempts}:`, e.message);

        const migrateTo = e?.parameters?.migrate_to_chat_id || e?.response?.parameters?.migrate_to_chat_id;
        const isFatalChatError =
          errMsg.includes('bot was kicked') ||
          errMsg.includes('not a member') ||
          errMsg.includes('bot was blocked') ||
          errMsg.includes('chat not found') ||
          errMsg.includes('TOPIC_CLOSED') ||
          errMsg.includes('chat write forbidden') ||
          errMsg.includes('group chat was upgraded') ||
          !!migrateTo;

        if (isFatalChatError) {
          console.warn(`[coreQuiz] Fatal chat error detected for chatId ${chatId}: ${errMsg} (migrateTo: ${migrateTo}). Force stopping session.`);
          await sessionService.deleteActiveTest(chatId).catch(() => {});
          await sessionService.deleteWaitingRoom(chatId).catch(() => {});
          if (session?.pollId) {
            await sessionService.deletePollChat(session.pollId).catch(() => {});
          }
          await cancelSessionTimer(session, chatId);
          return;
        }

        // 1. Explanation HTML parsing error -> retry without parse_mode
        if (errMsg.includes("can't parse entities") || errMsg.includes('parse entities')) {
          explanationError = true;
          continue;
        }

        // 2. 429 Too Many Requests -> wait retry_after and retry same question
        const retryAfter = e?.parameters?.retry_after || e?.response?.parameters?.retry_after;
        if (retryAfter || errMsg.includes('429') || errMsg.includes('Too Many Requests')) {
          const waitSec = Number(retryAfter) || 2;
          console.warn(`[coreQuiz] Rate limit (429) on sendPoll for ${chatId}. Waiting ${waitSec}s...`);
          await new Promise(r => setTimeout(r, waitSec * 1000));
          continue;
        }



        const errSendOpts = { parse_mode: "HTML" };
        if (session.messageThreadId) errSendOpts.message_thread_id = session.messageThreadId;

        // Agar muammo Telegram serverida (502, 503, 504, Timeout) bo'lsa, savolni xato deb hisoblamasdan
        // va keyingisiga kaskadli o'tkazib yubormasdan, testni xavfsiz PAUZA qilamiz!
        if (isTransientNetwork) {
          console.warn(`[coreQuiz] Persistent transient network error on sendPoll for ${chatId} (${errMsg}). Safely pausing test without penalizing student.`);
          pauseSessionTiming(session);
          session.sendErrors = 0;
          session.transitionLock = null;
          await sessionService.setActiveTest(chatId, session);
          const resumeCb = session.attemptId ? safeCallbackData(`pause_resume:${session.attemptId}`, 64) : "pause_resume";
          const finishCb = session.attemptId ? safeCallbackData(`pause_finish:${session.attemptId}`, 64) : "pause_finish";
          await telegram.sendMessage(
            chatId,
            `⚠️ <b>Telegram tarmog'ida vaqtinchalik uzilish (502 Bad Gateway / Tarmoq xatosi).</b>\n\n` +
            `Telegram serverlari bilan aloqa uzilgani sababli test xavfsiz to'xtatildi.\n\n` +
            `✅ <b>Xavotir olmang:</b> Savol o'tkazib yuborilmadi, ballaringiz va to'xtagan joyingiz to'liq saqlandi.\n\n` +
            `Telegram barqarorlashgach, quyidagi tugma orqali davom etishingiz mumkin:`,
            {
              ...errSendOpts,
              ...Markup.inlineKeyboard([
                [Markup.button.callback("▶️ Davom etish", resumeCb)],
                [Markup.button.callback("🏁 Yakunlash", finishCb)],
              ]),
            }
          ).catch(() => { });
          return;
        }

        session.sendErrors = (session.sendErrors || 0) + 1;

        if (session.sendErrors >= 3) {
          pauseSessionTiming(session);
          await sessionService.setActiveTest(chatId, session);
          const resumeCb = session.attemptId ? safeCallbackData(`pause_resume:${session.attemptId}`, 64) : "pause_resume";
          const finishCb = session.attemptId ? safeCallbackData(`pause_finish:${session.attemptId}`, 64) : "pause_finish";
          await telegram.sendMessage(
            chatId,
            `⚠️ <b>Texnik xatolik:</b> Telegram savollarni yuborishda muammo yuzaga keldi. Test avtomatik pauza qilindi.\n\nIltimos, birozdan so'ng "▶️ Davom etish" tugmasini bosing.`,
            {
              ...errSendOpts,
              ...Markup.inlineKeyboard([
                [Markup.button.callback("▶️ Davom etish", resumeCb)],
                [Markup.button.callback("🏁 Yakunlash", finishCb)],
              ]),
            }
          ).catch(() => { });
          return;
        }

        // Q-05: Telegram savolni qabul qilmasa talabaga wrong qo'shilmaydi — technicalSkipped sifatida belgilanadi
        await telegram.sendMessage(
          chatId,
          `⚠️ <b>Texnik o'tkazib yuborish:</b> Bu savolni Telegram qabul qilmadi. Savol xato sifatida hisoblanmasdan o'tkazib yuborildi.`,
          errSendOpts
        ).catch(() => { });

        session.technicalSkipped = (session.technicalSkipped || 0) + 1;
        if (!Array.isArray(session.technicalErrors)) session.technicalErrors = [];
        session.technicalErrors.push({
          qIdx: session.qIdx,
          questionId: q.questionId || `q_${session.qIdx}`,
          reason: errMsg.slice(0, 120) || 'telegram_rejected_poll',
        });
        session.qIdx++;
        bumpRevision(session);
        await sessionService.setActiveTest(chatId, session);

        // Kaskadli qulashning oldini olish uchun 1 soniya kutamiz
        await new Promise(r => setTimeout(r, 1000));
        return sendNextQuestion(chatId, telegram);
      }
    }

    // Q-03: Agar barcha urinishlar (masalan, 3 marta 429) tugab msg undefined bo'lsa, xavfsiz pauza qilamiz
    if (!msg || !msg.poll) {
      console.warn(`[coreQuiz] sendPoll retry exhausted for ${chatId} (no poll returned). Safely pausing test.`);
      pauseSessionTiming(session);
      session.sendErrors = 0;
      session.transitionLock = null;
      await sessionService.setActiveTest(chatId, session);
      const errSendOpts = { parse_mode: "HTML" };
      if (session.messageThreadId) errSendOpts.message_thread_id = session.messageThreadId;
      const resumeCb = session.attemptId ? safeCallbackData(`pause_resume:${session.attemptId}`, 64) : "pause_resume";
      const finishCb = session.attemptId ? safeCallbackData(`pause_finish:${session.attemptId}`, 64) : "pause_finish";
      await telegram.sendMessage(
        chatId,
        `⚠️ <b>Telegram so'rovlar chegarasiga (429 / vaqtinchalik cheklov) yetildi.</b>\n\n` +
        `Test xavfsiz pauza qilindi. Savol xato deb hisoblanmadi.\n\n` +
        `Birozdan so'ng "▶️ Davom etish" tugmasini bosing:`,
        {
          ...errSendOpts,
          ...Markup.inlineKeyboard([
            [Markup.button.callback("▶️ Davom etish", resumeCb)],
            [Markup.button.callback("🏁 Yakunlash", finishCb)],
          ]),
        }
      ).catch(() => {});
      return;
    }

    session.sendErrors = 0;
    session.pollId = msg.poll.id;
    session.msgId = msg.message_id;

    if (session.chatType !== "private") {
      await activePollsCache.set(msg.poll.id, {
        chatId: chatId,
        attemptId: session.attemptId || null,
        qIdx: session.qIdx,
        questionId: q.questionId || `q_${session.qIdx}`,
        correct_index: q.correct_index,
        qData: q,
        expectedParticipantsCount: session.expectedParticipantsCount || 0,
        readyUserIds: session.readyUserIds || [],
        autoAdvance: session.autoAdvance !== false,
        sentAt: Date.now(),
        deadlineAt: Date.now() + 31_000,
      });
      if (!(await groupTestCache.get(chatId))) {
        await groupTestCache.set(chatId, { scores: session.groupScores || {} });
      }
    }

    session.pollId = msg.poll.id;
    session.msgId = msg.message_id;
    session.transitionLock = null;
    session.questionState = QUIZ_STATES.ACTIVE;
    const timerJobId = `timeout_${chatId}_${session.qIdx}_${msg.poll.id}`;
    session.timerJobId = timerJobId;
    bumpRevision(session);
    await sessionService.setActiveTest(chatId, session);
    await sessionService.setPollChat(msg.poll.id, String(chatId));

    const { quizTimerQueue } = require("../jobs/queues");

    let scheduledInQueue = false;
    if (quizTimerQueue && !quizTimerQueue.isDummy) {
      try {
        await quizTimerQueue.add(
          "timeout",
          { chatId, expectedIdx: session.qIdx, pollId: msg.poll.id, attemptId: session.attemptId || null },
          {
            delay: 31_000,
            jobId: timerJobId,
            removeOnComplete: true,
          },
        );
        scheduledInQueue = true;
      } catch (timerErr) {
        console.warn(`[coreQuiz] Failed to schedule timer job for chatId ${chatId}:`, timerErr?.message);
      }
    }
    if (!scheduledInQueue) {
      const expectedIdx = session.qIdx;
      const expectedPollId = msg.poll.id;
      const expectedAttemptId = session.attemptId || null;
      scheduleLocalQuestionTimer(chatId, 31_000, () =>
        questionTimeout(chatId, telegram, expectedIdx, expectedPollId, expectedAttemptId)
      );
    }
  } catch (e) {
    console.error(`sendNextQuestion fatal [${chatId}]:`, e.message);
    const errMsg = String(e?.message || '');
    const migrateTo = e?.parameters?.migrate_to_chat_id || e?.response?.parameters?.migrate_to_chat_id;
    const isFatalChatError =
      errMsg.includes('bot was kicked') ||
      errMsg.includes('not a member') ||
      errMsg.includes('bot was blocked') ||
      errMsg.includes('chat not found') ||
      errMsg.includes('TOPIC_CLOSED') ||
      errMsg.includes('chat write forbidden') ||
      errMsg.includes('group chat was upgraded') ||
      !!migrateTo;

    if (isFatalChatError) {
      console.warn(`[coreQuiz] Fatal chat error detected for chatId ${chatId}: ${errMsg} (migrateTo: ${migrateTo}). Force stopping session.`);
      await sessionService.deleteActiveTest(chatId).catch(() => {});
      await sessionService.deleteWaitingRoom(chatId).catch(() => {});
      if (session?.pollId) {
        await sessionService.deletePollChat(session.pollId).catch(() => {});
      }
      await cancelSessionTimer(session, chatId);
      return;
    }

    // Kutilmagan boshqa xatoliklarda sessiya qotib qolmasligi uchun pause holatiga o'tkazamiz
    try {
      if (session) {
        session.status = "paused";
        await sessionService.setActiveTest(chatId, session);
        const errOpts = {
          parse_mode: "HTML",
          ...Markup.inlineKeyboard([
            [Markup.button.callback("▶️ Davom etish", "pause_resume")],
            [Markup.button.callback("🏁 Yakunlash", "pause_finish")],
          ]),
        };
        if (session.messageThreadId) errOpts.message_thread_id = session.messageThreadId;
        await telegram.sendMessage(
          chatId,
          `⚠️ <b>Texnik xatolik:</b> Savol yuklashda kutilmagan nosozlik yuz berdi. Test vaqtincha to'xtatildi.\n\n"▶️ Davom etish" orqali davom ettirishingiz yoki "🏁 Yakunlash" ni bosishingiz mumkin.`,
          errOpts
        ).catch(() => {});
      }
    } catch {}
  }
}

// ─── 3D PODIUM, TIE-BREAKER & PERSONAL ANALYSIS ───────────────────
function sortGroupScores(scores) {
  if (!scores) return [];
  const entries = Array.isArray(scores)
    ? scores
    : Object.entries(scores).map(([k, v]) => ({
        userId: v.userId || k,
        ...v,
      }));

  return [...entries].sort((a, b) => {
    const diffCorrect = (b.correct || 0) - (a.correct || 0);
    if (diffCorrect !== 0) return diffCorrect;
    const timeA = typeof a.totalTimeMs === "number" ? a.totalTimeMs : 0;
    const timeB = typeof b.totalTimeMs === "number" ? b.totalTimeMs : 0;
    const diffTime = timeA - timeB;
    if (diffTime !== 0) return diffTime;
    return (
      String(a.name || "").localeCompare(String(b.name || "")) ||
      String(a.userId || "").localeCompare(String(b.userId || ""))
    );
  });
}

function formatPublicPodium(scores) {
  const sortedEntries = sortGroupScores(scores);
  const medals = ["🥇", "🥈", "🥉"];
  const top3 = sortedEntries.slice(0, 3);

  let body = "";
  if (top3.length === 0) {
    body = "😔 Hech kim javob bermadi.";
  } else {
    body = top3
      .map(
        (s, i) =>
          `${medals[i]} <b>${escapeHtml(truncateText(String(s.name || "Talaba"), 36))}</b>: ${s.correct} to'g'ri, ${s.wrong} xato`
      )
      .join("\n");
    if (sortedEntries.length > 3) {
      body += "\n\n👥 <i>Qolgan ishtirokchilar o'z natijasini quyidagi tugma orqali ko'rishi mumkin:</i>";
    }
  }
  return { body, sortedEntries, top3 };
}

function formatLeaderboardLinesSafe(sortedEntries, medals, maxChars = 2800, maxRows = 25) {
  if (!Array.isArray(sortedEntries) || sortedEntries.length === 0) {
    return "😔 Hech kim javob bermadi.";
  }
  const lines = [];
  let len = 0;
  for (let i = 0; i < Math.min(sortedEntries.length, maxRows); i++) {
    const s = sortedEntries[i];
    const safeName = escapeHtml(truncateText(String(s.name || "Talaba"), 36));
    const line = `${medals[i] ?? "🔸"} <b>${safeName}</b>: ${s.correct || 0} to'g'ri, ${s.wrong || 0} xato`;
    if (lines.length > 0 && len + line.length + 1 > maxChars) break;
    lines.push(line);
    len += line.length + 1;
  }
  let body = lines.join("\n");
  const remaining = sortedEntries.length - lines.length;
  if (remaining > 0) {
    body += `\n<i>...va yana ${remaining} nafar ishtirokchi</i>`;
  }
  return body;
}

function generateGhostCoachAdvice(userData, session, categories, totalQuestions = 0) {
  const correct = userData?.correct || 0;
  const wrong = userData?.wrong || 0;
  const totalAnswered = correct + wrong;
  const pct = totalAnswered > 0 ? Math.round((correct / totalAnswered) * 100) : 0;
  const unanswered = totalQuestions > 0 ? Math.max(0, totalQuestions - totalAnswered) : 0;

  if (totalAnswered === 0) {
    return "🎯 <b>Ghost Coach maslahati:</b> Testda faolroq qatnashib, o'z bilimingizni sinab ko'ring!";
  }

  // Q-15: "Benuqson g'alaba" faqat barcha savollarga javob berib, 0 xato qilinganda!
  if (wrong === 0 && (totalQuestions === 0 || totalAnswered >= totalQuestions)) {
    return "🔥 <b>Ghost Coach maslahati:</b> Benuqson g'alaba! Siz barcha savollarga 100% to'g'ri javob berdingiz. Siz haqiqiy chempionsiz!";
  }

  if (wrong === 0 && unanswered > 0) {
    return `🎯 <b>Ghost Coach maslahati:</b> Javob berilgan <b>${totalAnswered} ta</b> savolning barchasi to'g'ri! Ammo <b>${unanswered} ta</b> savol javobsiz qoldi. Keyingi safar barchasiga javob berib ko'ring!`;
  }

  let weakCategory = null;
  if (Array.isArray(categories) && categories.length > 0) {
    const weakList = [...categories]
      .filter((c) => c.wrong > 0)
      .sort((a, b) => (b.wrong / (b.total || 1)) - (a.wrong / (a.total || 1)));
    if (weakList.length > 0 && weakList[0].name && weakList[0].name !== "Umumiy") {
      weakCategory = weakList[0].name;
    }
  }

  const topicHint = weakCategory
    ? ` Ayniqsa <b>${escapeHtml(weakCategory)}</b> mavzusiga e'tibor qaratishingizni tavsiya qilaman.`
    : "";

  if (pct >= 80) {
    return `🎯 <b>Ghost Coach maslahati:</b> Ajoyib natija! Faqat ${wrong} ta xatolik bo'ldi.${topicHint} Xatolar ustida ishlab, 100% lik marraga osonlikcha erishasiz!`;
  }
  if (pct >= 50) {
    return `🎯 <b>Ghost Coach maslahati:</b> Yaxshi harakat! Biroq ${wrong} ta xato bor.${topicHint} Xatolar ro'yxatini ko'rib chiqing va qayta urinib ko'ring!`;
  }
  return `🎯 <b>Ghost Coach maslahati:</b> Bugungi ${wrong} ta xato — yangi bilim olish uchun ajoyib imkoniyat.${topicHint} Qaytadan tayyorlanib, marrani zabt eting!`;
}

function generatePersonalAnalysis(userId, session) {
  const rawGroupScores = session?.groupScores && Object.keys(session.groupScores).length > 0
    ? session.groupScores
    : null;
  const scores = rawGroupScores || session?.marathonGlobalScores || {};
  const sorted = sortGroupScores(scores);
  const total = sorted.length;
  const userIndex = sorted.findIndex((s) => String(s.userId || s.id) === String(userId));

  const userData = userIndex !== -1 ? sorted[userIndex] : (scores[userId] || {
    userId,
    name: "Talaba",
    correct: 0,
    wrong: 0,
    totalTimeMs: 0,
    mistakes: [],
  });

  const rank = userIndex !== -1 ? userIndex + 1 : total + 1;
  const rankStr = `${rank} / ${total || 1}`;
  const pctRank = total > 0
    ? Math.max(1, Math.min(100, Math.round((rank / total) * 100) || 1))
    : 1;
  const percentile = `Top ${pctRank}%`;

  const correct = userData.correct || 0;
  const wrong = userData.wrong || 0;
  const totalAnswered = correct + wrong;
  const totalQuestions = Number(session?.totalMarathonQuestions) ||
    (Array.isArray(session?.sessionQuestions) && session.sessionQuestions.length > 0 ? session.sessionQuestions.length : 0) ||
    totalAnswered;
  const accuracy = totalAnswered > 0 ? Math.round((correct / totalAnswered) * 100) : 0;
  const overallAccuracy = totalQuestions > 0 ? Math.round((correct / totalQuestions) * 100) : accuracy;
  const totalTimeMs = userData.totalTimeMs || 0;
  const timeFormatted = `${(totalTimeMs / 1000).toFixed(1)}s`;

  // Category / topic breakdown (faqat haqiqiy ishlangan savollar bo'yicha!)
  const categoryStats = {};
  const mistakes = Array.isArray(userData.mistakes) ? userData.mistakes : [];

  if (mistakes.length > 0 && Array.isArray(session?.sessionQuestions) && session.sessionQuestions.length > 0) {
    const hasCustomCategories = session.sessionQuestions.some(q => q.category || q.topic);
    if (hasCustomCategories) {
      for (const m of mistakes) {
        const cat = m.category || session.blockName || session.subjectKey || "Umumiy";
        if (!categoryStats[cat]) {
          categoryStats[cat] = { name: cat, correct: 0, wrong: 0, total: 0 };
        }
        categoryStats[cat].wrong++;
        categoryStats[cat].total++;
      }
      const firstCat = session.sessionQuestions.find(q => q.category || q.topic);
      const questionCat = firstCat?.category || firstCat?.topic;
      const fallbackCat = (Object.keys(categoryStats).length === 1 && Object.keys(categoryStats)[0]) ||
        questionCat || session.blockName || session.subjectKey || "Umumiy";
      if (!categoryStats[fallbackCat]) {
        categoryStats[fallbackCat] = { name: fallbackCat, correct: 0, wrong: 0, total: 0 };
      }
      categoryStats[fallbackCat].correct += correct;
      categoryStats[fallbackCat].total += correct;
    } else {
      const cat = session.blockName || session.subjectKey || "Umumiy";
      categoryStats[cat] = { name: cat, correct, wrong, total: totalAnswered };
    }
  } else {
    const cat = session?.blockName || session?.subjectKey || "Umumiy";
    categoryStats[cat] = {
      name: cat,
      correct,
      wrong,
      total: totalAnswered,
    };
  }

  const categories = Object.values(categoryStats);
  let categoryBreakdownText = "";
  if (categories.length > 0) {
    const lines = categories.map((c) => {
      const cPct = c.total > 0 ? Math.round((c.correct / c.total) * 100) : 0;
      return `• <b>${escapeHtml(c.name)}</b>: ${c.correct}/${c.total} to'g'ri (${cPct}%)`;
    });
    categoryBreakdownText = `📂 <b>Mavzular bo'yicha tahlil:</b>\n${lines.join("\n")}`;
  }

  const ghostCoachAdvice = generateGhostCoachAdvice(userData, session, categories, totalQuestions);

  // Mistakes review formatting
  let mistakesText = "";
  if (mistakes.length > 0) {
    const displayMistakes = mistakes.slice(0, 3);
    const mLines = displayMistakes.map((m, idx) => {
      const qText = escapeHtml(truncateText(m.question || "Savol", 80));
      const wText = escapeHtml(truncateText(m.wrong_ans || "Noto'g'ri", 50));
      const cText = escapeHtml(truncateText(m.correct_ans || "To'g'ri", 50));
      return `${idx + 1}. <b>${qText}</b>\n   ❌ Sizning javobingiz: <i>${wText}</i>\n   ✅ To'g'ri javob: <b>${cText}</b>`;
    });
    mistakesText = `❌ <b>Xatoliklar ko'rib chiqishi (${mistakes.length} ta):</b>\n${mLines.join("\n")}`;
    if (mistakes.length > 3) {
      mistakesText += `\n<i>...va yana ${mistakes.length - 3} ta xato</i>`;
    }
  }

  const userName = userData.name || "Talaba";
  const text =
    `📊 <b>Shaxsiy Natijangiz Tahlili (Radar)</b>\n\n` +
    `👤 <b>Qatnashchi:</b> ${escapeHtml(userName)}\n` +
    `🏆 <b>Reytingdagi o'rningiz:</b> <b>${rankStr}</b> (${percentile})\n` +
    `⏱ <b>Javob berish vaqti:</b> ${timeFormatted}\n\n` +
    `━━━━━━━━━━━━━━━━\n` +
    `✅ To'g'ri javoblar:    <b>${correct} ta</b>\n` +
    `❌ Noto'g'ri javoblar: <b>${wrong} ta</b>\n` +
    `📝 Javob berildi:      <b>${totalAnswered} / ${totalQuestions}</b>\n` +
    `🎯 Aniqlik ko'rsatkichi: <b>${accuracy}%</b>\n` +
    `━━━━━━━━━━━━━━━━\n\n` +
    (categoryBreakdownText ? `${categoryBreakdownText}\n\n` : "") +
    `${ghostCoachAdvice}\n\n` +
    (mistakesText ? `${mistakesText}\n\n` : "") +
    `<i>💡 Ushbu tahlil faqat sizga ko'rinadi (ephemeral).</i>`;

  return {
    userId,
    userName,
    rank,
    total,
    rankStr,
    percentile,
    correct,
    wrong,
    totalAnswered,
    totalQuestions,
    accuracy,
    overallAccuracy,
    totalTimeMs,
    timeFormatted,
    categories,
    categoryBreakdownText,
    ghostCoachAdvice,
    mistakes,
    mistakesText,
    text: truncateText(text, 4000),
  };
}

async function cbMyGroupQuizResult(ctx, testSession = null) {
  const userId = ctx.from?.id;
  if (!userId) return;

  const chatId = ctx.chat?.id;
  if (!featureFlagService.isFeatureEnabledSync('FEATURE_TOP3_PODIUM', userId, { chatId, isGroup: true })) {
    return ctx.answerCbQuery("ℹ️ Ushbu funksiya hozirda faol emas.", { show_alert: true });
  }

  // BUG-012: Telegraf may pass `next` function as 2nd argument — never treat a function as testSession
  let session = (testSession && typeof testSession === 'object') ? testSession : null;
  if (!session && chatId) {
    const cbData = String(ctx.callbackQuery?.data || '');
    const matchAttempt = cbData.match(/^my_group_quiz_result:([a-zA-Z0-9_-]+)$/);
    if (matchAttempt) {
      const attemptId = matchAttempt[1];
      try {
        const raw = await redisConnection.get(`last_group_quiz:${chatId}:${attemptId}`);
        if (raw) session = JSON.parse(raw);
      } catch {}
    }
    if (!session) {
      session = (await sessionService.getActiveTest(chatId)) ||
        (await getLastGroupQuiz(chatId));
    }
  }

  const rawGroupScores = session?.groupScores && Object.keys(session.groupScores).length > 0
    ? session.groupScores
    : null;
  const scores = rawGroupScores || session?.marathonGlobalScores || {};
  const hasParticipated = Object.entries(scores).some(
    ([k, v]) => String(v.userId || k) === String(userId)
  );

  if (!hasParticipated) {
    const toast = "ℹ️ Siz ushbu testda qatnashmagansiz. Keyingi safar sizni ham kutamiz!";
    return ctx.answerCbQuery(toast, { show_alert: true });
  }

  const analysis = generatePersonalAnalysis(userId, session);

  let replyMarkup = undefined;
  try {
    const widgetService = require("../services/widgetService");
    const baseUrl = String(APP_URL || '').replace(/\/+$/, "");
    if (baseUrl && widgetService.isWidgetEngineEnabled(userId)) {
      const top3Sorted = sortGroupScores(scores).slice(0, 3);
      const token = widgetService.createWidgetToken(userId, "podium", {
        chatId,
        top3: top3Sorted.map((t) => ({
          name: t.name,
          score: t.correct,
          timeFormatted: `${((t.totalTimeMs || 0) / 1000).toFixed(1)}s`,
        })),
        personal: {
          rank: analysis.rank,
          total: analysis.total,
          percentile: analysis.percentile,
          correct: analysis.correct,
          wrong: analysis.wrong,
          totalAnswered: analysis.totalAnswered,
          totalQuestions: analysis.totalQuestions,
          accuracy: analysis.accuracy,
          timeFormatted: analysis.timeFormatted,
          advice: analysis.ghostCoachAdvice,
        },
      });
      const widgetUrl = `${baseUrl}/widget/${token}`;
      if (widgetService.isValidWebAppUrl(widgetUrl)) {
        replyMarkup = {
          inline_keyboard: [
            [
              {
                text: "🏛 3D Radar & Shohsupani ochish",
                web_app: { url: widgetUrl },
              },
            ],
          ],
        };
      }
    }
  } catch {}

  const alertSummary = `📊 O'rin: ${analysis.rankStr} (${analysis.percentile}) | ✅ ${analysis.correct} | ❌ ${analysis.wrong}\n\n${analysis.ghostCoachAdvice}`.replace(/<[^>]*>/g, "");

  try {
    const ephemeralOpts = {
      parse_mode: "HTML",
      ephemeral_message_parameters: {
        target_user_id: userId,
      },
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    };

    if (ctx.telegram?.sendMessage && chatId) {
      await ctx.telegram.sendMessage(chatId, analysis.text, ephemeralOpts);
      await ctx.answerCbQuery().catch(() => {});
      return;
    }
  } catch (err) {
    // Real Telegram guruhlarida web_app tugma guruhga yuborilganda BUTTON_TYPE_INVALID beradi.
    // Shu sababli to'liq tahlil va 3D WebApp tugmasini foydalanuvchining shaxsiy lichkasiga (userId) yuboramiz:
    let sentToDm = false;
    if (ctx.telegram?.sendMessage && userId && String(chatId) !== String(userId)) {
      try {
        await ctx.telegram.sendMessage(userId, analysis.text, {
          parse_mode: "HTML",
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
        sentToDm = true;
      } catch {}
    }
    if (sentToDm) {
      await ctx.answerCbQuery("📊 Batafsil tahlil va 3D Shohsupa shaxsiy xabaringizga (lichkaga) yuborildi!", { show_alert: true }).catch(() => {});
    } else {
      await ctx.answerCbQuery(alertSummary.slice(0, 195), { show_alert: true }).catch(() => {});
    }
  }
}

// ─── TESTNI YAKUNLASH VA NATIJALARNI HISOBLASH ─────────────────
async function finishTest(chatId, telegram) {
  let isMarathonContinuing = false;
  // Unified mutex `poll:${chatId}` prevents answer/timeout/finish races (Q-19)
  const unlock = await mutex.lock(`poll:${chatId}`);
  let session;
  try {
    session = await sessionService.getActiveTest(chatId);
    if (!session || session.finished || session.isFinished) return;
    session.finished = true;
    session.isFinished = true;
    session.questionState = QUIZ_STATES.FINISHED;
    bumpRevision(session);
    await sessionService.setActiveTest(chatId, session);
  } finally {
    unlock();
  }

  await cancelSessionTimer(session, chatId);

  // BUG-07: Agar ochiq poll qolgan bo'lsa (masalan /stop bosilganda), uni yopamiz
  if (session.msgId) {
    await safeStopPoll(telegram, chatId, session.msgId); // telegram.stopPoll(chatId, session.msgId)
  }

  await activePollsCache.delete(session.pollId);
  if (session.chatType !== "private") {
    const atomicScores = await groupScoreStore.loadGroupScores({ attemptId: session.attemptId, chatId });
    const groupEntry = await groupTestCache.get(chatId);
    if (atomicScores && Object.keys(atomicScores).length > 0) {
      session.groupScores = atomicScores;
    } else if (groupEntry) {
      session.groupScores = groupEntry.scores;
    }
    await groupTestCache.delete(chatId);
    await groupScoreStore.clearGroupScores({ attemptId: session.attemptId, chatId });
  }
  const tId = session.testId;
  const sid = String(tId);
  const tName = resolveTestName(tId, session.blockName);
  const subjName = SUBJECTS[session.subjectKey] || session.subjectKey;
  // Q-06: Pause davrini hisoblamasdan faqat faol test vaqtini hisoblaymiz
  const elapsed = computeActiveElapsedSeconds(session);
  const time = `${Math.floor(elapsed / 60)
    .toString()
    .padStart(2, "0")}:${(elapsed % 60).toString().padStart(2, "0")}`;

  const resultId = session.attemptId || generateAttemptId();
  const pendingOpId = generateOpId();
  let text;
  let buttons = [];

  try {
    if (session.chatType === "private") {
      // ─── SHAXSIY TEST YAKUNI ───
      // Q-08/Q-09: Xatolar va metadata resultId (attemptId) bilan alohida saqlanadi
      const isUgc = String(tId).startsWith('ugc_') || Boolean(session.creatorId) || Boolean(session.subjectId) || Boolean(session.isUgc);
      const metaPayload = JSON.stringify({
        subjectKey: session.subjectKey,
        testId: tId,
        blockName: tName,
        correct: session.correct,
        wrong: session.wrong,
        isUgc: isUgc,
        subjectId: session.subjectId || null,
        resultId,
      });
      await redisConnection.set(`mistakes_meta:${chatId}`, metaPayload, "EX", 3600).catch(() => { });
      await redisConnection.set(`mistakes_meta:${chatId}:${resultId}`, metaPayload, "EX", 3600).catch(() => { });

      if (Array.isArray(session.mistakes) && session.mistakes.length > 0) {
        await lastMistakesCache.set(chatId, session.mistakes).catch(() => { });
        await redisConnection.set(`mistakes:${chatId}:${resultId}`, JSON.stringify(session.mistakes), "EX", 3600).catch(() => { });
      } else {
        // Q-08: Xatosiz yangi testdan keyin eski tahlil keshda qolmasin
        await lastMistakesCache.clear(chatId).catch(() => {});
      }

      const answeredTotal = session.correct + session.wrong;
      const totalQuestions = session.sessionQuestions.length || answeredTotal;
      const technicalSkipped = Number(session.technicalSkipped) || 0;
      const skipped = Math.max(0, totalQuestions - answeredTotal - technicalSkipped);
      const pct = safePercent(session.correct, totalQuestions);

      let statsNotice = "";
      if (answeredTotal > 0) {
        try {
          const statsOutcome = await dbService.updateUserStats(
            chatId,
            session.correct,
            session.wrong + skipped,
            session.subjectKey,
            tId,
            session.mistakes,
            {
              subjectId: session.subjectId || null,
              subjectKey: session.subjectKey || null,
              sourceType: isUgc ? 'ugc' : 'official',
              eventId: resultId,
            },
          );
          if (statsOutcome?.outcome === 'PENDING') {
            statsNotice = `\n\n⏳ <i>Natijangiz navbatga olindi va baza tiklanishi bilan avtomatik saqlanadi.</i>`;
          } else if (statsOutcome?.outcome === 'FAILED') {
            statsNotice = `\n\n⚠️ <i>Natijani bazaga saqlashda vaqtinchalik xatolik yuz berdi.</i>`;
          }
        } catch (e) {
          console.error("Stats update error:", e.message);
          statsNotice = `\n\n⚠️ <i>Natijani bazaga saqlashda vaqtinchalik xatolik yuz berdi.</i>`;
        }
      }

      if (session.shelfFolder) {
        dbService.saveTestToShelf(chatId, session.shelfFolder, {
          testId: tId,
          testName: session.blockName || tName,
          subject: session.subjectKey,
          subjectId: session.subjectId || null,
          creatorId: session.creatorId || null,
          isUgc: Boolean(session.isUgc),
          questions: session.sessionQuestions,
          progress: {
            current_index: totalQuestions,
            correct: session.correct || 0,
            mistakes: session.mistakes || [],
          },
        }).catch(() => {});
      }

      // Telemetry
      logger.info("test:finish", {
        chatId,
        attemptId: resultId,
        subject: session.subjectKey,
        testId: tId,
        correct: session.correct,
        wrong: session.wrong,
        skipped,
        technicalSkipped,
        percent: pct,
        elapsed,
      });

      // Dinamik va motivatsion xabarlar
      let funFeedback;
      if (pct === 100) {
        funFeedback = `\n\n🔥 <b>Super-Miya!</b> Siz shunchaki yonayapsiz! 100% to'g'ri javob. Barcha savollarni «chaqib» tashladingiz! 🏆`;
      } else if (pct >= 80) {
        funFeedback = `\n\n😎 <b>Ajoyib natija!</b> Siz deyarli ustoz darajasidasiz. Yana ozgina harakat qilsangiz, 100% lik marra sizniki bo'ladi! 🚀`;
      } else if (pct >= 50) {
        funFeedback = `\n\n👍 <b>Yomon emas, lekin...</b> siz bundan ham zo'riga qodirsiz! O'tkazib yuborilgan «zarbalarni» qayta ishlab chiqamizmi? 🥊\n\n👇 Quyidagi <b>«🔄 Xatolar ustida ishlash»</b> tugmasini bosing.`;
      } else {
        funFeedback = `\n\n😅 <b>Oups...</b> Bugun yulduzlar siz tomonda emas shekilli. Taslim bo'lish yo'q! Xatolarni qayta ishlab, tezda «qasos» oling! ⚔️\n\n👇 Quyidagi <b>«🔄 Xatolar ustida ishlash»</b> tugmasini bosing.`;
      }

      const techLine = technicalSkipped > 0
        ? `⚠️ Texnik skip: <b>${technicalSkipped} ta</b>\n`
        : "";

      text =
        `🏁 <b>Test Yakunlandi!</b>\n\n` +
        `📚 ${escapeHtml(subjName)} — ${escapeHtml(tName)}\n` +
        `${progressBar(Math.round(pct), 100)}\n\n` +
        `━━━━━━━━━━━━━━━━\n` +
        `✅ To'g'ri:    <b>${session.correct} ta</b>\n` +
        `❌ Xato:       <b>${session.wrong} ta</b>\n` +
        `⏭ O'tkazildi: <b>${skipped} ta</b>\n` +
        techLine +
        `━━━━━━━━━━━━━━━━\n\n` +
        `🎯 Natija: <b>${pct}%</b> — ${grade(pct)}\n` +
        `⏱ Vaqt: <b>${time}</b>` +
        funFeedback +
        statsNotice;

      let saveTestId = tId;
      if (saveTestId === "mock" || saveTestId === "adaptive" || saveTestId === "retry") {
        saveTestId = `${saveTestId}_${Date.now()}`;
      }
      const shelfData = {
        pendingOpId,
        attemptId: session.attemptId || null,
        testId: saveTestId,
        testName: tName,
        subject: session.subjectKey,
        subjectId: session.subjectId || null,
        creatorId: session.creatorId || null,
        isUgc,
        questions: session.sessionQuestions || [],
        progress: {
          current_index: session.sessionQuestions.length,
          correct: session.correct || 0,
          mistakes: session.mistakes || [],
        },
      };

      const shelfSerialized = JSON.stringify(shelfData);
      await redisConnection
        .set(`shelf_pending:${chatId}:${pendingOpId}`, shelfSerialized, "EX", 86400)
        .catch((e) => console.error("Redis shelf op save error:", e));
      await redisConnection
        .set(`shelf_pending:${chatId}`, shelfSerialized, "EX", 86400)
        .catch((e) => console.error("Redis shelf save error:", e));

      // 🔴 FIX: ReferenceError ning oldi olindi va to'g'ri hisob-kitob kiritildi
      const mistakesCount = (session.mistakes || []).length;
      buttons = await buildFinishButtons(tId, session.subjectKey, mistakesCount, { ...session, chatId }, { resultId, pendingOpId });
    } else {
      // Q-14: Marafon bloklari sonini to'g'ri hisoblash
      if (session.isMarathon) {
        session.completedBlocksCount = (Number(session.completedBlocksCount) || 0) + (session.forceStopped && (session.qIdx || 0) === 0 ? 0 : 1);
      }

      // Marafon bo'lsa, oraliq natijalarni global reytingga qo'shamiz
      if (session.isMarathon) {
        if (!session.marathonGlobalScores) session.marathonGlobalScores = {};
        for (const [uid, sc] of Object.entries(session.groupScores || {})) {
          if (!session.marathonGlobalScores[uid]) {
            session.marathonGlobalScores[uid] = {
              userId: uid,
              name: sc.name,
              correct: 0,
              wrong: 0,
              totalTimeMs: 0,
              mistakes: [],
            };
          }
          session.marathonGlobalScores[uid].correct += sc.correct;
          session.marathonGlobalScores[uid].wrong += sc.wrong;
          session.marathonGlobalScores[uid].totalTimeMs =
            (session.marathonGlobalScores[uid].totalTimeMs || 0) + (sc.totalTimeMs || 0);
          if (Array.isArray(sc.mistakes)) {
            session.marathonGlobalScores[uid].mistakes =
              (session.marathonGlobalScores[uid].mistakes || []).concat(sc.mistakes);
          }
        }
      }

      // Qaysi reytingni ko'rsatishni aniqlaymiz (Oraliq yoki Yakuniy)
      const scoresToUse =
        session.isMarathon &&
          session.currentBlockIdx >= session.marathonBlocks.length - 1
          ? session.marathonGlobalScores
          : session.isMarathon
            ? session.groupScores
            : session.groupScores;

      const targetUserId = session.initiatorId || session.creatorId || session.userId || null;
      const isPodiumEnabled = featureFlagService.isFeatureEnabledSync('FEATURE_TOP3_PODIUM', targetUserId, { chatId, isGroup: true });
      const medals = ["🥇", "🥈", "🥉", "4️⃣", "5️⃣"];

      let body = "";
      if (isPodiumEnabled) {
        const podiumRes = formatPublicPodium(scoresToUse);
        body = podiumRes.body;
      } else {
        const sortedEntries = sortGroupScores(scoresToUse || {});
        body = formatLeaderboardLinesSafe(sortedEntries, medals, 2800, 25);
      }

      // MARAFON: Agar hali bloklar qolgan bo'lsa
      if (
        session.isMarathon &&
        session.currentBlockIdx < session.marathonBlocks.length - 1 &&
        !session.forceStopped
      ) {
        session.currentBlockIdx++;
        const nextBlock = session.marathonBlocks[session.currentBlockIdx];
        const { prepareShuffledQuestions } = require("../core/questionUtils");
        const { loadMarathonBlockQuestions } = require("../domain/quiz/marathonBlockRefs");
        const nextRawQuestions = await loadMarathonBlockQuestions(nextBlock, {
          subjectKey: session.subjectKey,
        });
        session.sessionQuestions = prepareShuffledQuestions(nextRawQuestions);
        session.testId = nextBlock.id || nextBlock.test_id;
        session.blockName = nextBlock.block_name;
        session.qIdx = 0;
        session.consecutiveTimeouts = 0;
        session.pollId = null;
        session.msgId = null;
        session.groupScores = {};
        session.finished = false;
        session.isFinished = false;
        session.questionState = "PREPARING";
        session.transitionLock = null;
        bumpRevision(session);

        await sessionService.setActiveTest(chatId, session);

        text = `🏁 <b>${session.currentBlockIdx}-Blok Yakunlandi!</b>\n\n🏆 <b>Bu blok bo'yicha oraliq natijalar:</b>\n${body}\n\n⏳ <i>Keyingi navbat: <b>${escapeHtml(nextBlock.block_name)}</b></i>`;
        text = truncateText(text, 4000);

        const interButtons = [];
        if (isPodiumEnabled) {
          interButtons.push([
            {
              text: "📊 Mening Tahlilim (Faqat Menga)",
              callback_data: safeCallbackData(`my_group_quiz_result:${resultId}`, 64),
            },
          ]);
        }
        interButtons.push([
          {
            text: "▶️ Keyingi blokni boshlash",
            callback_data: "room_next_block",
          },
        ]);

        const interOpts = {
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: interButtons,
          },
        };
        if (session.messageThreadId) interOpts.message_thread_id = session.messageThreadId;
        await telegram.sendMessage(chatId, text, interOpts);

        // 5 daqiqalik marafon avto-finish taymeri (BUG-07 / Q-13 fix)
        try {
          const { quizTimerQueue } = require("../jobs/queues");
          await quizTimerQueue.add(
            "timeout",
            {
              chatId,
              qIdx: -1,
              isMarathonWait: true,
              attemptId: session.attemptId || null,
              expectedBlockIdx: session.currentBlockIdx,
            },
            { jobId: `marathon_wait:${chatId}:${session.currentBlockIdx}`, delay: 5 * 60 * 1000, removeOnComplete: true }
          );
        } catch {}

        isMarathonContinuing = true;
        return; // Sessiyani o'chirmaymiz
      } else {
        // YAKUNIY REYTING (Oddiy blok yoki Marafon oxiri)
        const botUsername = await getCachedBotUsername(telegram);
        let targetLink = '';
        const isUgc = String(tId).startsWith('ugc_') || Boolean(session.creatorId) || Boolean(session.subjectId);
        if (isUgc) {
          if (session.isMarathon) {
            const mSubjId = session.subjectId || session.marathonBlocks?.[0]?.subject_id || session.marathonBlocks?.[0]?.test_id || 1;
            targetLink = buildShareLink(botUsername, 's', mSubjId, true);
          } else {
            const rawTestId = String(tId).startsWith('ugc_') ? parseInt(String(tId).replace('ugc_', ''), 10) : tId;
            targetLink = buildShareLink(botUsername, 't', rawTestId, true);
          }
        } else {
          // Rasmiy test havolasi
          if (session.isMarathon) {
            targetLink = `https://t.me/${botUsername}?startgroup=offs_${session.subjectKey}`;
          } else {
            targetLink = `https://t.me/${botUsername}?startgroup=offt_${session.subjectKey}_${tId}`;
          }
        }
        const shareLink = `https://t.me/share/url?url=${encodeURIComponent(targetLink)}&text=${encodeURIComponent("🏆 Bizning guruh reytingimiz chiroyli chiqdi! Siz ham do'stlar bilan o'ynang.")}`;

        if (session.isMarathon) {
          let globalBody;
          if (isPodiumEnabled) {
            const res = formatPublicPodium(session.marathonGlobalScores);
            globalBody = res.body;
          } else {
            const globalEntries = sortGroupScores(session.marathonGlobalScores || {});
            globalBody = formatLeaderboardLinesSafe(globalEntries, medals, 2800, 25);
          }
          const totalBlocks = Array.isArray(session.marathonBlocks) ? session.marathonBlocks.length : 0;
          const completedBlocks = Math.min(totalBlocks, Math.max(0, Number(session.completedBlocksCount) || 0));
          const blockSummary = session.forceStopped && completedBlocks < totalBlocks
            ? `Yakunlandi: <b>${completedBlocks} / ${totalBlocks} ta blok</b> (erta to'xtatildi)`
            : `Jami: <b>${completedBlocks || totalBlocks} ta blok</b> o'ynaldi`;
          text = `🏆 <b>MARAFON YAKUNLANDI!</b>\n\n📚 Fan: <b>${escapeHtml(subjName)}</b>\n${blockSummary}\n⏱ Umumiy vaqt: <b>${time}</b>\n\n👑 <b>YAKUNIY CHEMPIONLAR REYTINGI:</b>\n${globalBody}`;
        } else {
          text = `🏁 <b>Musobaqa Yakunlandi!</b>\n\n📚 Fan: <b>${escapeHtml(subjName)}</b>\n🔖 Blok: <b>${escapeHtml(tName)}</b>\n⏱ Vaqt: <b>${time}</b>\n\n🏆 <b>Yakuniy Reyting:</b>\n${body}`;
        }

        buttons = [];
        if (isPodiumEnabled) {
          buttons.push([
            Markup.button.callback(
              "📊 Mening Tahlilim (Faqat Menga)",
              safeCallbackData(`my_group_quiz_result:${resultId}`, 64),
            ),
          ]);
        }
        buttons.push([
          Markup.button.url(
            "↗️ Do'stlarga maqtanib qo'yish (Ulashish)",
            shareLink,
          ),
        ]);
      }
    }

    text = truncateText(text, 4000);
    const finishOpts = {
      parse_mode: "HTML",
      ...Markup.inlineKeyboard(buttons),
    };
    if (session.messageThreadId) finishOpts.message_thread_id = session.messageThreadId;

    await telegram.sendMessage(chatId, text, finishOpts);
  } catch (e) {
    console.error(`finishTest send error [${chatId}]:`, e.message);
  } finally {
    if (session?.chatType !== "private" && session) {
      lastGroupQuizCache.set(chatId, session);
      const serialized = JSON.stringify(session);
      await redisConnection.set(`last_group_quiz:${chatId}`, serialized, "EX", 86400).catch(() => {});
      await redisConnection.set(`last_group_quiz:${chatId}:${resultId}`, serialized, "EX", 86400).catch(() => {});
    }
    if (session?.pollId)
      await sessionService.deletePollChat(session.pollId).catch(() => { });
    if (!isMarathonContinuing) {
      await sessionService.deleteActiveTest(chatId).catch(() => { });
    }
  }
}

async function handlePollAnswer(pollAnswer, telegram) {
  const pollId = pollAnswer.poll_id;

  // Agar foydalanuvchi ovozini bekor qilgan (retract) bo'lsa, option_ids bo'sh bo'ladi
  if (!pollAnswer.option_ids || pollAnswer.option_ids.length === 0) {
    return;
  }

  // Avval chatId ni aniqlaymiz (faqat lock olish uchun); barcha holat tekshiruvlari LOCK ICHIDA qayta bajariladi!
  const peekPoll = await activePollsCache.get(pollId);
  const peekChatId = peekPoll?.chatId ?? await sessionService.getPollChat(pollId);
  if (!peekChatId) return;

  const unlockGroup = await mutex.lock(`poll:${peekChatId}`);
  let shouldSendNextPrivate = false;
  let privateNextMeta = null;
  try {
    const cachedPoll = await activePollsCache.get(pollId);
    const session = await sessionService.getActiveTest(peekChatId);

    if (cachedPoll) {
      const { chatId, correct_index, qData } = cachedPoll;

      // BUG-007 / Q-16: Lock ichida poll va sessiya holatini qayta tekshiramiz
      if (session && !canProcessPollAnswer(session, {
        attemptId: cachedPoll.attemptId || null,
        pollId,
        expectedIdx: cachedPoll.qIdx ?? null,
      })) {
        return;
      }

      const voter = pollAnswer.user || pollAnswer.voter_chat;
      if (!voter) return;
      const uId = voter.id;

      // Guruh testida bitta foydalanuvchi bir savolga faqat 1 marta ovoz berishi mumkin (dublyajni oldini olish)
      const isFirstVote = await groupScoreStore.claimVote(pollId, uId);
      if (!isFirstVote) {
        return;
      }

      const isCorrect = pollAnswer.option_ids[0] === correct_index;
      const uName = pollAnswer.user
        ? [pollAnswer.user.first_name, pollAnswer.user.last_name]
            .filter(Boolean)
            .join(" ") || "Talaba"
        : (pollAnswer.voter_chat?.title || "Kanal");
      userNameCache.set(uId, uName);

      const responseTimeMs = cachedPoll.sentAt ? Math.max(0, Date.now() - cachedPoll.sentAt) : 0;
      const mistakeObj = isCorrect ? null : {
        questionId: qData.questionId || cachedPoll.questionId || null,
        question: qData.question,
        correct_ans: qData.correct_text || qData.options[qData.correct_index],
        wrong_ans: qData.options[pollAnswer.option_ids[0]],
        options: qData.options,
        correct_index: qData.correct_index,
        category: qData.category || qData.topic || null,
      };

      // BUG-008: Redis Hash/Set atomik hisoblagich (multi-instance xavfsiz)
      await groupScoreStore.recordGroupAnswer({
        attemptId: session?.attemptId || cachedPoll.attemptId || null,
        chatId,
        userId: uId,
        userName: uName,
        isCorrect,
        responseTimeMs,
        mistake: mistakeObj,
      });

      // Backward-compatible groupTestCache sync (existing tests inspect groupTestCache)
      let groupEntry = await groupTestCache.get(chatId);
      if (!groupEntry) {
        groupEntry = { scores: {} };
      }
      if (!groupEntry.scores[uId]) {
        groupEntry.scores[uId] = {
          userId: uId,
          name: uName,
          correct: 0,
          wrong: 0,
          totalTimeMs: 0,
          mistakes: [],
        };
      }
      const sc = groupEntry.scores[uId];
      if (typeof sc.totalTimeMs !== "number") sc.totalTimeMs = 0;
      sc.totalTimeMs += responseTimeMs;
      if (isCorrect) {
        sc.correct++;
      } else {
        sc.wrong++;
        sc.mistakes.push(mistakeObj);
      }
      await groupTestCache.set(chatId, groupEntry);

      // Guruh testida barcha kutish zalida ro'yxatdan o'tganlar javob berganini tekshiramiz
      const voterCount = await groupScoreStore.getVoterCount(pollId);

      // Agar Kutish zalida "Avto-o'tish" O'CHIRILGAN bo'lsa, 30 soniyalik taymer o'zi yakunlaydi (BUG-06 fix):
      if (!cachedPoll.autoAdvance) {
        return;
      }

      // Agar "Avto-o'tish" YOQILGAN bo'lsa, ro'yxatdan o'tgan qatnashchilarni sanaymiz:
      const readySet = Array.isArray(cachedPoll.readyUserIds) && cachedPoll.readyUserIds.length > 0
        ? new Set(cachedPoll.readyUserIds.map(String))
        : null;

      let readyVoterCount = 0;
      if (readySet) {
        if (readySet.has(String(uId))) {
          // Recorded in Redis set `poll_ready_voters:${pollId}` via groupScoreStore
          await groupScoreStore.recordReadyVote(pollId, uId);
        }
        readyVoterCount = await groupScoreStore.getReadyVoterCount(pollId);
      } else {
        readyVoterCount = voterCount;
      }

      const expCount = readySet ? readySet.size : (cachedPoll.expectedParticipantsCount || 0);
      if (expCount < 2) return;
      if (expCount >= 2 && voterCount < expCount) return;
      if (readySet && readyVoterCount < expCount) return;
      if (
        session &&
        session.status !== "paused" &&
        !session.finished &&
        !session.isFinished &&
        session.pollId === pollId &&
        (session.expectedParticipantsCount >= 2 || (readySet && readySet.size >= 2)) &&
        readyVoterCount >= (readySet ? readySet.size : session.expectedParticipantsCount) &&
        session.transitionLock !== session.qIdx &&
        session.questionState !== QUIZ_STATES.TRANSITIONING
      ) {
        session.transitionLock = session.qIdx;
        session.questionState = QUIZ_STATES.TRANSITIONING;
        session.consecutiveTimeouts = 0;
        session.qIdx++;
        const expectedRev = bumpRevision(session);
        const expectedAttemptId = session.attemptId || null;
        await sessionService.setActiveTest(chatId, session);

        await cancelSessionTimer(session, chatId);
        await activePollsCache.delete(pollId);
        await sessionService.deletePollChat(pollId).catch(() => {});
        await safeStopPoll(telegram, chatId, session.msgId);

        const expectedNextIdx = session.qIdx;
        const advanceTimer = setTimeout(async () => {
          let unlockNext;
          try {
            unlockNext = await mutex.lock(`poll:${chatId}`);
            const freshSession = await sessionService.getActiveTest(chatId);
            if (!freshSession || freshSession.finished || freshSession.status === 'paused') return;
            if (expectedAttemptId && freshSession.attemptId && freshSession.attemptId !== expectedAttemptId) return;
            if (freshSession.revision && expectedRev && freshSession.revision !== expectedRev) return;
            if (freshSession.qIdx !== expectedNextIdx) return;
            freshSession.questionState = QUIZ_STATES.ACTIVE;
            await sendNextQuestion(chatId, telegram);
          } catch (err) {
            logger.error('handlePollAnswer delayed sendNextQuestion error:', { chatId, error: err?.message });
          } finally {
            if (unlockNext) unlockNext();
          }
        }, 1000);
        if (advanceTimer.unref) advanceTimer.unref();
      }
      return;
    }

    // ─── SHAXSIY TEST JAVOBI (unified poll lock ichida) ───
    if (!session || session.chatType !== "private") return;
    if (!canProcessPollAnswer(session, { pollId })) return;

    // Race condition guard
    if (session.transitionLock === session.qIdx || session.questionState === QUIZ_STATES.TRANSITIONING) {
      return;
    }
    session.transitionLock = session.qIdx;
    session.questionState = QUIZ_STATES.TRANSITIONING;
    bumpRevision(session);
    await sessionService.setActiveTest(peekChatId, session);

    const qData = session.sessionQuestions[session.qIdx];
    const isCorrect = pollAnswer.option_ids[0] === qData.correct_index;
    const voter = pollAnswer.user || pollAnswer.voter_chat;
    const uId = voter ? voter.id : peekChatId;
    const uName = pollAnswer.user
      ? [pollAnswer.user.first_name, pollAnswer.user.last_name]
          .filter(Boolean)
          .join(" ") || "Talaba"
      : (pollAnswer.voter_chat?.title || "Talaba");
    userNameCache.set(uId, uName);

    session.consecutiveTimeouts = 0;
    await safeStopPoll(telegram, peekChatId, session.msgId);
    await sessionService.deletePollChat(pollId).catch(() => {});
    await cancelSessionTimer(session, peekChatId);

    if (isCorrect) {
      session.correct++;
    } else {
      session.wrong++;
      session.mistakes.push({
        questionId: qData.questionId || null,
        question: qData.question,
        correct_ans: qData.correct_text || qData.options[qData.correct_index],
        wrong_ans: qData.options[pollAnswer.option_ids[0]],
        options: qData.options,
        correct_index: qData.correct_index,
      });
    }

    session.qIdx++;
    const nextRev = bumpRevision(session);
    await sessionService.setActiveTest(peekChatId, session);
    shouldSendNextPrivate = true;
    privateNextMeta = {
      attemptId: session.attemptId || null,
      expectedNextIdx: session.qIdx,
      expectedRev: nextRev,
    };
  } finally {
    unlockGroup();
  }

  // 600ms pauzani lock tashqarisida kutamiz (/stop yoki boshqa update'lar bloklanmasligi uchun)
  if (shouldSendNextPrivate && privateNextMeta) {
    await new Promise(r => setTimeout(r, 600));
    const unlockNext = await mutex.lock(`poll:${peekChatId}`);
    try {
      const freshSession = await sessionService.getActiveTest(peekChatId);
      if (!freshSession || freshSession.finished || freshSession.isFinished || freshSession.status === 'paused') return;
      if (privateNextMeta.attemptId && freshSession.attemptId && freshSession.attemptId !== privateNextMeta.attemptId) return;
      if (freshSession.revision && privateNextMeta.expectedRev && freshSession.revision !== privateNextMeta.expectedRev) return;
      if (freshSession.qIdx !== privateNextMeta.expectedNextIdx) return;
      await sendNextQuestion(peekChatId, telegram);
    } finally {
      unlockNext();
    }
  }
}

async function questionTimeout(chatId, expectedIdx, pollId, telegram, attemptId = null) {
  // BUG-007 / Q-16: Lock OLISHdan oldin activePollsCache o'chirilmaydi!
  const unlock = await mutex.lock(`poll:${chatId}`);
  try {
    const session = await sessionService.getActiveTest(chatId);
    if (!canProcessTimeout(session, { attemptId, pollId, expectedIdx })) {
      return;
    }

    session.transitionLock = expectedIdx;
    session.questionState = QUIZ_STATES.TRANSITIONING;
    bumpRevision(session);
    await sessionService.setActiveTest(chatId, session);

    await activePollsCache.delete(pollId);
    await safeStopPoll(telegram, chatId, session.msgId);
    await sessionService.deletePollChat(pollId).catch(() => {});

    const qData = session.sessionQuestions[expectedIdx];
    session.qIdx++;

    if (session.chatType === "private") {
      session.wrong++;
      session.consecutiveTimeouts++;
      session.mistakes.push({
        questionId: qData.questionId || null,
        question: qData.question,
        correct_ans: qData.correct_text || qData.options[qData.correct_index],
        wrong_ans: "⏳ Vaqt tugadi",
        options: qData.options,
        correct_index: qData.correct_index,
      });

      if (
        session.consecutiveTimeouts >= 2 &&
        session.qIdx < session.sessionQuestions.length
      ) {
        const remaining = session.sessionQuestions.length - session.qIdx;
        pauseSessionTiming(session);
        await sessionService.setActiveTest(chatId, session);
        const resumeCb = session.attemptId ? safeCallbackData(`resume_test:${session.attemptId}`, 64) : "resume_test";
        const finishCb = session.attemptId ? safeCallbackData(`force_finish:${session.attemptId}`, 64) : "force_finish";
        await telegram.sendMessage(
          chatId,
          `⏸ <b>Ouu, qayerdasiz?</b> ☕️\n\n` +
          `Ketma-ket 2 ta savol o'tib ketdi. Qahva ichgani ketdingizmi?\n\n` +
          `Xavotir olmang, test avtomatik pauza qilindi. Qachon tayyor bo'lsangiz, davom etamiz!\n\n` +
          `━━━━━━━━━━━━━━━━\n` +
          `📊 <b>Joriy natija:</b>\n` +
          `✅ To'g'ri: <b>${session.correct} ta</b>\n` +
          `❌ Xato:    <b>${session.wrong} ta</b>\n` +
          `📌 Qolgan:  <b>${remaining} ta savol</b>\n` +
          `━━━━━━━━━━━━━━━━`,
          {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([
              [Markup.button.callback("▶️ Davom etaman", resumeCb)],
              [Markup.button.callback("🏁 Yakunlash", finishCb)],
            ]),
          },
        );
        return;
      }
    }

    if (session.chatType !== "private") {
      const voterCount = await groupScoreStore.getVoterCount(pollId);
      if (voterCount === 0) {
        session.consecutiveTimeouts = (session.consecutiveTimeouts || 0) + 1;
      } else {
        session.consecutiveTimeouts = 0;
      }

      if (session.consecutiveTimeouts >= 3) {
        await telegram.sendMessage(
          chatId,
          `🛑 <b>Musobaqa to'xtatildi!</b>\n\nKetma-ket 3 ta savolga hech kim javob bermagani sababli test avtomatik yakunlandi.`,
          { parse_mode: "HTML" }
        ).catch(() => {});
        await sessionService.setActiveTest(chatId, session);
        // Release poll lock before calling finishTest (avoids deadlock under unified lock)
        unlock();
        return finishTest(chatId, telegram);
      }
    }

    bumpRevision(session);
    await sessionService.setActiveTest(chatId, session);
    await sendNextQuestion(chatId, telegram);
  } finally {
    unlock();
  }
}

function sweepQuizCaches() {
  try { localActivePolls.sweep(); } catch {}
  try { localGroupCache.sweep(); } catch {}
  try { lastGroupQuizCache.sweep(); } catch {}
  try { groupScoreStore.sweepGroupScoreCaches(); } catch {}
}

module.exports = {
  sendNextQuestion,
  finishTest,
  handlePollAnswer,
  questionTimeout,
  lastMistakesCache,
  resolveTestName,
  groupTestCache,
  activePollsCache,
  buildFinishButtons,
  cancelSessionTimer,
  scheduleLocalQuestionTimer,
  clearLocalQuestionTimer,
  _localQuestionTimers: localQuestionTimers,
  sweepQuizCaches,
  // 3D Podium & Ephemeral Knowledge Radar
  sortGroupScores,
  formatPublicPodium,
  generateGhostCoachAdvice,
  generatePersonalAnalysis,
  cbMyGroupQuizResult,
  lastGroupQuizCache,
  getLastGroupQuiz,
};
