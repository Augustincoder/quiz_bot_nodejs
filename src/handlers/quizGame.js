"use strict";
const redisConnection = require("../services/redisService");
const { Markup } = require("telegraf");
const mutex = require("../core/mutex");
const { SUBJECTS } = require("../config/config");
const dbService = require("../services/dbService");
const aiService = require("../services/aiService");
const aiRateLimiter = require("../services/aiRateLimiter");
const sessionService = require("../services/sessionService");
const {
  getBlocksKeyboard,
  getMainKeyboard,
} = require("../keyboards/keyboards");
const {
  prepareShuffledQuestions,
  shuffleArray,
  sampleQuestions,
  isValidQuizQuestion,
} = require("../core/questionUtils");
const {
  QUIZ_STATES,
  generateOpId,
  createQuizSessionFields,
  bumpRevision,
  pauseSessionTiming,
  resumeSessionTiming,
} = require("../domain/quiz/QuizStateMachine");
const {
  safeEdit,
  safeDelete,
  backToMainKb,
  parseSuffix,
  escapeHtml,
  safeAnswerCb,
  clearState,
  naturalSortBlocks,
  safeCallbackData,
  getCachedBotUsername,
} = require("../core/utils");

const {
  sendNextQuestion,
  finishTest,
  handlePollAnswer,
  questionTimeout,
  lastMistakesCache,
  groupTestCache,
  cancelSessionTimer,
  cbMyGroupQuizResult,
} = require("./coreQuiz");
const {
  cbRoomReady,
  cbRoomStart,
  cbRoomCancel,
  cbRoomNextBlock,
} = require("./groupQuizLogic");
const { cbAdaptiveTest, cbAdaptiveRun } = require("./adaptiveQuiz");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── OFFICIAL TEST SELECTION ─────────────────────────────────

async function cbOfficialTests(ctx) {
  clearState(ctx);
  await safeAnswerCb(ctx);
  const memDb = require("../core/bot").memoryDb;
  const buttons = Object.entries(SUBJECTS).map(([k, v]) => {
    const blocks = memDb[k] || {};
    const qCount = Object.values(blocks).reduce(
      (s, b) => s + (b.questions || []).length,
      0,
    );
    return [
      Markup.button.callback(
        `📘 ${v}  •  ${Object.keys(blocks).length} blok, ${qCount} savol`,
        `subj_${k}`,
      ),
    ];
  });
  buttons.push([Markup.button.callback("🏠 Asosiy Menyu", "back_to_main")]);
  await safeEdit(
    ctx,
    `📚 <b>Rasmiy Test Bazasi</b>\n\nProfessional tarzda tayyorlangan rasmiy test bloklari. Fan tanlang va bilimingizni sinab ko'ring!\n\n💡 <i>Har bir fanda Adaptiv test va Aralash (Mock Exam) rejimi mavjud.</i>`,
    { parse_mode: "HTML", ...Markup.inlineKeyboard(buttons) },
  );
}
async function sendWaitingRoomMessage(ctx, chatId, subjectKey, testId, qCount) {
  const room = (await sessionService.getWaitingRoom(chatId)) || {};
  let usersList = [];
  if (room.readyUsers) {
    if (Array.isArray(room.readyUsers)) {
      usersList = room.readyUsers.map((u) => (typeof u === "string" ? u : u.name || "Foydalanuvchi"));
    } else if (typeof room.readyUsers === "object") {
      usersList = Object.values(room.readyUsers).map((u) => (typeof u === "string" ? u : u.name || "Foydalanuvchi"));
    }
  }
  const isAuto = room.autoAdvance !== false;
  const autoModeText = isAuto
    ? '⚡ <b>Savol almashishi:</b> Hamma qatnashchilar javob berganda (Avto)'
    : '⏱ <b>Savol almashishi:</b> Faqat vaqt tugaganda (30 soniya)';

  const text =
    `🎯 <b>Kutish Zali</b>\n\n` +
    `📚 Fan: <b>${escapeHtml(subjectKey)}</b>\n` +
    `🔢 Savollar: <b>${qCount} ta</b>\n` +
    `${autoModeText}\n\n` +
    `👥 Qatnashchilar: ${usersList.length} ta\n` +
    (usersList.length
      ? usersList.map((name, i) => `<b>${i + 1}.</b> ${escapeHtml(name)}`).join("\n")
      : "<i>Hali hech kim yo'q</i>") +
    `\n\n<i>⚠️ Sozlamani o'zgartirish va testni boshlash faqat muallif (${escapeHtml(room.initiatorName || 'Muallif')}) yoki guruh adminiga ruxsat etilgan.</i>`;

  const buttons = [
    [Markup.button.callback("✋ Men ham qatnashaman", "room_ready")],
    [
      Markup.button.callback(
        isAuto ? "⚡ Avto-o'tish: YOQILGAN ✅" : "⏱ Avto-o'tish: O'CHIQ (30s) ❌",
        "room_toggle_auto",
      ),
    ],
    [
      Markup.button.callback("▶️ Boshlash", "room_start"),
      Markup.button.callback("❌ Bekor qilish", "room_cancel"),
    ],
  ];

  await ctx.telegram.sendMessage(chatId, text, {
    parse_mode: "HTML",
    ...Markup.inlineKeyboard(buttons),
  });
}

async function initAndStartTest(
  chatId,
  telegram,
  subjectKey,
  testId,
  testData,
  initiatorId,
  chatType,
) {
  if (chatType !== 'private') {
    const { groupTestCache } = require('./coreQuiz');
    await groupTestCache.delete(chatId);
  }
  const sessionQ = prepareShuffledQuestions(testData.questions || []);
  const subjName = SUBJECTS[subjectKey] || subjectKey;
  const blockName =
    testData.block_name ||
    (String(testId).startsWith("ugc_") ? "Maxsus Test" : `${testId}-Blok`);

  const isUgc = String(testId).startsWith("ugc_") || Boolean(testData?.creator_id) || Boolean(testData?.subject_id);
  const trackingFields = createQuizSessionFields({
    isUgc,
    segmentStartedAt: chatType === "private" ? null : Date.now(),
  });
  const attemptId = trackingFields.attemptId;

  await sessionService.setActiveTest(chatId, {
    ...trackingFields,
    chatType,
    initiatorId,
    subjectKey,
    testId,
    subjectId: testData?.subject_id || null,
    creatorId: testData?.creator_id || null,
    isUgc,
    blockName: blockName,
    sessionQuestions: sessionQ,
    qIdx: 0,
    startTime: Date.now(),
    pollId: null,
    msgId: null,
    correct: 0,
    wrong: 0,
    mistakes: [],
    consecutiveTimeouts: 0,
    groupScores: {},
    finished: false,
    status: "preparing",
    transitionLock: null,
    questionState: QUIZ_STATES.PREPARING,
    isMarathon: Boolean(testData?.isMarathon),
    marathonBlocks: Array.isArray(testData?.marathonBlocks) ? testData.marathonBlocks : [],
    currentBlockIdx: Number(testData?.currentBlockIdx) || 0,
  });

  if (chatType === "private") {
    const text = `📚 <b>Fan:</b> ${escapeHtml(subjName)}\n🔖 <b>Blok:</b> ${escapeHtml(blockName)}\n🔢 <b>Savollar:</b> ${sessionQ.length} ta\n\n🚀 <b>Testga tayyormisiz?</b>\nBoshlash uchun pastdagi tugmani bosing!`;

    await telegram.sendMessage(chatId, text, {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "▶️ Boshlash", callback_data: safeCallbackData(`user_ready_start:${attemptId}`, 64) },
            { text: "❌ Bekor qilish", callback_data: safeCallbackData(`force_finish:${attemptId}`, 64) },
          ],
        ],
      },
    });
  } else {
    // Guruh uchun darhol boshlash
    const session = await sessionService.getActiveTest(chatId);
    session.status = "running";
    session.startTime = Date.now();
    session.segmentStartedAt = Date.now();
    bumpRevision(session);
    await sessionService.setActiveTest(chatId, session);
    await sendNextQuestion(chatId, telegram);
  }
}
async function renderSubjectMenu(ctx, subjectKey) {
  const subjName = escapeHtml(SUBJECTS[subjectKey] || "Fan");
  const botUsername = ctx.botInfo?.username || await getCachedBotUsername(ctx.telegram, ctx);
  const userId = ctx.from?.id;

  // Eng tepasiga "Guruhda Marafon o'ynash" tugmasini qo'shamiz (keshni mutatsiya qilmasdan)
  const blocksKb = getBlocksKeyboard(subjectKey, 0, userId);
  const marathonBtnRow = [
    Markup.button.url(
      "🏃 Butun fanni Guruhda o'ynash (Marafon)",
      `https://t.me/${botUsername}?startgroup=offs_${subjectKey}`,
    ),
  ];
  const kbWithMarathon = {
    ...blocksKb,
    reply_markup: {
      ...(blocksKb.reply_markup || {}),
      inline_keyboard: [
        marathonBtnRow,
        ...((blocksKb.reply_markup?.inline_keyboard) || []),
      ],
    },
  };

  await safeEdit(
    ctx,
    `📚 <b>${subjName}</b>\n\nQuyidagi blokdan birini tanlang yoki maxsus rejimlardan foydalaning:`,
    { parse_mode: "HTML", ...kbWithMarathon },
  );
}

async function cbSubject(ctx) {
  await ctx.answerCbQuery().catch(() => { });
  const subjectKey = parseSuffix(ctx.callbackQuery.data, "subj_");
  return renderSubjectMenu(ctx, subjectKey);
}

async function cbPage(ctx) {
  await ctx.answerCbQuery().catch(() => { });
  const parts = ctx.callbackQuery.data.split("_");
  const page = parseInt(parts[parts.length - 1], 10);
  const subjectKey = parts.slice(1, parts.length - 1).join("_");
  const userId = ctx.from?.id;
  try {
    await ctx.editMessageReplyMarkup(
      getBlocksKeyboard(subjectKey, page, userId).reply_markup,
    );
  } catch {
    /* no change */
  }
}

// ─── TEST START ENTRY POINTS ─────────────────────────────────

async function cbStartTest(ctx) {
  await ctx.answerCbQuery().catch(() => { });
  const chatId = ctx.chat.id;
  const unlock = await mutex.lock(`poll:${chatId}`);
  const memDb = require("../core/bot").memoryDb;

  try {
    const existing = await sessionService.getActiveTest(chatId);
    if (existing) {
      if (existing.status === 'preparing') {
        await sessionService.deleteActiveTest(chatId);
      } else {
        await ctx
          .answerCbQuery("⚠️ Faol test mavjud!", { show_alert: false })
          .catch(() => { });
        const kb = existing.status === 'paused'
          ? Markup.inlineKeyboard([
              [Markup.button.callback("▶️ Davom etish", "resume_test")],
              [Markup.button.callback("🛑 Faol testni to'xtatish", "force_finish")],
            ])
          : Markup.inlineKeyboard([
              [Markup.button.callback("🛑 Faol testni to'xtatish", "force_finish")],
            ]);
        return ctx.reply(
          "⚠️ <b>Sizda tugallanmagan test bor.</b>\n\nYangi test boshlashdan oldin uni davom ettirishingiz yoki to'xtatishingiz kerak:",
          {
            parse_mode: "HTML",
            ...kb,
          },
        );
      }
    }
    const isMock = ctx.callbackQuery.data.startsWith("mock_");
    let subjectKey, testId, testData;

    if (isMock) {
      const rawSubj = parseSuffix(ctx.callbackQuery.data, "mock_");
      let allRaw = [];
      let subjName = rawSubj;
      if (memDb[rawSubj]) {
        subjectKey = rawSubj;
        allRaw = Object.values(memDb[subjectKey] || {}).flatMap(
          (t) => t.questions || [],
        );
      } else {
        const numericId = parseInt(rawSubj.replace(/^ugc_/, ''), 10);
        if (!isNaN(numericId) && numericId > 0) {
          try {
            const blocks = await dbService.getSubjectBlocks(numericId);
            if (blocks && blocks.length) {
              allRaw = blocks.flatMap(b => b.questions || []);
              const subj = await dbService.getSubjectById(numericId);
              if (subj?.name) subjName = subj.name;
            }
          } catch {}
        }
      }
      if (!allRaw.length)
        return ctx
          .answerCbQuery("❌ Bu fanda savollar yo'q!", {
            show_alert: true,
          })
          .catch(() => { });
      // BUG-001: sampleQuestions returns new uniformly sampled array without mutating global cache
      testData = { questions: sampleQuestions(allRaw, 25), block_name: "Aralash Test", subject: subjName };
      testId = "mock";
    } else {
      const suffix = parseSuffix(ctx.callbackQuery.data, "start_test_");
      const parts = suffix.split("_");
      testId = parseInt(parts[parts.length - 1], 10);
      subjectKey = parts.slice(0, -1).join("_");
      testData = (memDb[subjectKey] || {})[testId];
      if (!testData)
        return ctx
          .answerCbQuery("❌ Test topilmadi!", { show_alert: true })
          .catch(() => { });
    }

    await safeDelete(ctx);

    if (ctx.chat.type !== "private") {
      const initiatorName = ctx.from.first_name || "Muallif";
      await sessionService.setWaitingRoom(chatId, {
        subjectKey,
        testId,
        testData,
        initiatorId: ctx.from.id,
        readyUsers: { [ctx.from.id]: initiatorName },
      });
      return sendWaitingRoomMessage(
        ctx,
        chatId,
        subjectKey,
        testId,
        testData.questions.length,
      );
    }

    await initAndStartTest(
      chatId,
      ctx.telegram,
      subjectKey,
      testId,
      testData,
      ctx.from.id,
      "private",
    );
  } catch (e) {
    console.error("cbStartTest error:", e.message);
  } finally {
    unlock();
  }
}

async function cbPostStart(ctx) {
  await ctx.answerCbQuery().catch(() => { });
  const chatId = ctx.chat.id;
  const unlock = await mutex.lock(`poll:${chatId}`);
  const suffix = parseSuffix(ctx.callbackQuery.data, "post_start_");
  const parts = suffix.split("_");
  const testId = parseInt(parts[parts.length - 1], 10);
  const subjectKey = parts.slice(0, -1).join("_");

  try {
    const existing = await sessionService.getActiveTest(chatId);
    if (existing) {
      if (existing.status === 'preparing') {
        await sessionService.deleteActiveTest(chatId);
      } else {
        const kb = existing.status === 'paused'
          ? Markup.inlineKeyboard([
              [Markup.button.callback("▶️ Davom etish", "resume_test")],
              [Markup.button.callback("🛑 Faol testni to'xtatish", "force_finish")],
            ])
          : Markup.inlineKeyboard([
              [Markup.button.callback("🛑 Faol testni to'xtatish", "force_finish")],
            ]);
        return ctx.reply(
          "⚠️ Sizda hozirda faol test mavjud. Avval uni yakunlang yoki to'xtating.",
          { parse_mode: "HTML", ...kb },
        );
      }
    }

    const memDb = require("../core/bot").memoryDb || {};
    const testData = (memDb[subjectKey] || {})[testId];
    if (!testData)
      return ctx
        .answerCbQuery("❌ Test topilmadi!", { show_alert: true })
        .catch(() => { });

    try {
      await ctx.editMessageReplyMarkup({});
    } catch {
      /* silent */
    }

    if (ctx.chat.type !== "private") {
      const initiatorName = ctx.from?.first_name || "Muallif";
      await sessionService.setWaitingRoom(chatId, {
        subjectKey,
        testId,
        testData,
        initiatorId: ctx.from.id,
        readyUsers: { [ctx.from.id]: initiatorName },
      });
      return sendWaitingRoomMessage(
        ctx,
        chatId,
        subjectKey,
        testId,
        testData.questions.length,
      );
    }

    await initAndStartTest(
      chatId,
      ctx.telegram,
      subjectKey,
      testId,
      testData,
      ctx.from.id,
      "private",
    );
  } catch (e) {
    console.error("cbPostStart error:", e.message);
  } finally {
    unlock();
  }
}

// ─── UGC (USER-GENERATED TESTS) ──────────────────────────────

const UGC_BLOCKS_PAGE_SIZE = 8;

async function showUgcSubjectBlocks(ctx, subjectIdOrCreator, subjectName = null, loadingMsgId = null, requestedPage = 0) {
  const chatId = ctx.chat?.id || ctx.from?.id;
  try {
    let subjTests = [];
    let titleSubject = subjectName;

    const numericId = parseInt(subjectIdOrCreator, 10);
    // Agar birinchi parametr raqam bo'lsa (subject_id yoki eski test_id)
    if (!isNaN(numericId) && numericId > 0 && !subjectName) {
      const subject = await dbService.getSubjectById(numericId);
      if (subject) {
        titleSubject = subject.name;
        subjTests = await dbService.getSubjectBlocks(subject.id);
      } else {
        // Fallback agar numericId eski test_id bo'lsa
        const testData = await dbService.getUserTest(numericId);
        if (testData) {
          titleSubject = testData.subject;
          if (testData.subject_id) {
            subjTests = await dbService.getSubjectBlocks(testData.subject_id);
          } else {
            const tests = await dbService.getUserCreatedTests(testData.creator_id);
            subjTests = naturalSortBlocks((tests || []).filter((t) => t.subject === testData.subject));
          }
        }
      }
    } else if (numericId && subjectName) {
      subjTests = await dbService.getSubjectBlocks(numericId);
      titleSubject = subjectName;
    } else {
      // Legacy signature: (ctx, creatorId, subjectName, loadingMsgId)
      const tests = await dbService.getUserCreatedTests(subjectIdOrCreator);
      subjTests = naturalSortBlocks((tests || []).filter((t) => t.subject === subjectName));
      titleSubject = subjectName;
    }

    if (!subjTests.length) {
      const isDbDown = dbService.isRecentDbError();
      const emptyText = isDbDown
        ? "⚠️ <b>Ma'lumotlar bazasida vaqtinchalik uzilish yuz berdi.</b>\n\nIltimos, birozdan so'ng qayta urinib ko'ring."
        : "❌ Bu fanda bloklar topilmadi.";
      const errOpts = { parse_mode: "HTML", ...backToMainKb() };
      if (loadingMsgId && chatId) {
        return ctx.telegram.editMessageText(
          chatId,
          loadingMsgId,
          undefined,
          emptyText,
          errOpts
        ).catch(() => ctx.reply(emptyText, errOpts));
      }
      return ctx.reply(emptyText, errOpts);
    }

    const targetSubjectId = numericId || subjTests[0]?.subject_id || subjTests[0]?.id;
    const buttons = [];

    // Header toolbar: Marafon, Mock Exam, Flashcard
    if (subjTests.length > 1) {
      buttons.push([
        Markup.button.callback("▶️ Ketma-ket Marafon", safeCallbackData(`hub_seq_ugc_${targetSubjectId}`)),
        Markup.button.callback("🎲 Mock Exam", safeCallbackData(`hub_mock_ugc_${targetSubjectId}`)),
      ]);
      buttons.push([
        Markup.button.callback("⚡ 3D Flashcard (Kartochkalar)", safeCallbackData(`hub_cram_pick_ugc_${targetSubjectId}`)),
      ]);
    }

    const totalPages = Math.max(1, Math.ceil(subjTests.length / UGC_BLOCKS_PAGE_SIZE));
    const page = Math.max(0, Math.min(totalPages - 1, Number(requestedPage) || 0));
    const start = page * UGC_BLOCKS_PAGE_SIZE;
    const pageBlocks = subjTests.slice(start, start + UGC_BLOCKS_PAGE_SIZE);

    for (const t of pageBlocks) {
      buttons.push([
        Markup.button.callback(
          `📘 ${t.block_name}  •  ${(t.questions || []).length} savol`,
          safeCallbackData(`hub_block_ugc_${t.id}`),
        ),
      ]);
    }
    if (totalPages > 1) {
      const { UI_LABELS } = require("../config/uiLabels");
      const navRow = [];
      if (page > 0) {
        navRow.push(Markup.button.callback(UI_LABELS.PREV_PAGE, safeCallbackData(`ugc_subj_p_${targetSubjectId}_${page - 1}`)));
      }
      navRow.push(Markup.button.callback(`📄 ${page + 1}/${totalPages}`, "noop"));
      if (page < totalPages - 1) {
        navRow.push(Markup.button.callback(UI_LABELS.NEXT_PAGE, safeCallbackData(`ugc_subj_p_${targetSubjectId}_${page + 1}`)));
      }
      buttons.push(navRow);
    }
    buttons.push([Markup.button.callback("🏠 Asosiy Menyu", "back_to_main")]);

    const pageInfo = totalPages > 1 ? ` (${page + 1}/${totalPages}-sahifa)` : "";
    const text = `📚 <b>${escapeHtml(titleSubject || "Fan")}</b>${pageInfo}\n\n${subjTests.length} ta blok mavjud. Boshlash uchun blokni tanlang:`;
    const opts = { parse_mode: "HTML", ...Markup.inlineKeyboard(buttons) };

    if (loadingMsgId && chatId) {
      try {
        await ctx.telegram.editMessageText(
          chatId,
          loadingMsgId,
          undefined,
          text,
          opts
        );
        return;
      } catch {
        // Fallback agar editMessageText xatolik bersa
      }
    }

    if (ctx.callbackQuery) {
      return safeEdit(ctx, text, opts);
    }

    await ctx.reply(text, opts);
  } catch (e) {
    console.error("showUgcSubjectBlocks error:", e.message);
  }
}

async function cbUgcSubj(ctx) {
  await safeAnswerCb(ctx);
  const subjectId = parseSuffix(ctx.callbackQuery.data, "ugc_subj_");
  await showUgcSubjectBlocks(ctx, subjectId);
}

/**
 * Centralized active test check to prevent duplicate test runs and state corruption.
 * @param {object} ctx
 * @param {number|string} chatId
 * @returns {Promise<boolean>} true if conflict exists and response was sent, false otherwise
 */
async function checkActiveTestConflict(ctx, chatId) {
  const existing = await sessionService.getActiveTest(chatId);
  if (existing) {
    if (existing.status === 'preparing') {
      await sessionService.deleteActiveTest(chatId);
      return false;
    }
    const kb = existing.status === 'paused'
      ? Markup.inlineKeyboard([
          [Markup.button.callback("▶️ Davom etish", "resume_test")],
          [Markup.button.callback("🛑 Faol testni to'xtatish", "force_finish")],
        ])
      : Markup.inlineKeyboard([
          [Markup.button.callback("🛑 Faol testni to'xtatish", "force_finish")],
        ]);
    await ctx.reply(
      "⚠️ Sizda hozirda faol test mavjud. Avval uni yakunlang yoki to'xtating.",
      { parse_mode: "HTML", ...kb },
    );
    return true;
  }
  return false;
}

async function startUgcTest(ctx, testDb) {
  const chatId = ctx.chat?.id || ctx.from?.id;
  const unlock = await mutex.lock(`poll:${chatId}`);
  try {
    if (await checkActiveTestConflict(ctx, chatId)) return;

    if (ctx.chat?.type !== "private") {
      const initiatorName = ctx.from.first_name || "Muallif";
      await sessionService.setWaitingRoom(chatId, {
        subjectKey: testDb.subject,
        testId: `ugc_${testDb.id}`,
        testData: testDb,
        initiatorId: ctx.from.id,
        readyUsers: { [ctx.from.id]: initiatorName },
      });
      return sendWaitingRoomMessage(
        ctx,
        chatId,
        testDb.subject,
        `ugc_${testDb.id}`,
        testDb.questions?.length || 0,
      );
    }

    await initAndStartTest(
      chatId,
      ctx.telegram,
      testDb.subject,
      `ugc_${testDb.id}`,
      testDb,
      ctx.from.id,
      "private",
    );
  } catch (e) {
    console.error("startUgcTest error:", e.message);
  } finally {
    unlock();
  }
}

async function cbUgcStart(ctx) {
  await ctx.answerCbQuery().catch(() => { });
  const testId = parseSuffix(ctx.callbackQuery.data, "ugc_start_");
  try {
    const testDb = await dbService.getUserTest(testId);
    if (!testDb) {
      const isDbDown = dbService.isRecentDbError();
      const notFoundMsg = isDbDown
        ? "⚠️ <b>Ma'lumotlar bazasida vaqtinchalik uzilish yuz berdi.</b>\n\nIltimos, birozdan so'ng qayta urinib ko'ring."
        : "❌ Test topilmadi yoki o'chirilgan.";
      return ctx.reply(notFoundMsg, { parse_mode: "HTML", ...backToMainKb() });
    }
    await safeDelete(ctx);
    await startUgcTest(ctx, testDb);
  } catch (e) {
    console.error("cbUgcStart error:", e.message);
  }
}

// ─── SESSION CONTROL ─────────────────────────────────────────

async function cbUserReadyStart(ctx) {
  const chatId = ctx.chat.id;
  const cbData = String(ctx.callbackQuery?.data || "");
  const cbMatch = cbData.match(/^user_ready_start:([a-zA-Z0-9_-]+)$/);
  const cbAttemptId = cbMatch ? cbMatch[1] : null;
  const unlock = await mutex.lock(`poll:${chatId}`);
  try {
    const session = await sessionService.getActiveTest(chatId);
    if (!session || session.status !== "preparing") {
      return ctx
        .answerCbQuery("⚠️ Test topilmadi yoki allaqachon boshlangan!", {
          show_alert: true,
        })
        .catch(() => { });
    }
    // Q-01: Eski "Boshlash" tugmasi yangi preparing sessiyani boshlab yubormasligi kerak
    if (cbAttemptId && session.attemptId && session.attemptId !== cbAttemptId) {
      return ctx
        .answerCbQuery("⚠️ Bu tugma eskirgan testga tegishli.", {
          show_alert: true,
        })
        .catch(() => { });
    }
    if (session.initiatorId !== ctx.from.id) {
      return ctx
        .answerCbQuery("⚠️ Bu sizning testingiz emas!", {
          show_alert: true,
        })
        .catch(() => { });
    }

    await ctx.answerCbQuery().catch(() => { });
    const now = Date.now();
    session.status = "running";
    session.startTime = now;
    session.activeElapsedMs = 0;
    session.segmentStartedAt = now;
    session.pausedAt = null;
    bumpRevision(session);
    await sessionService.setActiveTest(chatId, session);

    // Fan va blok nomini olish
    const subjName = SUBJECTS[session.subjectKey] || session.subjectKey;
    const blockName = session.blockName || "Test";
    const header = `📚 <b>Fan:</b> ${escapeHtml(subjName)}\n🔖 <b>Blok:</b> ${escapeHtml(blockName)}\n\n`;

    await safeEdit(
      ctx,
      header +
      "🚀 <b>Kamarlarni taqing! BOSHLADIK!</b> Omad yor bo'lsin, muvaffaqiyat sizga! 🍀",
      {
        parse_mode: "HTML",
      },
    );

    await sendNextQuestion(chatId, ctx.telegram);
  } catch (e) {
    console.error("cbUserReadyStart error:", e.message);
  } finally {
    unlock();
  }
}

// ─── TESTNI TO'XTATISH VA JAVONGA YO'NALTIRISH ─────────────
// ─── 1. PAUZA MENYUSI (/stop Yoki To'xtatish bosilganda) ─────────────
async function cbStopTest(ctx) {
  const isCb = !!ctx.callbackQuery;
  if (isCb) await ctx.answerCbQuery("⏸ Pauza...").catch(() => { });
  const chatId = ctx.chat.id;
  const unlock = await mutex.lock(`poll:${chatId}`);
  try {
    const session = await sessionService.getActiveTest(chatId);
    if (!session) {
      const msg = "⚠️ Faol test topilmadi yoki allaqachon yakunlangan.";
      const kbd = {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([
          [Markup.button.callback("🏠 Asosiy Menyu", "back_to_main")],
        ]),
      };
      return isCb ? safeEdit(ctx, msg, kbd) : ctx.reply(msg, kbd);
    }
    if (ctx.chat?.type !== "private") {
      const { canManageLobbyOrGame } = require("./groupQuizLogic");
      const canManage = await canManageLobbyOrGame(ctx, chatId, ctx.from?.id, session.initiatorId);
      if (!canManage) {
        const deny = "⚠️ Guruhda testni faqat tashabbuskor yoki guruh admini to'xtata oladi!";
        return isCb ? ctx.answerCbQuery(deny, { show_alert: true }).catch(() => {}) : ctx.reply(deny);
      }
    }
    // 🛑 UX Flow: Telegramdagi aktiv so'rovnomani (poll) to'xtatamiz va taymerni muzlatamiz
    if (session.msgId) {
      await ctx.telegram.stopPoll(chatId, session.msgId).catch(() => { });
    }
    if (session.pollId) {
      await sessionService.deletePollChat(session.pollId).catch(() => { });
      session.pollId = null;
    }
    try {
      const { cancelSessionTimer } = require("./coreQuiz");
      await cancelSessionTimer(session, chatId);
      // Clean up active BullMQ timeout: quizTimerQueue.getJob(`timeout:${chatId}:${session.qIdx}`) handled via cancelSessionTimer
    } catch {
      /* silent */
    }
    pauseSessionTiming(session);
    await sessionService.setActiveTest(chatId, session);
    const total = session.sessionQuestions ? session.sessionQuestions.length : 0;
    const answered = session.qIdx || 0;
    const att = session.attemptId ? `:${session.attemptId}` : "";

    const text =
      `⏸ <b>Test to'xtatib turildi (Pauza)!</b>\n\n` +
      `📊 <b>Hozirgi holat:</b>\n` +
      `Jami savollar: ${total} ta\n` +
      `Ishlandi: ${answered} ta\n` +
      `To'g'ri: ${session.correct || 0} ta\n\n` +
      `<i>Nima qilamiz? Quyidagilardan birini tanlang:</i>`;

    const buttons = [
      [Markup.button.callback("▶️ Davom etish", safeCallbackData(`pause_resume${att}`, 64))],
      [
        Markup.button.callback(
          "🏁 Hozirgi natija bilan yakunlash",
          safeCallbackData(`pause_finish${att}`, 64),
        ),
      ],
      [
        Markup.button.callback(
          "📥 Javonga saqlash (Keyin davom etish)",
          safeCallbackData(`pause_shelf${att}`, 64),
        ),
      ],
      [Markup.button.callback("🗑 Butunlay bekor qilish", safeCallbackData(`force_finish${att}`, 64))],
    ];

    if (isCb) {
      await safeEdit(ctx, text, {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard(buttons),
      });
    } else {
      await ctx.reply(text, {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard(buttons),
      });
    }
  } finally {
    unlock();
  }
}

// ─── 2. DAVOM ETISH (Resume) ─────────────
async function cbPauseResume(ctx) {
  const cbData = String(ctx.callbackQuery?.data || "");
  const cbMatch = cbData.match(/^pause_resume:([a-zA-Z0-9_-]+)$/);
  const cbAttemptId = cbMatch ? cbMatch[1] : null;
  const chatId = ctx.chat.id;
  const unlock = await mutex.lock(`poll:${chatId}`);
  try {
    const session = await sessionService.getActiveTest(chatId);
    if (session && session.status === 'paused') {
      if (cbAttemptId && session.attemptId && session.attemptId !== cbAttemptId) {
        return ctx.answerCbQuery("⚠️ Bu tugma eskirgan testga tegishli.", { show_alert: true }).catch(() => {});
      }
      if (ctx.chat?.type !== "private") {
        const { canManageLobbyOrGame } = require("./groupQuizLogic");
        const canManage = await canManageLobbyOrGame(ctx, chatId, ctx.from?.id, session.initiatorId);
        if (!canManage) {
          return ctx.answerCbQuery("⚠️ Guruhda testni faqat tashabbuskor yoki guruh admini davom ettira oladi!", { show_alert: true }).catch(() => {});
        }
      }
      await ctx.answerCbQuery("▶️ Test davom etmoqda...").catch(() => { });
      await safeDelete(ctx); // Pauza menyusini o'chiramiz
      resumeSessionTiming(session);
      await sessionService.setActiveTest(chatId, session);
      const { sendNextQuestion } = require("./coreQuiz");
      await sendNextQuestion(chatId, ctx.telegram);
    } else if (!session) {
      await ctx.answerCbQuery().catch(() => { });
      await safeEdit(ctx, "⚠️ Test sessiyasi topilmadi yoki eskirgan.", { parse_mode: "HTML" }).catch(() => {});
    } else {
      await ctx.answerCbQuery("⚠️ Bu tugma eskirgan testga tegishli.", { show_alert: true }).catch(() => {});
    }
  } catch (e) {
    console.error("cbPauseResume error:", e.message);
  } finally {
    unlock();
  }
}

// ─── 3. SHU YERDA YAKUNLASH VA NATIJANI KO'RISH (Finish) ─────────────
async function cbPauseFinish(ctx) {
  const chatId = ctx.chat.id;
  const cbData = String(ctx.callbackQuery?.data || "");
  const cbMatch = cbData.match(/^pause_finish:([a-zA-Z0-9_-]+)$/);
  const cbAttemptId = cbMatch ? cbMatch[1] : null;
  const session = await sessionService.getActiveTest(chatId);
  if (cbAttemptId && (!session || (session.attemptId && session.attemptId !== cbAttemptId))) {
    return ctx.answerCbQuery("⚠️ Bu tugma eskirgan testga tegishli.", { show_alert: true }).catch(() => {});
  }
  if (ctx.chat?.type !== "private" && session) {
    const { canManageLobbyOrGame } = require("./groupQuizLogic");
    const canManage = await canManageLobbyOrGame(ctx, chatId, ctx.from?.id, session.initiatorId);
    if (!canManage) {
      return ctx.answerCbQuery("⚠️ Guruhda testni faqat tashabbuskor yoki guruh admini yakunlaya oladi!", { show_alert: true }).catch(() => {});
    }
  }
  await ctx.answerCbQuery("🏁 Yakunlanmoqda...").catch(() => { });
  await safeDelete(ctx); // Pauza menyusini o'chiramiz

  // Asosiy dvijokdagi yakunlash funksiyasini chaqiramiz
  const { finishTest } = require("./coreQuiz");
  await finishTest(chatId, ctx.telegram);
}

// ─── 4. JAVONGA SAQLASH UCHUN TAYYORLASH (Shelf) ─────────────
async function cbPauseShelf(ctx) {
  const cbData = String(ctx.callbackQuery?.data || "");
  const cbMatch = cbData.match(/^pause_shelf:([a-zA-Z0-9_-]+)$/);
  const cbAttemptId = cbMatch ? cbMatch[1] : null;
  const chatId = ctx.chat.id;
  const unlock = await mutex.lock(`poll:${chatId}`);
  try {
    const session = await sessionService.getActiveTest(chatId);

    if (!session) {
      await ctx.answerCbQuery().catch(() => { });
      return safeEdit(ctx, "⚠️ Faol test topilmadi.");
    }
    if (cbAttemptId && session.attemptId && session.attemptId !== cbAttemptId) {
      return ctx.answerCbQuery("⚠️ Bu tugma eskirgan testga tegishli.", { show_alert: true }).catch(() => {});
    }
    if (ctx.chat?.type !== "private") {
      const { canManageLobbyOrGame } = require("./groupQuizLogic");
      const canManage = await canManageLobbyOrGame(ctx, chatId, ctx.from?.id, session.initiatorId);
      if (!canManage) {
        return ctx.answerCbQuery("⚠️ Guruhda testni faqat tashabbuskor yoki guruh admini javonga saqlay oladi!", { show_alert: true }).catch(() => {});
      }
    }
    await ctx.answerCbQuery("📥 Javon uchun tayyorlanmoqda...").catch(() => { });

    // Chala qolgan ma'lumotlarni yig'amiz
    let saveTestId = session.testId;
    if (saveTestId === "mock" || saveTestId === "adaptive" || saveTestId === "retry") {
      saveTestId = `${saveTestId}_${Date.now()}`;
    }
    const pendingOpId = generateOpId();
    const shelfData = {
      pendingOpId,
      attemptId: session.attemptId || null,
      testId: saveTestId,
      testName: session.blockName || "Noma'lum blok",
      subject: session.subjectKey || "Noma'lum fan",
      subjectId: session.subjectId || null,
      creatorId: session.creatorId || null,
      isUgc: Boolean(session.isUgc),
      questions: session.sessionQuestions || [],
      progress: {
        current_index: session.qIdx || 0,
        correct: session.correct || 0,
        mistakes: session.mistakes || [],
      },
    };

    // 1. Redisga xavfsiz saqlaymiz (pendingOpId bilan ham)
    const shelfSerialized = JSON.stringify(shelfData);
    await redisConnection
      .set(`shelf_pending:${chatId}:${pendingOpId}`, shelfSerialized, "EX", 86400)
      .catch(() => { });
    await redisConnection
      .set(`shelf_pending:${chatId}`, shelfSerialized, "EX", 86400)
      .catch(() => { });

    // 2. Faol testni to'xtatamiz (deleteActiveTest esa executeSave da attemptId mos bo'lsa o'chiriladi)
    if (session.pollId) {
      await sessionService.deletePollChat(session.pollId).catch(() => { });
      session.pollId = null;
    }
    try {
      const { cancelSessionTimer } = require("./coreQuiz");
      await cancelSessionTimer(session, chatId);
    } catch {
      /* silent */
    }
    pauseSessionTiming(session);
    await sessionService.setActiveTest(chatId, session).catch(() => {});

    await safeEdit(
      ctx,
      `🛑 <b>Test to'xtatildi va Javon uchun tayyorlandi!</b>\n\nSiz testni oxirigacha ishlashni xohlamadingiz. Pastdagi tugmani bosib uni shaxsiy javoningizga saqlab qo'ying.`,
      {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback(
              "📥 Tasdiqlash va Javonga saqlash",
              safeCallbackData(`shelf_save_init:${pendingOpId}`, 64),
            ),
          ],
          [Markup.button.callback("🏠 Asosiy Menyu", "back_to_main")],
        ]),
      },
    );
  } finally {
    unlock();
  }
}

// ─── POST-TEST ACTIONS (ERROR REVIEW & MASTERY) ──────────────

async function loadMistakesByResultId(chatId, resultId) {
  if (resultId) {
    try {
      const raw = await redisConnection.get(`mistakes:${chatId}:${resultId}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {}
  }
  return (await lastMistakesCache.get(chatId)) || [];
}

async function loadMistakesMetaByResultId(chatId, resultId) {
  if (resultId) {
    try {
      const raw = await redisConnection.get(`mistakes_meta:${chatId}:${resultId}`);
      if (raw) return JSON.parse(raw);
    } catch {}
  }
  try {
    const raw = await redisConnection.get(`mistakes_meta:${chatId}`);
    if (raw) return JSON.parse(raw);
  } catch {}
  return null;
}

async function cbReviewMistakes(ctx) {
  await ctx.answerCbQuery().catch(() => { });

  const cbData = String(ctx.callbackQuery?.data || "");
  let resultId = null;
  let page = 0;
  const matchScoped = cbData.match(/^review_mistakes:([a-zA-Z0-9_-]+):(\d+)$/);
  if (matchScoped) {
    resultId = matchScoped[1];
    page = parseInt(matchScoped[2], 10);
  } else {
    const match = cbData.match(/review_mistakes_(\d+)/);
    if (match) page = parseInt(match[1], 10);
  }

  const mistakes = await loadMistakesByResultId(ctx.chat.id, resultId);
  if (!mistakes.length) {
    return ctx
      .answerCbQuery("🎉 Bu testda xato yo'q edi!", { show_alert: true })
      .catch(() => { });
  }

  const ITEMS_PER_PAGE = 5;
  const totalPages = Math.ceil(mistakes.length / ITEMS_PER_PAGE);
  const validPage = Math.max(0, Math.min(page, totalPages - 1));
  const startIdx = validPage * ITEMS_PER_PAGE;
  const currentMistakes = mistakes.slice(startIdx, startIdx + ITEMS_PER_PAGE);

  const parts = [
    `📑 <b>Xatolar Tahlili</b> — <i>${mistakes.length} ta xato topildi</i>\n<i>Sahifa: ${validPage + 1} / ${totalPages}</i>\n`,
  ];

  currentMistakes.forEach((m, i) => {
    parts.push(
      `<b>${startIdx + i + 1}.</b> ${escapeHtml(String(m.question || "Savol matni yo'q"))}\n` +
      `❌ <i>Sizning javob: ${escapeHtml(String(m.wrong_ans || "-"))}</i>\n` +
      `✅ <b>To'g'ri javob: ${escapeHtml(String(m.correct_ans || "-"))}</b>`,
    );
  });

  const navRow = [];
  if (validPage > 0)
    navRow.push(
      Markup.button.callback(
        "⬅️ Oldingi 5 ta",
        resultId ? safeCallbackData(`review_mistakes:${resultId}:${validPage - 1}`, 64) : `review_mistakes_${validPage - 1}`,
      ),
    );
  if (validPage < totalPages - 1)
    navRow.push(
      Markup.button.callback(
        "Keyingi 5 ta ➡️",
        resultId ? safeCallbackData(`review_mistakes:${resultId}:${validPage + 1}`, 64) : `review_mistakes_${validPage + 1}`,
      ),
    );

  const buttons = [];
  if (navRow.length > 0) buttons.push(navRow);
  buttons.push([
    Markup.button.callback(
      "🤖 AI Tutor: Shu 5 ta xatoni tahlil qilish",
      resultId ? safeCallbackData(`ai_explain_mistakes:${resultId}:${validPage}`, 64) : `ai_explain_mistakes_${validPage}`,
    ),
  ]);

  const meta = await loadMistakesMetaByResultId(ctx.chat.id, resultId);
  let backBtn;
  const { safeCallbackData: safeCb } = require("../core/utils");
  if (meta?.isUgc) {
    backBtn = meta.subjectId
      ? Markup.button.callback("🔙 Fan bloklariga qaytish", safeCb(`ugc_subj_${meta.subjectId}`, 64))
      : Markup.button.callback("🔙 Mening testlarim", "my_tests");
  } else if (meta?.subjectKey && meta.subjectKey !== "main") {
    backBtn = Markup.button.callback("🔙 Fan menyusiga qaytish", safeCb(`post_subj_${meta.subjectKey}`, 64));
  } else {
    backBtn = Markup.button.callback("🏠 Asosiy Menyu", "post_main");
  }
  buttons.push([backBtn]);

  await safeEdit(ctx, parts.join("\n\n"), {
    parse_mode: "HTML",
    ...Markup.inlineKeyboard(buttons),
  });
}

// ─── ERROR MASTERY (XATOLAR USTIDA ISHLASH) ───────────────────

// 1. Format tanlash menyusi
async function cbWorkMistakesMenu(ctx) {
  try {
    await ctx.answerCbQuery().catch(() => { });

    const cbData = String(ctx.callbackQuery?.data || "");
    const scopedMatch = cbData.match(/^wm_menu:([a-zA-Z0-9_-]+)$/);
    const resultId = scopedMatch ? scopedMatch[1] : null;
    const meta = await loadMistakesMetaByResultId(ctx.chat.id, resultId);
    const subjectKey = meta?.subjectKey || (resultId ? "general" : cbData.replace("wm_menu_", "")) || "general";

    const mistakes = await loadMistakesByResultId(ctx.chat.id, resultId);
    if (!mistakes || mistakes.length === 0)
      return ctx
        .answerCbQuery("🎉 Xatolar topilmadi!", { show_alert: true })
        .catch(() => { });

    let backCallback = `post_subj_${subjectKey}`;
    let backLabel = "🔙 Fan menyusiga";
    if (meta?.isUgc) {
      backCallback = meta.subjectId ? `ugc_subj_${meta.subjectId}` : "my_tests";
      backLabel = meta.subjectId ? "🔙 Fan bloklariga" : "🔙 Mening testlarim";
    }

    const inlineCb = resultId
      ? safeCallbackData(`wm_start_inline:${resultId}`, 64)
      : safeCallbackData(`wm_start_inline_${subjectKey}`, 64);
    const quizCb = resultId
      ? safeCallbackData(`wm_start_quiz:${resultId}`, 64)
      : safeCallbackData(`wm_start_quiz_${subjectKey}`, 64);

    await safeEdit(
      ctx,
      `🔄 <b>Xatolar ustida ishlash</b>\n\nSizda jami <b>${mistakes.length} ta</b> xato bor. Qaysi usulda qayta ishlamoqchisiz?`,
      {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback(
              "🕹 Interaktiv Rejim",
              inlineCb,
            ),
          ],
          [
            Markup.button.callback(
              "📊 Klassik Quiz",
              quizCb,
            ),
          ],
          [
            Markup.button.callback(
              backLabel,
              safeCallbackData(backCallback, 64),
            ),
          ],
        ]),
      },
    );
  } catch (error) {
    console.error(`[wm_menu xatosi]:`, error);
  }
}
// 2. Klassik Quizni boshlash (Bor test tizimidan qayta foydalanish)
async function cbWmStartQuiz(ctx) {
  await ctx.answerCbQuery().catch(() => { });
  const chatId = ctx.chat.id;

  const cbData = String(ctx.callbackQuery?.data || "");
  const scopedMatch = cbData.match(/^wm_start_quiz:([a-zA-Z0-9_-]+)$/);
  const resultId = scopedMatch ? scopedMatch[1] : null;
  const meta = await loadMistakesMetaByResultId(chatId, resultId);
  const subjectKey = meta?.subjectKey || (resultId ? "general" : cbData.replace("wm_start_quiz_", "")) || "general";

  const rawMistakes = await loadMistakesByResultId(chatId, resultId);
  // Q-18: Faqat >= 2 ta yaroqli varianti bo'lgan savollarni qayta ishlashga qo'shamiz
  const mistakes = rawMistakes.filter((q) => isValidQuizQuestion(q));

  // UX Xato: Agar mistakes bo'lmasa bot indamay qolmasligi kerak
  if (!mistakes.length) {
    return ctx.reply("⚠️ Kechirasiz, yaroqli xatoliklar ro'yxati xotiradan topilmadi yoki eskirgan.", backToMainKb());
  }

  await safeDelete(ctx);
  const testData = {
    block_name: "Xatolar ustida ishlash",
    questions: mistakes,
    subject_id: meta?.subjectId || null,
    is_ugc: Boolean(meta?.isUgc),
    creator_id: meta?.isUgc ? ctx.from.id : null,
  };

  let retryTestId = "retry";
  if (meta?.testId && !String(meta.testId).startsWith("retry")) {
    retryTestId = `retry_${meta.testId}`;
  }

  await initAndStartTest(
    chatId,
    ctx.telegram,
    subjectKey,
    retryTestId,
    testData,
    ctx.from.id,
    "private",
  );
}

// 3. Interaktiv Rejimni (Kardochkalar) boshlash
async function cbWmStartInline(ctx) {
  try {
    await ctx
      .answerCbQuery("⏳ Interaktiv rejim yuklanmoqda...")
      .catch(() => { });
    const chatId = ctx.chat.id;

    const cbData = String(ctx.callbackQuery?.data || "");
    const scopedMatch = cbData.match(/^wm_start_inline:([a-zA-Z0-9_-]+)$/);
    const resultId = scopedMatch ? scopedMatch[1] : null;
    const meta = await loadMistakesMetaByResultId(chatId, resultId);
    const subjectKey = meta?.subjectKey || (resultId ? "general" : cbData.replace("wm_start_inline_", "")) || "general";

    const rawMistakes = await loadMistakesByResultId(chatId, resultId);
    const mistakes = rawMistakes.filter((q) => q && Array.isArray(q.options) && q.options.filter((o) => String(o ?? "").trim().length > 0).length >= 2);
    if (!mistakes || mistakes.length === 0) {
      return ctx.answerCbQuery("⚠️ Yaroqli xatoliklar topilmadi yoki vaqti tugagan!", { show_alert: true }).catch(() => { });
    }

    const stateData = {
      queue: [...mistakes],
      total: mistakes.length,
      startTime: Date.now(),
      subjectKey: subjectKey,
      isUgc: Boolean(meta?.isUgc),
      subjectId: meta?.subjectId || null,
    };

    await redisConnection.set(
      `wm_state:${chatId}`,
      JSON.stringify(stateData),
      "EX",
      3600,
    );

    await sendNextInlineMistake(ctx);
  } catch (error) {
    console.error(`[cbWmStartInline Xatosi]:`, error);
  }
}

// Interaktiv inline taymerlar boshqaruvi (Memory leak va race condition oldini oladi)
const activeWmTimers = new Map();

function clearWmTimer(chatId) {
  if (activeWmTimers.has(chatId)) {
    clearTimeout(activeWmTimers.get(chatId));
    activeWmTimers.delete(chatId);
  }
}

// Interaktiv savolni ekranga chiqarish (HIMOYALANGAN VA DINAMIK MARSHRUTLI)
async function sendNextInlineMistake(ctx) {
  try {
    const chatId = ctx.chat.id;
    clearWmTimer(chatId);

    // Redisdan ishonchli tarzda o'qiymiz
    const rawState = await redisConnection.get(`wm_state:${chatId}`);
    if (!rawState) {
      return ctx.reply(
        "⚠️ Sessiya eskirgan yoki topilmadi. Qaytadan boshlang.",
      );
    }

    const state = JSON.parse(rawState);
    const queue = state.queue || [];

    // 🤖 Qaysi fanga qaytishni aniqlaymiz
    let backAction;
    if (state.isUgc) {
      backAction = state.subjectId ? `ugc_subj_${state.subjectId}` : "my_tests";
    } else {
      const subjKey = state.subjectKey || "main";
      backAction = (subjKey !== "main" && SUBJECTS[subjKey]) ? `post_subj_${subjKey}` : "back_to_main";
    }

    // 🏆 G'alaba ekrani
    if (queue.length === 0) {
      await redisConnection.del(`wm_state:${chatId}`);
      await lastMistakesCache.clear(chatId).catch(() => {});
      return safeEdit(
        ctx,
        `🎉 <b>Tabriklaymiz! Barcha xatolarni yengdingiz!</b>\n\nSiz <b>${state.total} ta</b> xatoning barchasini qayta ishlab, to'g'ri javoblarni o'zlashtirdingiz! 🧠💪`,
        {
          parse_mode: "HTML",
          ...Markup.inlineKeyboard([
            [Markup.button.callback("🔙 Fan menyusiga qaytish", safeCallbackData(backAction, 64))],
          ]),
        },
      );
    }

    // 🎯 Navbatdagi savolni olamiz
    const q = queue[0];
    const qText = q.question || "Savol matni yo'q";

    // Q-18: Variantlari yetarli bo'lmagan savol uchun sun'iy "Variant B" yaratmaymiz — tashlab o'tamiz
    let options = Array.isArray(q.options)
      ? q.options.map((o) => String(o ?? "").trim()).filter(Boolean)
      : [];
    let correctIdx = typeof q.correct_index === "number" ? q.correct_index : 0;

    if (options.length < 2) {
      state.queue.shift();
      await redisConnection.set(`wm_state:${chatId}`, JSON.stringify(state), "EX", 3600);
      return sendNextInlineMistake(ctx);
    }
    if (correctIdx < 0 || correctIdx >= options.length) {
      correctIdx = 0;
    }

    // Taymerni yangilab saqlaymiz (15 soniya shundan boshlab hisoblanadi)
    state.step = (state.step || 0) + 1;
    state.awaitingNext = false;
    state.startTime = Date.now();
    await redisConnection.set(
      `wm_state:${chatId}`,
      JSON.stringify(state),
      "EX",
      3600,
    );

    // Ekranga chiziladigan matn
    let text =
      `🎯 <b>Xatolar ustida ishlash</b> (Qoldi: ${queue.length} ta)\n` +
      `⏱ <i>Vaqt limiti: 20 soniya</i>\n━━━━━━━━━━━━━━━━\n` +
      `<b>Savol:</b>\n${escapeHtml(String(qText))}\n\n`;

    const buttons = [];
    const labels = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
    let row = [];

    // Tugmalarni yasash (Har qatorda 2 tadan)
    options.forEach((opt, i) => {
      const isCorrect = i === correctIdx;
      const lbl = labels[i] || `${i + 1}`;
      text += `<b>${lbl})</b> ${escapeHtml(String(opt))}\n`;
      row.push(
        Markup.button.callback(`${lbl}`, `wm_ans_${state.step}_${i}_${isCorrect ? 1 : 0}`),
      );

      if (row.length === 2 || i === options.length - 1) {
        buttons.push(row);
        row = [];
      }
    });

    buttons.push([Markup.button.callback("🛑 To'xtatish", "wm_stop")]);

    // Ekran holatiga qarab xavfsiz jo'natish
    // 🛑 UX Flow: Ekran holatiga qarab xavfsiz jo'natish va Message ID ni olish
    let msgId;
    if (ctx.callbackQuery && ctx.callbackQuery.message) {
      await safeEdit(ctx, text, { parse_mode: "HTML", ...Markup.inlineKeyboard(buttons) });
      msgId = ctx.callbackQuery.message.message_id;
    } else {
      const sentMsg = await ctx.reply(text, { parse_mode: "HTML", ...Markup.inlineKeyboard(buttons) });
      msgId = sentMsg?.message_id;
    }

    // Haqiqiy avto-taymer (20 soniya)
    const wmTimer = setTimeout(async () => {
      activeWmTimers.delete(chatId);
      const unlock = await mutex.lock(`wm_ans:${chatId}`);
      try {
        const rawState = await redisConnection.get(`wm_state:${chatId}`);
        if (!rawState) return; // O'yin allaqachon tugagan

        const checkState = JSON.parse(rawState);
        // Agar foydalanuvchi hali javob bermagan bo'lsa (startTime o'zgarmagan bo'lsa)
        if (checkState.startTime === state.startTime) {
          const timedOutQ = checkState.queue.shift(); // Savolni boshidan olamiz
          if (timedOutQ) checkState.queue.push(timedOutQ); // Va dublyajsiz oxiriga o'tkazamiz
          checkState.awaitingNext = true;
          await redisConnection.set(`wm_state:${chatId}`, JSON.stringify(checkState), "EX", 3600);

          const correctText = q.correct_ans || (q.options ? q.options[q.correct_index] : "Noma'lum");

          // Ekranni yangilab qo'yamiz (xabar matni o'zgaradi)
          if (msgId) {
            await ctx.telegram.editMessageText(chatId, msgId, undefined,
              `⏳ <b>Vaqt tugadi!</b> (20 soniyadan o'tib ketdi)\n\nSiz hech qanday javob belgilamadingiz.\nTo'g'ri javob:\n<b>✅ ${escapeHtml(String(correctText))}</b>\n\n<i>Bu savol ro'yxat oxiriga tushdi!</i>`,
              {
                parse_mode: "HTML",
                ...Markup.inlineKeyboard([[Markup.button.callback("➡️ Davom etish", "wm_next")]])
              }
            ).catch(() => { });
          }
        }
      } catch (err) {
        console.error("Inline Timeout Xatosi:", err.message);
      } finally {
        unlock();
      }
    }, 20000);
    wmTimer.unref();
    activeWmTimers.set(chatId, wmTimer);
  } catch (error) {
    console.error(
      `[sendNextInlineMistake Xatosi - Chat: ${ctx.chat.id}]:`,
      error,
    );
    await ctx
      .answerCbQuery("❌ Savolni chiqarishda xato yuz berdi!", {
        show_alert: true,
      })
      .catch(() => { });
  }
}

// Interaktiv javobni tekshirish (HIMOYALANGAN & IDEMPOTENT)
async function cbWmAns(ctx) {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const unlock = await mutex.lock(`wm_ans:${chatId}`);
  try {
    clearWmTimer(chatId);

    // Redisdan o'qiymiz
    const rawState = await redisConnection.get(`wm_state:${chatId}`);
    if (!rawState) {
      return ctx
        .answerCbQuery(
          "⚠️ Sessiya eskirgan yoki o'yin yakunlangan. Qayta boshlang.",
          { show_alert: true },
        )
        .catch(() => { });
    }

    const state = JSON.parse(rawState);
    const queue = state.queue || [];
    if (!queue.length) return ctx.answerCbQuery().catch(() => { });

    // Idempotency & double-tap guard: step va awaitingNext tekshiruvi
    const cbData = String(ctx.callbackQuery?.data || '');
    let isCorrect = false;
    let step = null;

    const match = cbData.match(/^wm_ans_(\d+)_(\d+)_([01])$/);
    if (match) {
      step = parseInt(match[1], 10);
      isCorrect = match[3] === '1';
    } else {
      isCorrect = parseSuffix(cbData, 'wm_ans_') === '1';
    }

    if (step !== null && state.step && step !== state.step) {
      // Eski yoki kelajakdagi qadam (double-tap e'tiborsiz qoldiriladi)
      return ctx.answerCbQuery().catch(() => {});
    }
    if (state.awaitingNext) {
      // Hozir "➡️ Davom etish" kutilmoqda, takroriy bosish rad etiladi
      return ctx.answerCbQuery().catch(() => {});
    }

    const q = queue.shift();

    // Taymer tekshiruvi (20 soniya)
    const elapsed = Date.now() - (state.startTime || Date.now());
    const isTimeout = elapsed > 20000;

    if (isCorrect && !isTimeout) {
      await ctx.answerCbQuery("✅ Ajoyib! To'g'ri.").catch(() => { });
      // Holatni yangilab saqlaymiz
      await redisConnection.set(
        `wm_state:${chatId}`,
        JSON.stringify(state),
        "EX",
        3600,
      );
      return sendNextInlineMistake(ctx);
    } else {
      // Xato yoki Taymer tugagan bo'lsa
      queue.push(q);
      state.awaitingNext = true;
      await redisConnection.set(
        `wm_state:${chatId}`,
        JSON.stringify(state),
        "EX",
        3600,
      );

      const correctText =
        q.correct_ans || (q.options ? q.options[q.correct_index] : "Noma'lum");
      const failMsg = isTimeout
        ? `⏳ <b>Vaqt tugadi!</b> (20 soniyadan o'tib ketdi)`
        : `❌ <b>Yana xato qildingiz!</b>`;

      await safeEdit(
        ctx,
        `${failMsg}\n\nTo'g'ri javob:\n<b>✅ ${escapeHtml(String(correctText))}</b>\n\n<i>Bu savol ro'yxat oxiriga tushdi, uni to'g'ri topmaguningizcha o'yin tugamaydi!</i>`,
        {
          parse_mode: "HTML",
          ...Markup.inlineKeyboard([
            [Markup.button.callback("➡️ Davom etish", "wm_next")],
            [Markup.button.callback("🛑 To'xtatish", "wm_stop")],
          ]),
        },
      );
    }
  } catch (error) {
    console.error(`[cbWmAns Xatosi - Chat: ${ctx.chat?.id}]:`, error);
    await ctx
      .answerCbQuery("❌ Javobni tekshirishda xatolik yuz berdi!", {
        show_alert: true,
      })
      .catch(() => { });
  } finally {
    unlock();
  }
}

async function cbWmNext(ctx) {
  clearWmTimer(ctx.chat.id);
  await ctx.answerCbQuery().catch(() => { });
  try {
    const chatId = ctx.chat?.id;
    if (chatId) {
      const rawState = await redisConnection.get(`wm_state:${chatId}`);
      if (rawState) {
        const state = JSON.parse(rawState);
        state.awaitingNext = false;
        await redisConnection.set(`wm_state:${chatId}`, JSON.stringify(state), "EX", 3600);
      }
    }
  } catch {}
  return sendNextInlineMistake(ctx);
}

async function cbWmStop(ctx) {
  const chatId = ctx.chat?.id;
  clearWmTimer(chatId);
  await ctx.answerCbQuery().catch(() => {});
  if (chatId) {
    const rawState = await redisConnection.get(`wm_state:${chatId}`);
    await redisConnection.del(`wm_state:${chatId}`).catch(() => {});
    if (rawState) {
      try {
        const state = JSON.parse(rawState);
        if (state.isUgc) {
          if (state.subjectId) {
            return showUgcSubjectBlocks(ctx, state.subjectId);
          }
          return showUgcSubjectBlocks(ctx, null, null);
        } else if (state.subjectKey && state.subjectKey !== "main" && SUBJECTS[state.subjectKey]) {
          return renderSubjectMenu(ctx, state.subjectKey);
        }
      } catch {}
    }
  }
  return cbOfficialTests(ctx);
}
// AI Tutor Endi faqat kerakli sahifani tahlil qiladi
async function cbAiExplainMistakes(ctx) {
  await ctx.answerCbQuery().catch(() => { });
  const cbData = String(ctx.callbackQuery?.data || "");
  let resultId = null;
  let page = 0;
  const scopedMatch = cbData.match(/^ai_explain_mistakes:([a-zA-Z0-9_-]+):(\d+)$/);
  if (scopedMatch) {
    resultId = scopedMatch[1];
    page = parseInt(scopedMatch[2], 10);
  } else if (cbData.startsWith("ai_explain_mistakes_")) {
    page = parseInt(cbData.replace("ai_explain_mistakes_", ""), 10);
  }
  const chatId = ctx.from?.id || ctx.chat?.id;
  const userId = ctx.from?.id;
  const { isAdmin } = require("../core/utils");
  const limitCheck = await aiRateLimiter.checkUserLimit(userId, false, isAdmin(userId));
  if (!limitCheck.allowed) {
    return ctx.answerCbQuery("📊 AI tahlil limitingiz tugagan. Iltimos, keyinroq urinib ko'ring.", { show_alert: true }).catch(() => {});
  }

  const mistakes = await loadMistakesByResultId(chatId, resultId);
  if (!mistakes || mistakes.length === 0) {
    return ctx.answerCbQuery("⚠️ Xatoliklar topilmadi yoki vaqti tugagan!", { show_alert: true }).catch(() => { });
  }

  const startIdx = page * 5;
  const currentMistakes = mistakes.slice(startIdx, startIdx + 5);

  await safeEdit(
    ctx,
    `🧠 <i>AI Tutor hozirgi sahifadagi ${currentMistakes.length} ta xatolaringizni tahlil qilmoqda...</i>\n\n⏳ <i>Iltimos, kuting.</i>`,
    { parse_mode: "HTML" },
  );

  try {
    const rawExplanation = await aiService.explainMistakesBatch(currentMistakes);
    const isTypedResult = rawExplanation && typeof rawExplanation === 'object' && 'ok' in rawExplanation;
    const explanation = isTypedResult ? (rawExplanation.text || '') : rawExplanation;
    const isSuccess = isTypedResult
      ? rawExplanation.ok === true
      : Boolean(explanation && !explanation.startsWith("⚠️") && !explanation.startsWith("🤖 Kechirasiz"));
    if (isSuccess) {
      await aiRateLimiter.recordUserUsage(userId).catch(() => {});
    }
    await safeEdit(
      ctx,
      `🤖 <b>AI Tutor Tahlili (Sahifa: ${page + 1}):</b>\n\n${explanation}`,
      {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback(
              "🔙 Xatolarga qaytish",
              `review_mistakes_${page}`,
            ),
          ],
          [Markup.button.callback("🏠 Asosiy Menyu", "back_to_main")],
        ]),
      },
    );
  } catch (e) {
    console.error("cbAiExplainMistakes error:", e.message);
    await safeEdit(
      ctx,
      "⚠️ AI tahlilida kutilmagan xatolik yuz berdi. Iltimos, qaytadan urinib ko'ring.",
      {
        parse_mode: "HTML",
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback(
              "🔙 Xatolarga qaytish",
              `review_mistakes_${page}`,
            ),
          ],
        ]),
      },
    );
  }
}

async function cbPostMain(ctx) {
  clearWmTimer(ctx.chat.id);
  await safeAnswerCb(ctx);
  await safeEdit(
    ctx,
    "🏛 <b>Asosiy Menyu</b>\n\nQuyidagi bo'limlardan birini tanlang:",
    {
      parse_mode: "HTML",
      ...getMainKeyboard(),
    },
  );
}

async function cbPostSubj(ctx) {
  clearWmTimer(ctx.chat?.id);
  await safeAnswerCb(ctx);
  const subjectKey = parseSuffix(ctx.callbackQuery.data, "post_subj_");
  if (!SUBJECTS[subjectKey]) {
    return cbOfficialTests(ctx);
  }
  const userId = ctx.from?.id;
  await safeEdit(
    ctx,
    `📚 <b>${escapeHtml(SUBJECTS[subjectKey] || "Fan")}</b>\n\nBlokni tanlang:`,
    { parse_mode: "HTML", ...getBlocksKeyboard(subjectKey, 0, userId) },
  );
}

// ─── SHELF RESUME ─────────────────────────────────────────────

async function resumeTestFromShelf(ctx, savedTest) {
  const chatId = ctx.chat.id;
  const unlock = await mutex.lock(`poll:${chatId}`);
  try {
    const existing = await sessionService.getActiveTest(chatId);
    if (existing) {
      if (existing.status === 'preparing') {
        await sessionService.deleteActiveTest(chatId);
      } else {
        const kb = existing.status === 'paused'
          ? Markup.inlineKeyboard([
              [Markup.button.callback("▶️ Davom etish", "resume_test")],
              [Markup.button.callback("🛑 Faol testni to'xtatish", "force_finish")],
            ])
          : Markup.inlineKeyboard([
              [Markup.button.callback("🛑 Faol testni to'xtatish", "force_finish")],
            ]);
        return ctx.reply(
          "⚠️ Sizda hozirda faol test mavjud. Avval uni yakunlang yoki to'xtating.",
          { parse_mode: "HTML", ...kb },
        );
      }
    }

    await safeDelete(ctx);
    const prog = savedTest.progress || {
      current_index: 0,
      correct: 0,
      mistakes: [],
    };
    const totalQuestions = (savedTest.questions || []).length;
    const isCompleted = totalQuestions > 0 && (prog.current_index || 0) >= totalQuestions;
    const currentIdx = isCompleted ? 0 : (prog.current_index || 0);
    const correctCount = isCompleted ? 0 : (prog.correct || 0);
    const mistakesList = isCompleted ? [] : (prog.mistakes || []);

    const trackingFields = createQuizSessionFields({
      isUgc: Boolean(savedTest.isUgc) || String(savedTest.testId).startsWith("ugc_") || Boolean(savedTest.subjectId),
      segmentStartedAt: Date.now(),
    });
    await sessionService.setActiveTest(chatId, {
      ...trackingFields,
      chatType: "private",
      initiatorId: ctx.from.id,
      subjectKey: savedTest.subject,
      testId: savedTest.testId,
      subjectId: savedTest.subjectId || null,
      creatorId: savedTest.creatorId || null,
      isUgc: trackingFields.sourceType === "ugc",
      shelfFolder: savedTest.folderName || null,
      blockName: savedTest.testName,
      sessionQuestions: isCompleted ? prepareShuffledQuestions(savedTest.questions) : savedTest.questions,
      qIdx: currentIdx,
      startTime: Date.now(),
      pollId: null,
      msgId: null,
      correct: correctCount,
      wrong: mistakesList.length,
      mistakes: mistakesList,
      consecutiveTimeouts: 0,
      groupScores: {},
      finished: false,
      status: "running",
      transitionLock: null,
      questionState: "RUNNING",
    });

    const startLabel =
      (!isCompleted && currentIdx > 0)
        ? `<b>${currentIdx + 1}-savoldan davom etamiz!</b>\n\n💡 <i>Oldingi natijalaringiz saqlanib qolgan.</i>`
        : "<b>Test boshidan (1-savoldan) qayta boshlanmoqda!</b>";

    await ctx.telegram.sendMessage(
      chatId,
      `📥 <b>Javondan test yuklandi!</b>\n\n` +
      `📚 Fan: <b>${escapeHtml(savedTest.subject)}</b>\n` +
      `📝 Test: <b>${escapeHtml(savedTest.testName)}</b>\n\n` +
      `${startLabel}`,
      { parse_mode: "HTML" },
    );

    await wait(1500);
    await sendNextQuestion(chatId, ctx.telegram);
  } catch (e) {
    console.error("resumeTestFromShelf error:", e.message);
  } finally {
    unlock();
  }
}
// ─── MAJBURIY TO'XTATISH (FORCE FINISH) ───
async function cbForceFinish(ctx) {
  const cbData = String(ctx.callbackQuery?.data || "");
  const cbMatch = cbData.match(/^force_finish:([a-zA-Z0-9_-]+)$/);
  const cbAttemptId = cbMatch ? cbMatch[1] : null;
  const chatId = ctx.chat.id;
  const unlock = await mutex.lock(`poll:${chatId}`);
  try {
    // 1. Faol test sessiyasini topib, barcha harakatlarni muzlatamiz
    const session = await sessionService.getActiveTest(chatId);
    if (cbAttemptId && (!session || (session.attemptId && session.attemptId !== cbAttemptId))) {
      // Q-02: Eski "Bekor qilish" tugmasi yangi faol testni to'xtatib qo'ymasligi kerak
      return ctx.answerCbQuery("⚠️ Bu tugma eskirgan testga tegishli.", { show_alert: true }).catch(() => {});
    }
    await ctx.answerCbQuery("🛑 Test yakunlanmoqda...").catch(() => { });
    if (session) {
      if (ctx.chat?.type !== "private") {
        const { canManageLobbyOrGame } = require("./groupQuizLogic");
        const canManage = await canManageLobbyOrGame(ctx, chatId, ctx.from?.id, session.initiatorId);
        if (!canManage) {
          return ctx.answerCbQuery("⚠️ Guruhda testni faqat tashabbuskor yoki guruh admini yakunlaya oladi!", { show_alert: true }).catch(() => {});
        }
      }
      if (session.msgId) {
        await ctx.telegram.stopPoll(chatId, session.msgId).catch(() => { });
      }
      if (session.pollId) {
        await sessionService.deletePollChat(session.pollId).catch(() => { });
        session.pollId = null;
      }
      try {
        await cancelSessionTimer(session, chatId);
      } catch {
        /* silent */
      }
      await sessionService.deleteActiveTest(chatId).catch(() => { });
      await groupTestCache.delete(chatId);
    }
  } finally {
    unlock();
  }

  await safeDelete(ctx); // Bosilgan menyuni ekrandan tozalaymiz

  await ctx.reply(
    "✅ <b>Faol test majburiy to'xtatildi va xotira tozalandi.</b>\n\nEndi hech qanday xatoliksiz bemalol yangi test boshlashingiz mumkin.",
    {
      parse_mode: "HTML",
      ...Markup.inlineKeyboard([
        [Markup.button.callback("➕ Yangi test boshlash", "official_tests")],
        [Markup.button.callback("🏠 Asosiy Menyu", "back_to_main")],
      ]),
    }
  );
}

// ─── RESUME TEST ─────────────────────────────────────────────
async function cbResumeTest(ctx) {
  const cbData = String(ctx.callbackQuery?.data || "");
  const cbMatch = cbData.match(/^resume_test:([a-zA-Z0-9_-]+)$/);
  const cbAttemptId = cbMatch ? cbMatch[1] : null;
  const chatId = ctx.chat?.id || ctx.from?.id;

  const unlock = await mutex.lock(`poll:${chatId}`);
  try {
    const session = await sessionService.getActiveTest(chatId);
    if (cbAttemptId && (!session || (session.attemptId && session.attemptId !== cbAttemptId))) {
      return ctx.answerCbQuery("⚠️ Bu tugma eskirgan testga tegishli.", { show_alert: true }).catch(() => {});
    }
    if (session && session.status === 'paused') {
      if (ctx.chat?.type !== "private") {
        const { canManageLobbyOrGame } = require("./groupQuizLogic");
        const canManage = await canManageLobbyOrGame(ctx, chatId, ctx.from?.id, session.initiatorId);
        if (!canManage) {
          return ctx.answerCbQuery("⚠️ Guruhda testni faqat tashabbuskor yoki guruh admini davom ettira oladi!", { show_alert: true }).catch(() => {});
        }
      }
      await ctx.answerCbQuery("Davom etamiz...").catch(() => {});
      await ctx.deleteMessage().catch(() => {});
      resumeSessionTiming(session);
      await sessionService.setActiveTest(chatId, session);
      const { sendNextQuestion } = require("./coreQuiz");
      await sendNextQuestion(chatId, ctx.telegram);
    } else {
      await ctx.answerCbQuery().catch(() => {});
    }
  } catch (e) {
    console.error("cbResumeTest error:", e.message);
  } finally {
    unlock();
  }
}

// ─── MARATHON CONTINUATION (Q-12) ─────────────────────────────
async function cbMarathonContinue(ctx) {
  await ctx.answerCbQuery("🏃‍♂️ Keyingi marafon bloki yuklanmoqda...").catch(() => {});
  const chatId = ctx.chat?.id || ctx.from?.id;
  const cbData = String(ctx.callbackQuery?.data || "");
  const match = cbData.match(/^marathon_cont_([a-zA-Z0-9_-]+)$/);
  if (!match) return;
  const contId = match[1];

  const raw = await redisConnection.get(`marathon_next:${chatId}:${contId}`).catch(() => null);
  if (!raw) {
    return ctx.answerCbQuery("⚠️ Marafon davom ettirish havolasi eskirgan.", { show_alert: true }).catch(() => {});
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return ctx.answerCbQuery("⚠️ Marafon ma'lumotlari buzilgan.", { show_alert: true }).catch(() => {});
  }

  const nextBlock = Array.isArray(payload.marathonBlocks) ? payload.marathonBlocks[payload.nextBlockIdx] : null;
  if (!nextBlock) {
    return ctx.answerCbQuery("✅ Barcha marafon bloklari yakunlangan!", { show_alert: true }).catch(() => {});
  }

  const unlock = await mutex.lock(`poll:${chatId}`);
  try {
    if (await checkActiveTestConflict(ctx, chatId)) return;
    await safeDelete(ctx);
    const nextTestId = payload.isOfficial
      ? (nextBlock.id || nextBlock.test_id)
      : `ugc_${nextBlock.id || nextBlock.test_id}`;
    const { loadMarathonBlockQuestions } = require("../domain/quiz/marathonBlockRefs");
    const lazyQuestions = await loadMarathonBlockQuestions(nextBlock, {
      subjectKey: payload.subjectKey,
    });
    const testData = {
      ...nextBlock,
      ...(lazyQuestions.length > 0 ? { questions: lazyQuestions } : {}),
      subject_id: payload.subjectId || nextBlock.subject_id || null,
      creator_id: payload.creatorId || nextBlock.creator_id || null,
      isMarathon: true,
      marathonBlocks: payload.marathonBlocks,
      currentBlockIdx: payload.nextBlockIdx,
    };
    await initAndStartTest(chatId, ctx.telegram, payload.subjectKey, nextTestId, testData, ctx.from.id, "private");
  } finally {
    unlock();
  }
}

// ─── REGISTER ────────────────────────────────────────────────
function register(bot) {
  bot.action("official_tests", (ctx) => cbOfficialTests(ctx));
  bot.action("menu_test", (ctx) => cbOfficialTests(ctx));
  bot.action(/^subj_/, (ctx) => cbSubject(ctx));
  bot.action(/^page_/, (ctx) => cbPage(ctx));
  bot.action(/^start_test_/, (ctx) => cbStartTest(ctx));
  bot.action(/^mock_/, (ctx) => cbStartTest(ctx));
  bot.action(/^ugc_start_/, (ctx) => cbUgcStart(ctx));
  bot.action(/^ugc_subj_p_(\d+)_(\d+)$/, async (ctx) => {
    await safeAnswerCb(ctx);
    await showUgcSubjectBlocks(ctx, ctx.match[1], null, null, parseInt(ctx.match[2], 10));
  });
  bot.action(/^ugc_subj_/, cbUgcSubj);
  bot.action("room_ready", (ctx) => cbRoomReady(ctx));
  bot.action("room_start", (ctx) => cbRoomStart(ctx));
  bot.action("room_cancel", (ctx) => cbRoomCancel(ctx));
  const groupQuizLogic = require("./groupQuizLogic");
  bot.action("room_toggle_auto", (ctx) => groupQuizLogic.cbRoomToggleAuto(ctx));
  bot.action(/^user_ready_start(?::([a-zA-Z0-9_-]+))?$/, (ctx) => cbUserReadyStart(ctx));
  bot.action(/^resume_test(?::([a-zA-Z0-9_-]+))?$/, (ctx) => cbResumeTest(ctx));

  bot.action(/^wm_menu[_:]/, (ctx) => cbWorkMistakesMenu(ctx));
  bot.action(/^wm_start_inline[_:]/, (ctx) => cbWmStartInline(ctx));
  bot.action(/^wm_start_quiz[_:]/, (ctx) => cbWmStartQuiz(ctx));
  bot.action(/^wm_ans_/, (ctx) => cbWmAns(ctx));
  bot.action("wm_next", (ctx) => cbWmNext(ctx));
  bot.action("wm_stop", cbWmStop);

  bot.action("post_main", (ctx) => cbPostMain(ctx));
  bot.action(/^post_subj_/, (ctx) => cbPostSubj(ctx));
  bot.action(/^post_start_/, (ctx) => cbPostStart(ctx));
  bot.action(/^adaptive_/, (ctx) => cbAdaptiveTest(ctx));
  bot.action(/^adp_run_/, (ctx) => cbAdaptiveRun(ctx));
  bot.action("room_next_block", (ctx) => cbRoomNextBlock(ctx));
  bot.action(/^marathon_cont_/, (ctx) => cbMarathonContinue(ctx));

  bot.action(/^force_finish(?::([a-zA-Z0-9_-]+))?$/, (ctx) => cbForceFinish(ctx));
  bot.action(/^pause_resume(?::([a-zA-Z0-9_-]+))?$/, (ctx) => cbPauseResume(ctx));
  bot.action(/^pause_finish(?::([a-zA-Z0-9_-]+))?$/, (ctx) => cbPauseFinish(ctx));
  bot.action(/^pause_shelf(?::([a-zA-Z0-9_-]+))?$/, (ctx) => cbPauseShelf(ctx));

  // Mistakes review & AI Tutor actions
  bot.action(/^review_mistakes/, (ctx) => cbReviewMistakes(ctx));
  bot.action(/^ai_explain_mistakes/, (ctx) => cbAiExplainMistakes(ctx));

  // Group quiz results & ephemeral analysis (Telegram 10.4) — wrapped to prevent `next` arg bug (BUG-012)
  bot.action(/^my_group_quiz_result(?::([a-zA-Z0-9_-]+))?$/, (ctx) => cbMyGroupQuizResult(ctx));
}

module.exports = {
  register,
  // Backward-compatible re-exports for workers.js / index.js
  finishTest,
  handlePollAnswer,
  questionTimeout,
  cbStopTest,
  cbPauseResume,
  cbPauseFinish,
  cbPauseShelf,
  cbForceFinish,
  cbResumeTest,
  cbUserReadyStart,
  cbStartTest,
  cbMarathonContinue,
  cbReviewMistakes,
  cbAiExplainMistakes,
  cbAdaptiveTest,
  cbMyGroupQuizResult,
  showUgcSubjectBlocks,
  cbUgcSubj,
  cbAdaptiveRun,
  startUgcTest,
  checkActiveTestConflict,
  resumeTestFromShelf,
  sendNextQuestion,
  initAndStartTest,
  cbOfficialTests,
  cbSubject,
  cbWmStartInline,
  cbWmStartQuiz,
  cbWmAns,
  cbWmNext,
  cbWmStop,
  clearWmTimer,
};
