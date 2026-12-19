'use strict';

const { Markup } = require('telegraf');
const { TTLMap, escapeHtml, escapeTelegramHtml, decodeHtmlEntities, safeCallbackData, safeEdit } = require('../core/utils');
const { buildWidgetMessage, isValidWebAppUrl, buildInlineFlashcardWidgetHtml } = require('../services/widgetService');
const logger = require('../core/logger');

// Active cram sessions (2 hours TTL to prevent memory leaks)
const cramSessions = new TTLMap(2 * 60 * 60 * 1000);

/**
 * Saves cram session into L1 TTLMap and L2 Redis cache.
 */
async function saveCramSession(userKey, session) {
  if (!userKey || !session) return;
  cramSessions.set(userKey, session);
  try {
    const redis = require('../services/redisService');
    if (redis && typeof redis.set === 'function') {
      await redis.set(`cram_session:${userKey}`, JSON.stringify(session), 'EX', 7200);
    }
  } catch {}
}

/**
 * Retrieves cram session from L1 TTLMap, falling back to L2 Redis cache.
 */
async function getCramSession(userKey) {
  if (!userKey) return null;
  let sess = cramSessions.get(userKey);
  if (sess) return sess;
  try {
    const redis = require('../services/redisService');
    if (redis && typeof redis.get === 'function') {
      const raw = await redis.get(`cram_session:${userKey}`);
      if (raw) {
        sess = JSON.parse(raw);
        cramSessions.set(userKey, sess);
        return sess;
      }
    }
  } catch {}
  return null;
}

let _customMemoryDb = null;
function setMemoryDb(db) {
  _customMemoryDb = db;
}

/**
 * Returns formatted subject title from key.
 * @param {string} key
 * @returns {string}
 */
function formatSubjectTitle(key) {
  if (!key) return '';
  return String(key)
    .split('_')
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * Generates visual progress bar.
 * @param {number} percent
 * @returns {string}
 */
function makeProgressBar(percent) {
  const totalBars = 10;
  const filledBars = Math.max(0, Math.min(totalBars, Math.round((percent / 100) * totalBars)));
  const emptyBars = totalBars - filledBars;
  return `${'🟩'.repeat(filledBars)}${'⬜'.repeat(emptyBars)} ${percent}%`;
}

/**
 * Resolves the true text of the correct answer from question object.
 * Handles numeric correct_index, string index, direct correct_ans, and cleans option prefixes.
 *
 * @param {object} q 
 * @returns {string} Clean correct answer string
 */
function extractCorrectAnswerText(q) {
  if (!q) return 'To\'g\'ri javob';
  const options = Array.isArray(q.options) ? q.options : [];

  // 1. Check numeric correct_index, correct_option, or numeric answer
  let idx = -1;
  if (typeof q.correct_index === 'number') {
    idx = q.correct_index;
  } else if (typeof q.correct_option === 'number') {
    idx = q.correct_option;
  } else if (typeof q.answer === 'number') {
    idx = q.answer;
  } else if (typeof q.correct_index === 'string' && /^\d+$/.test(q.correct_index.trim())) {
    idx = parseInt(q.correct_index.trim(), 10);
  } else if (typeof q.answer === 'string' && /^\d+$/.test(q.answer.trim())) {
    idx = parseInt(q.answer.trim(), 10);
  } else if (typeof q.a === 'number') {
    idx = q.a;
  }

  if (idx >= 0 && idx < options.length) {
    const optText = options[idx];
    if (typeof optText === 'string' && optText.trim()) {
      return optText.replace(/^[#*+]?\s*(\[[xX ]\]\s*)?(?:[A-Za-z0-9][\)\.\-]|[•\-\*])\s*/, '').trim() || optText.trim();
    }
  }

  // 2. Direct string answer properties
  if (typeof q.correct_ans === 'string' && q.correct_ans.trim()) {
    return q.correct_ans.trim();
  }
  if (typeof q.correct_text === 'string' && q.correct_text.trim()) {
    return q.correct_text.trim();
  }
  if (typeof q.answer === 'string' && q.answer.trim() && isNaN(Number(q.answer.trim()))) {
    return q.answer.trim();
  }
  if (typeof q.a === 'string' && q.a.trim() && isNaN(Number(q.a.trim()))) {
    return q.a.trim();
  }

  // 3. Fallback to first option if available
  if (options.length > 0 && typeof options[0] === 'string' && options[0].trim()) {
    return options[0].replace(/^[#*+]?\s*(\[[xX ]\]\s*)?(?:[A-Za-z0-9][\)\.\-]|[•\-\*])\s*/, '').trim() || options[0].trim();
  }

  return 'To\'g\'ri javob';
}

/**
 * Initializes spaced repetition flashcard deck.
 *
 * @param {Array<object>} questions - Questions array
 * @returns {{ total: number, unlearned: number[], learned: number[], cards: Array<object> }}
 */
function initFlashcardDeck(questions = []) {
  if (!Array.isArray(questions) || questions.length === 0) {
    return {
      total: 0,
      unlearned: [],
      learned: [],
      cards: [],
    };
  }

  const cards = questions.map((q, idx) => {
    const rawQuestion = q.question || q.q || `Savol ${idx + 1}`;
    const questionText = decodeHtmlEntities(rawQuestion);
    const rawAnswer = extractCorrectAnswerText(q);
    const answerText = decodeHtmlEntities(rawAnswer);
    const options = (Array.isArray(q.options) ? q.options : []).map(opt => decodeHtmlEntities(opt));
    return {
      id: q.id !== undefined ? q.id : idx,
      question: questionText,
      answer: answerText,
      options,
      q: questionText,
      a: answerText,
    };
  });

  const crypto = require('crypto');
  const unlearned = cards.map((_, i) => i);

  return {
    deckId: crypto.randomBytes(6).toString('hex'),
    revision: 1,
    history: [],
    total: cards.length,
    unlearned,
    learned: [],
    cards,
  };
}

/**
 * Processes a spaced repetition card action.
 *
 * - 'known' (Swipe right): moves card index from unlearned to learned.
 * - 'repeat' (Swipe left): keeps card index in unlearned, appending to back of queue.
 * - 'undo': reverts the last 'known'/'repeat' action using deck.history (UX-17).
 * - 'restart': resets deck progress to initial state (UX-17).
 *
 * @param {object} deck - Spaced repetition deck
 * @param {'known'|'repeat'|'undo'|'restart'} action - User action
 * @param {number} [cardIdx] - Optional specific card index (defaults to unlearned[0])
 * @returns {object} Updated deck
 */
function processCardAction(deck, action, cardIdx = null) {
  if (!deck || !Array.isArray(deck.unlearned)) return deck;

  if (!Array.isArray(deck.history)) deck.history = [];
  if (!Array.isArray(deck.learned)) deck.learned = [];

  if (action === 'restart') {
    const totalCards = Array.isArray(deck.cards) ? deck.cards.length : Number(deck.total || 0);
    deck.unlearned = Array.from({ length: totalCards }, (_, i) => i);
    deck.learned = [];
    deck.history = [];
    deck.revision = (deck.revision || 0) + 1;
    return deck;
  }

  if (action === 'undo') {
    let last = deck.history.pop();
    if (!last && cardIdx !== null && cardIdx !== undefined) {
      const numericIdx = Number(cardIdx);
      if (!isNaN(numericIdx) && deck.learned.includes(numericIdx)) {
        last = { action: 'known', cardIdx: numericIdx };
      }
    }
    if (!last) return deck;
    if (last.action === 'known') {
      const learnedPos = deck.learned.indexOf(last.cardIdx);
      if (learnedPos !== -1) deck.learned.splice(learnedPos, 1);
      const unlearnedPos = deck.unlearned.indexOf(last.cardIdx);
      if (unlearnedPos !== -1) deck.unlearned.splice(unlearnedPos, 1);
      deck.unlearned.unshift(last.cardIdx);
    } else if (last.action === 'repeat') {
      const unlearnedPos = deck.unlearned.indexOf(last.cardIdx);
      if (unlearnedPos !== -1) deck.unlearned.splice(unlearnedPos, 1);
      deck.unlearned.unshift(last.cardIdx);
    }
    deck.revision = (deck.revision || 0) + 1;
    return deck;
  }

  const targetIdx = cardIdx !== null && cardIdx !== undefined
    ? Number(cardIdx)
    : deck.unlearned[0];

  if (targetIdx === undefined || isNaN(targetIdx)) return deck;

  if (action === 'known') {
    // Swipe right: move from unlearned to learned
    const pos = deck.unlearned.indexOf(targetIdx);
    if (pos !== -1) {
      deck.unlearned.splice(pos, 1);
    }
    if (!deck.learned.includes(targetIdx)) {
      deck.learned.push(targetIdx);
    }
    deck.history.push({ action: 'known', cardIdx: targetIdx });
    if (deck.history.length > 50) deck.history.shift();
    deck.revision = (deck.revision || 0) + 1;
  } else if (action === 'repeat') {
    // Swipe left: keep in unlearned, appending to the back of deck
    const pos = deck.unlearned.indexOf(targetIdx);
    if (pos !== -1) {
      deck.unlearned.splice(pos, 1);
    }
    const learnedPos = deck.learned.indexOf(targetIdx);
    if (learnedPos !== -1) {
      deck.learned.splice(learnedPos, 1);
    }
    deck.unlearned.push(targetIdx);
    deck.history.push({ action: 'repeat', cardIdx: targetIdx });
    if (deck.history.length > 50) deck.history.shift();
    deck.revision = (deck.revision || 0) + 1;
  }

  return deck;
}

/**
 * Builds view data for Telegram 10.4 Flashcard Widget and dual-mode fallbacks.
 *
 * @param {object} deck - Spaced repetition deck
 * @param {string} [subjectName] - Human-readable subject name
 * @param {string} [blockName] - Human-readable block name
 * @returns {object} View data object
 */
function buildFlashcardViewData(deck, subjectName = '', blockName = '') {
  if (!deck) {
    return {
      total: 0,
      learnedCount: 0,
      remainingCount: 0,
      percent: 0,
      cardIdx: null,
      question: '',
      answer: '',
      options: [],
      subjectName,
      blockName,
      isFinished: true,
      deck: { total: 0, unlearned: [], learned: [], cards: [] },
      title: 'Blitz-Flashcard',
    };
  }

  const total = Number(deck.total || deck.cards?.length || 0);
  const learnedCount = Array.isArray(deck.learned) ? deck.learned.length : 0;
  const remainingCount = Array.isArray(deck.unlearned) ? deck.unlearned.length : 0;
  const percent = total > 0 ? Math.round((learnedCount / total) * 100) : 0;
  const isFinished = remainingCount === 0;

  const currentCardIdx = remainingCount > 0 ? deck.unlearned[0] : null;
  const currentCard = currentCardIdx !== null && deck.cards ? deck.cards[currentCardIdx] : null;

  const question = currentCard ? (currentCard.question || currentCard.q || '') : '';
  const answer = currentCard ? (currentCard.answer || currentCard.a || '') : '';
  const options = currentCard?.options || [];

  return {
    deckId: deck.deckId || null,
    revision: deck.revision || 1,
    total,
    learnedCount,
    remainingCount,
    percent,
    cardIdx: currentCardIdx,
    question,
    answer,
    options,
    subjectName: subjectName || '',
    blockName: blockName || '',
    isFinished,
    deck,
    title: subjectName ? `${subjectName} - ${blockName || 'Flashcard'}` : 'Blitz-Flashcard',
  };
}

/**
 * Completes a 5-minute Blitz session cleanly when its timer expires (UX-11).
 * @returns {Promise<boolean>} true if session expired and completion summary was sent
 */
async function handleBlitzExpiration(ctx, userKey, session) {
  if (!session || !session.blitzMode || !session.blitzExpiresAt || Date.now() <= session.blitzExpiresAt) {
    return false;
  }
  session.blitzMode = false;
  await saveCramSession(userKey, session);

  const viewData = buildFlashcardViewData(session.deck, session.subjectName, session.blockName);
  const progress = makeProgressBar(viewData.percent);
  const summaryText =
    `⏱ <b>5-daqiqalik Blitz yakunlandi!</b>\n\n` +
    `📚 <b>${escapeHtml(session.subjectName || 'Fan')}</b>` +
    `${session.blockName ? ` • <i>${escapeHtml(session.blockName)}</i>` : ''}\n` +
    `✅ O'zlashtirildi: <b>${viewData.learnedCount} / ${viewData.total}</b>\n` +
    `${progress}`;

  const finishKeyboard = getCramFinishedKeyboard(session.subjectKey, session.testId);
  if (typeof ctx.answerCbQuery === 'function') {
    await ctx.answerCbQuery('⏱ 5-daqiqalik Blitz vaqti tugadi!', { show_alert: true }).catch(() => {});
  }
  if (typeof safeEdit === 'function' && ctx.callbackQuery) {
    await safeEdit(ctx, summaryText, { parse_mode: 'HTML', ...finishKeyboard }).catch(() => {});
  } else if (typeof ctx.reply === 'function') {
    await ctx.reply(summaryText, { parse_mode: 'HTML', ...finishKeyboard }).catch(() => {});
  }
  return true;
}

/**
 * Builds compact utility keyboard for native sendWidget messages.
 * Does not duplicate 'Qaytarish' or 'Bilib oldim' because those actions
 * are already rendered directly inside the interactive HTML widget itself.
 *
 * @returns {object} Telegraf inline keyboard markup
 */
function getWidgetInlineKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('⚡ 5-daqiqalik Blitz', safeCallbackData('cram_blitz')),
      Markup.button.callback('🏁 Chiqish', 'cram_exit'),
    ],
  ]);
}

/**
 * Builds dual-mode fallback inline keyboard for Telegram clients.
 *
 * Row 1: [ 👁 Javobni ko'rish ] / [ 🙈 Yashirish ]
 * Row 2: [ 👈 Qiyin (Qaytarish) ] | [ 👉 Bilib oldim ]
 * Row 3: [ ⚡ 5-daqiqalik Blitz ] | [ 🏁 Chiqish ]
 *
 * @param {number|null} cardIdx - Current card index
 * @param {boolean} [isRevealed=false] - Whether the answer is currently revealed
 * @returns {object} Telegraf inline keyboard markup
 */
function getFlashcardFallbackKeyboard(cardIdx, isRevealed = false) {
  const safeIdx = cardIdx !== null && cardIdx !== undefined ? cardIdx : 0;

  const row1 = [
    isRevealed
      ? Markup.button.callback('🙈 Yashirish', safeCallbackData(`cram_hide_${safeIdx}`))
      : Markup.button.callback('👁 Javobni ko\'rish', safeCallbackData(`cram_reveal_${safeIdx}`)),
  ];

  const row2 = [
    Markup.button.callback('👈 Qiyin (Qaytarish)', safeCallbackData(`cram_repeat_${safeIdx}`)),
    Markup.button.callback('👉 Bilib oldim', safeCallbackData(`cram_known_${safeIdx}`)),
  ];

  const row3 = [
    Markup.button.callback('⚡ 5-daqiqalik Blitz', safeCallbackData('cram_blitz')),
    Markup.button.callback('🏁 Chiqish', 'cram_exit'),
  ];

  return Markup.inlineKeyboard([row1, row2, row3]);
}

/**
 * Builds finished completion keyboard.
 *
 * @param {string} subjectKey
 * @param {string|number} testId
 * @returns {object}
 */
function getCramFinishedKeyboard(subjectKey, testId) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('🔄 Qaytadan boshlash', safeCallbackData(`cram_start_${subjectKey}_${testId}`)),
      Markup.button.callback('🏁 Chiqish', 'cram_exit'),
    ],
  ]);
}

/**
 * Safely compacts and bounds widget state under Telegram Bot API 1024-byte limits.
 * Spec: https://core.telegram.org/bots/api#sendwidget and https://core.telegram.org/bots/widgets
 *
 * @param {object} viewData
 * @param {string} subjectName
 * @param {string} blockName
 * @returns {string} Compact UTF-8 JSON <= 1000 bytes
 */
function makeSafeWidgetPublicData(viewData, subjectName, blockName) {
  const safeTitle = decodeHtmlEntities(`${subjectName || ''} • ${blockName || ''}`).slice(0, 80);
  let safeQ = decodeHtmlEntities(viewData.question || '').slice(0, 320);
  let safeA = decodeHtmlEntities(viewData.answer || '').slice(0, 220);

  const state = {
    title: safeTitle,
    q: safeQ,
    a: safeA,
    total: viewData.total || 0,
    learned: viewData.learnedCount || 0,
    cardIdx: viewData.cardIdx || 0,
    isFinished: !!viewData.isFinished,
  };

  let json = JSON.stringify(state);
  while (Buffer.byteLength(json, 'utf8') > 1000 && (safeQ.length > 30 || safeA.length > 30)) {
    if (safeQ.length > 80) safeQ = safeQ.slice(0, safeQ.length - 40);
    else if (safeA.length > 40) safeA = safeA.slice(0, safeA.length - 20);
    state.q = safeQ;
    state.a = safeA;
    json = JSON.stringify(state);
  }
  return json;
}

/**
 * Formats clean message text for Telegram chat fallback.
 * Uses decodeHtmlEntities + escapeTelegramHtml to prevent double-escaping and preserve natural quotes.
 *
 * @param {object} viewData - Data from buildFlashcardViewData
 * @param {boolean} [isRevealed=false] - Whether answer should be visible
 * @returns {string} Formatted HTML text
 */
function formatFlashcardMessage(viewData, isRevealed = false) {
  if (!viewData) return '';

  if (viewData.isFinished) {
    return [
      `🎉 <b>Tabriklaymiz! Barcha kartochkalar o'rganildi!</b>`,
      ``,
      `📚 <b>Fan:</b> ${escapeTelegramHtml(viewData.subjectName)}`,
      `📘 <b>Blok:</b> ${escapeTelegramHtml(viewData.blockName)}`,
      `📊 <b>Natija:</b> ${viewData.total}/${viewData.total} (100% o'zlashtirildi)`,
      ``,
      `<i>Flashcardlarni yana takrorlashingiz yoki yangi blokni tanlashingiz mumkin.</i>`,
    ].join('\n');
  }

  const subj = escapeTelegramHtml(viewData.subjectName || 'Fan');
  const blk = escapeTelegramHtml(viewData.blockName || 'Blok');
  const progressText = makeProgressBar(viewData.percent);

  const lines = [
    `⚡ <b>Blitz-Flashcard</b> • <i>${subj}</i> (${blk})`,
    ``,
    `📊 <b>Jarayon:</b> ${viewData.learnedCount} / ${viewData.total} (${viewData.percent}%)`,
    `${progressText}`,
    ``,
    `❓ <b>Savol:</b>`,
    `${escapeTelegramHtml(viewData.question)}`,
  ];

  if (isRevealed) {
    lines.push(
      ``,
      `✅ <b>To'g'ri javob:</b>`,
      `<b>${escapeTelegramHtml(viewData.answer)}</b>`,
    );
  } else {
    lines.push(
      ``,
      `<i>💡 Javobni ko'rish uchun quyidagi tugmani bosing yoki kartochkani suring.</i>`,
    );
  }

  return lines.join('\n');
}

/**
 * Interactive launcher for Blitz-Flashcards.
 *
 * @param {object} ctx - Telegraf context
 * @param {string} subjectKey
 * @param {string|number} testId
 * @param {Array<object>} [questions=null]
 * @param {object} [options={}]
 */
async function launchFlashcardReview(ctx, subjectKey, testId, questions = null, options = {}) {
  await ctx.answerCbQuery().catch(() => {});
  const userId = ctx.from?.id;

  try {
    const featureFlagService = require('../services/featureFlagService');
    if (!featureFlagService.isFeatureEnabledSync('FEATURE_BLITZ_FLASHCARD', userId)) {
      const returnTarget = subjectKey !== 'ugc' ? `hub_subj_off_${subjectKey}` : `hub_subj_ugc_${testId}`;
      return safeEdit(ctx, "ℹ️ <b>Flashcard funksiyasi hozircha sozlanmoqda.</b>", {
        reply_markup: {
          inline_keyboard: [[Markup.button.callback('🔙 Orqaga', safeCallbackData(returnTarget))]],
        },
      });
    }
  } catch {}

  const userKey = userId ? String(userId) : 'default';

  // 1. Robust question resolution across memDb, Postgres user_tests, and universalTestHub
  let qs = questions;
  let subjectName = options.subjectName || formatSubjectTitle(subjectKey);
  let blockName = options.blockName || `${testId}-Blok`;

  if (!qs || !Array.isArray(qs) || qs.length === 0) {
    const botCore = require('../core/bot');
    const memDb = _customMemoryDb || botCore.memoryDb || {};
    const testData = (memDb[subjectKey] || {})[testId];
    if (testData?.questions?.length) {
      qs = testData.questions;
    } else {
      // 1a. Try resolving from Postgres user_tests
      try {
        const dbService = require('../services/dbService');
        const ugcTest = await dbService.getUserTest(testId);
        if (ugcTest && Array.isArray(ugcTest.questions) && ugcTest.questions.length > 0) {
          qs = ugcTest.questions;
          if (ugcTest.subject) subjectName = ugcTest.subject;
          if (ugcTest.block_name) blockName = ugcTest.block_name;
        }
      } catch (err) {}

      // 1b. Fallback to universalTestHub block resolver
      if (!qs || !qs.length) {
        try {
          const universalTestHub = require('./universalTestHub');
          const resolvedBlock = await universalTestHub.resolveBlockData(testId, subjectKey !== 'ugc');
          if (resolvedBlock && Array.isArray(resolvedBlock.questions) && resolvedBlock.questions.length > 0) {
            qs = resolvedBlock.questions;
            if (resolvedBlock.subjectTitle) subjectName = resolvedBlock.subjectTitle;
            if (resolvedBlock.blockName) blockName = resolvedBlock.blockName;
          }
        } catch {}
      }
    }
  }

  if (!qs || qs.length === 0) {
    const returnTarget = subjectKey !== 'ugc' ? `hub_subj_off_${subjectKey}` : `hub_subj_ugc_${testId}`;
    return safeEdit(ctx,
      `❌ <b>Ushbu blokda test savollari topilmadi.</b>\n\n` +
      `<i>Iltimos, boshqa blokni yoki boshqa fanni tanlab ko'ring.</i>`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🔙 Fan Hubiga qaytish', safeCallbackData(returnTarget))],
      ])
    );
  }

  // 2. Initialize spaced repetition deck
  const deck = initFlashcardDeck(qs);

  // 3. Build view data & widget message
  const viewData = buildFlashcardViewData(deck, subjectName, blockName);
  const fallbackText = formatFlashcardMessage(viewData, false);
  const safeFallbackKeyboard = getFlashcardFallbackKeyboard(viewData.cardIdx, false);

  const chatId = ctx.chat?.id || ctx.from?.id;
  let widgetSent = false;

  // 4. Save session in TTLMap
  const session = {
    userId,
    chatId,
    subjectKey,
    testId,
    subjectName,
    blockName,
    deck,
    isRevealed: false,
    blitzMode: !!options.blitzMode,
    isWidget: false,
    messageId: ctx.callbackQuery?.message?.message_id,
    widgetId: null,
  };
  await saveCramSession(userKey, session);

  const { isWidgetEngineEnabled, isNativeSendWidgetAllowed, markSendWidgetNotAllowed, compressWidgetHtml } = require('../services/widgetService');
  const isSendWidgetAllowed = typeof isNativeSendWidgetAllowed === 'function' ? isNativeSendWidgetAllowed() : true;
  const canUseNativeWidget = (isWidgetEngineEnabled(userId) || isWidgetEngineEnabled(userId, { featureEnabled: true })) && isSendWidgetAllowed;

  // 5. Telegram Bot API 10.4 HTML Widget launcher
  // Spec: https://core.telegram.org/bots/api#sendwidget
  if (canUseNativeWidget && chatId && ctx.chat?.type === 'private' && ctx.telegram && typeof ctx.telegram.callApi === 'function') {
    try {
      const inlineWidgetHtml = buildInlineFlashcardWidgetHtml(viewData);
      const compression = typeof compressWidgetHtml === 'function' ? compressWidgetHtml(inlineWidgetHtml) : { valid: true };

      if (!compression.valid) {
        logger.warn(`[cramReviewHandler] Inline flashcard widget HTML size (${compression.compressedBytes} bytes compressed) exceeds Telegram 4096-byte limit. Falling back to interactive text.`);
      } else {
        const safePublicData = makeSafeWidgetPublicData(viewData, subjectName, blockName);

        // Widget payload: caption is intentionally omitted so the widget appears cleanly
        // without duplicate plain-text question text underneath
        const widgetPayload = {
          chat_id: chatId,
          html: inlineWidgetHtml,
          public_data: safePublicData,
          chat_data: safePublicData,
          is_shared: true,
          allow_queries: true,
        };

        // Native widget action keyboard (underneath the HTML widget bubble)
        // Uses lightweight action buttons strictly <= 256 bytes to prevent 'reply markup is too long'
        const widgetKeyboard = getWidgetInlineKeyboard(viewData.cardIdx);
        if (widgetKeyboard?.reply_markup) {
          widgetPayload.reply_markup = widgetKeyboard.reply_markup;
        }

        const widgetRes = await ctx.telegram.callApi('sendWidget', widgetPayload);

        if (widgetRes && widgetRes.message_id) {
          widgetSent = true;
          session.isWidget = true;
          session.messageId = widgetRes.message_id;
          session.widgetId = widgetRes.widget?.id || null;
          await saveCramSession(userKey, session);

          // Delete previous menu message to keep chat uncluttered
          if (ctx.callbackQuery?.message) {
            await ctx.deleteMessage().catch(() => {});
          }
        }
      }
    } catch (widgetErr) {
      const isNotAllowed = String(widgetErr?.message || '').includes('INPUT_MEDIA_WIDGET_NOT_ALLOWED');
      if (isNotAllowed) {
        if (typeof markSendWidgetNotAllowed === 'function') {
          markSendWidgetNotAllowed(60 * 60 * 1000);
        }
        logger.warn('Telegram Bot API: native sendWidget is not whitelisted for this bot account (INPUT_MEDIA_WIDGET_NOT_ALLOWED). Seamlessly falling back to interactive message text.');
      } else {
        try {
          const featureFlagService = require('../services/featureFlagService');
          featureFlagService.recordFeatureError('FEATURE_WIDGET_ENGINE', widgetErr);
        } catch {}
        logger.warn('sendWidget failed, falling back to message text:', {
          error: widgetErr.message,
          code: widgetErr.code || widgetErr.error_code,
          stack: widgetErr.stack,
        });
      }
    }
  }

  // 6. Dual-mode fallback: attach WebApp 3D Flashcard button + interactive keyboard
  if (!widgetSent) {
    const widgetMsg = buildWidgetMessage(
      'flashcard',
      {
        userId,
        subject: subjectName,
        title: viewData.title,
        deck: viewData.deck,
        question: viewData.question,
        answer: viewData.answer,
      },
      fallbackText,
      safeFallbackKeyboard.reply_markup,
      { userId, featureEnabled: true }
    );
    await safeEdit(ctx, widgetMsg.text || fallbackText, {
      parse_mode: 'HTML',
      reply_markup: widgetMsg.reply_markup || safeFallbackKeyboard.reply_markup,
    });
  }
}

/**
 * Handles callback: cram_start_{subjectKey}_{testId}
 */
async function cbCramStart(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const data = ctx.callbackQuery?.data || '';
  const match = data.match(/^cram_start_(.+)_([^_]+)$/);
  if (!match) {
    return ctx.answerCbQuery('❌ Noto\'g\'ri parametr!', { show_alert: true }).catch(() => {});
  }
  const subjectKey = match[1];
  const testId = match[2];
  await launchFlashcardReview(ctx, subjectKey, testId);
}

/**
 * Handles callback: cram_reveal_{idx}
 */
async function cbCramReveal(ctx) {
  const userId = ctx.from?.id;
  const userKey = userId ? String(userId) : 'default';
  const session = (await getCramSession(userKey)) || cramSessions.get(userKey);
  if (!session) {
    return ctx.answerCbQuery('⚠️ Sessiya muddati tugagan.', { show_alert: true }).catch(() => {});
  }

  session.isRevealed = true;
  await saveCramSession(userKey, session);

  const viewData = buildFlashcardViewData(session.deck, session.subjectName, session.blockName);
  const text = formatFlashcardMessage(viewData, true);
  const keyboard = getFlashcardFallbackKeyboard(viewData.cardIdx, true);
  await safeEdit(ctx, text, { parse_mode: 'HTML', ...keyboard });
  await ctx.answerCbQuery().catch(() => {});
}

/**
 * Handles callback: cram_hide_{idx}
 */
async function cbCramHide(ctx) {
  const userId = ctx.from?.id;
  const userKey = userId ? String(userId) : 'default';
  const session = (await getCramSession(userKey)) || cramSessions.get(userKey);
  if (!session) {
    return ctx.answerCbQuery('⚠️ Sessiya muddati tugagan.', { show_alert: true }).catch(() => {});
  }

  session.isRevealed = false;
  await saveCramSession(userKey, session);

  const viewData = buildFlashcardViewData(session.deck, session.subjectName, session.blockName);
  const text = formatFlashcardMessage(viewData, false);
  const keyboard = getFlashcardFallbackKeyboard(viewData.cardIdx, false);

  await safeEdit(ctx, text, { parse_mode: 'HTML', ...keyboard });
  await ctx.answerCbQuery().catch(() => {});
}

/**
 * Handles callback: cram_known_{idx}
 */
async function cbCramKnown(ctx) {
  const userId = ctx.from?.id;
  const userKey = userId ? String(userId) : 'default';
  const session = (await getCramSession(userKey)) || cramSessions.get(userKey);
  if (!session) {
    return ctx.answerCbQuery('⚠️ Sessiya muddati tugagan.', { show_alert: true }).catch(() => {});
  }

  if (await handleBlitzExpiration(ctx, userKey, session)) {
    return;
  }

  const data = ctx.callbackQuery?.data || '';
  const match = data.match(/^cram_known_(\d+)$/);
  const cardIdx = match ? Number(match[1]) : session.deck.unlearned[0];

  processCardAction(session.deck, 'known', cardIdx);
  session.isRevealed = false;
  await saveCramSession(userKey, session);

  const viewData = buildFlashcardViewData(session.deck, session.subjectName, session.blockName);
  const text = formatFlashcardMessage(viewData, false);

  if (viewData.isFinished) {
    const finishKeyboard = getCramFinishedKeyboard(session.subjectKey, session.testId);
    if (session.isWidget) {
      if (typeof ctx.deleteMessage === 'function') {
        await ctx.deleteMessage().catch(() => {});
      } else if (ctx.chat?.id && session.messageId && typeof ctx.telegram?.deleteMessage === 'function') {
        await ctx.telegram.deleteMessage(ctx.chat.id, session.messageId).catch(() => {});
      }
      if (typeof ctx.reply === 'function') {
        await ctx.reply(text, { parse_mode: 'HTML', ...finishKeyboard }).catch(() => {});
      }
    } else {
      await safeEdit(ctx, text, { parse_mode: 'HTML', ...finishKeyboard });
    }
    return ctx.answerCbQuery('👉 Bilib oldim!').catch(() => {});
  }

  if (session.isWidget && session.messageId) {
    const newPublicData = makeSafeWidgetPublicData(viewData, session.subjectName, session.blockName);
    try {
      await ctx.telegram.callApi('editMessageWidgetData', {
        chat_id: session.chatId || ctx.chat?.id,
        message_id: session.messageId,
        public_data: newPublicData,
        chat_data: newPublicData,
      });
    } catch (err) {
      logger.warn('editMessageWidgetData failed from cbCramKnown:', err.message);
    }
  } else {
    const keyboard = getFlashcardFallbackKeyboard(viewData.cardIdx, false);
    await safeEdit(ctx, text, { parse_mode: 'HTML', ...keyboard });
  }

  await ctx.answerCbQuery('👉 Bilib oldim!').catch(() => {});
}

/**
 * Handles callback: cram_repeat_{idx}
 */
async function cbCramRepeat(ctx) {
  const userId = ctx.from?.id;
  const userKey = userId ? String(userId) : 'default';
  const session = (await getCramSession(userKey)) || cramSessions.get(userKey);
  if (!session) {
    return ctx.answerCbQuery('⚠️ Sessiya muddati tugagan.', { show_alert: true }).catch(() => {});
  }

  if (await handleBlitzExpiration(ctx, userKey, session)) {
    return;
  }

  const data = ctx.callbackQuery?.data || '';
  const match = data.match(/^cram_repeat_(\d+)$/);
  const cardIdx = match ? Number(match[1]) : session.deck.unlearned[0];

  processCardAction(session.deck, 'repeat', cardIdx);
  session.isRevealed = false;
  await saveCramSession(userKey, session);

  const viewData = buildFlashcardViewData(session.deck, session.subjectName, session.blockName);
  const text = formatFlashcardMessage(viewData, false);

  if (viewData.isFinished) {
    const finishKeyboard = getCramFinishedKeyboard(session.subjectKey, session.testId);
    if (session.isWidget) {
      if (typeof ctx.deleteMessage === 'function') {
        await ctx.deleteMessage().catch(() => {});
      } else if (ctx.chat?.id && session.messageId && typeof ctx.telegram?.deleteMessage === 'function') {
        await ctx.telegram.deleteMessage(ctx.chat.id, session.messageId).catch(() => {});
      }
      if (typeof ctx.reply === 'function') {
        await ctx.reply(text, { parse_mode: 'HTML', ...finishKeyboard });
      }
    } else {
      await safeEdit(ctx, text, { parse_mode: 'HTML', ...finishKeyboard });
    }
    return ctx.answerCbQuery('👈 Kartochka oxiriga qaytarildi').catch(() => {});
  }

  if (session.isWidget && session.messageId) {
    const newPublicData = makeSafeWidgetPublicData(viewData, session.subjectName, session.blockName);
    try {
      await ctx.telegram.callApi('editMessageWidgetData', {
        chat_id: session.chatId || ctx.chat?.id,
        message_id: session.messageId,
        public_data: newPublicData,
        chat_data: newPublicData,
      });
    } catch (err) {
      logger.warn('editMessageWidgetData failed from cbCramRepeat:', err.message);
    }
  } else {
    const keyboard = getFlashcardFallbackKeyboard(viewData.cardIdx, false);
    await safeEdit(ctx, text, { parse_mode: 'HTML', ...keyboard });
  }

  await ctx.answerCbQuery('👈 Kartochka oxiriga qaytarildi').catch(() => {});
}

/**
 * Handles callback: cram_blitz
 */
async function cbCramBlitz(ctx) {
  const userId = ctx.from?.id;
  const userKey = userId ? String(userId) : 'default';
  const session = (await getCramSession(userKey)) || cramSessions.get(userKey);
  if (session) {
    session.blitzMode = true;
    session.blitzExpiresAt = Date.now() + 5 * 60 * 1000;
    await saveCramSession(userKey, session);
  }
  await ctx.answerCbQuery('⚡ 5-daqiqalik Blitz rejimi faollashtirildi!', { show_alert: true }).catch(() => {});
}

/**
 * Handles callback: cram_exit
 */
async function cbCramExit(ctx) {
  const userId = ctx.from?.id;
  const userKey = userId ? String(userId) : 'default';
  const session = (await getCramSession(userKey)) || cramSessions.get(userKey);
  const subjectKey = session?.subjectKey;
  const testId = session?.testId;

  cramSessions.delete(userKey);
  try {
    const redis = require('../services/redisService');
    if (redis && typeof redis.del === 'function') {
      await redis.del(`cram_session:${userKey}`).catch(() => {});
    }
  } catch {}

  let returnButton;
  if (subjectKey === 'ugc' && testId) {
    const rawId = String(testId).replace('blitz_', '');
    returnButton = Markup.button.callback('🔙 Fan Hubiga qaytish', safeCallbackData(`hub_subj_ugc_${rawId}`));
  } else if (subjectKey && subjectKey !== 'ugc') {
    returnButton = Markup.button.callback('🔙 Fan Hubiga qaytish', safeCallbackData(`hub_subj_off_${subjectKey}`));
  } else {
    returnButton = Markup.button.callback('🏠 Asosiy Menyu', 'back_to_main');
  }

  const exitText = "🏁 <b>Flashcard mashg'uloti yakunlandi.</b>\n\nQuyidagi tugma orqali qaytishingiz mumkin:";
  const exitKeyboard = Markup.inlineKeyboard([
    [
      returnButton,
      Markup.button.callback('🏠 Asosiy Menyu', 'back_to_main'),
    ],
  ]);

  if (session?.isWidget) {
    if (typeof ctx.deleteMessage === 'function') {
      await ctx.deleteMessage().catch(() => {});
    }
    if (typeof ctx.reply === 'function') {
      await ctx.reply(exitText, { parse_mode: 'HTML', ...exitKeyboard });
    }
  } else {
    await safeEdit(ctx, exitText, { parse_mode: 'HTML', ...exitKeyboard });
  }
  await ctx.answerCbQuery().catch(() => {});
}

/**
 * Handles incoming `widget_query` update from Telegram Bot API 10.4.
 *
 * @param {object} ctx - Telegraf context
 * @param {object} query - widget_query object
 */
async function handleWidgetQuery(ctx, query) {
  if (!query) return;

  const userId = query.from?.id;
  const userKey = userId ? String(userId) : 'default';
  const session = (await getCramSession(userKey)) || cramSessions.get(userKey);

  if (!session) {
    const rawData = String(query.data || '');
    if (rawData.includes('docx')) {
      const testCreation = require('./testCreation');
      if (typeof testCreation.handleDocxSharedWidgetQuery === 'function') {
        return testCreation.handleDocxSharedWidgetQuery(ctx, query);
      }
    }
  }

  let answerData = 'OK';

  if (session) {
    if (session.blitzMode && session.blitzExpiresAt && Date.now() > session.blitzExpiresAt) {
      session.blitzMode = false;
    }

    const rawAction = String(query.data || '').trim();
    let action = 'known';
    let targetIdx = null;

    try {
      if (rawAction.startsWith('{')) {
        const parsed = JSON.parse(rawAction);
        action = parsed.a || parsed.action || 'known';
        targetIdx = parsed.i !== undefined ? parsed.i : null;
      } else {
        action = rawAction === 'repeat' ? 'repeat' : 'known';
      }
    } catch {}

    processCardAction(session.deck, action, targetIdx);
    session.isRevealed = false;
    await saveCramSession(userKey, session);

    const viewData = buildFlashcardViewData(session.deck, session.subjectName, session.blockName);
    const newPublicDataStr = makeSafeWidgetPublicData(viewData, session.subjectName, session.blockName);
    answerData = newPublicDataStr;

    const chatId = query.message?.chat?.id || query.chat?.id || session.chatId || ctx.chat?.id;
    const messageId = query.message?.message_id || query.message_id || session.messageId;

    if (chatId && messageId) {
      await ctx.telegram.callApi('editMessageWidgetData', {
        chat_id: chatId,
        message_id: messageId,
        public_data: newPublicDataStr,
        chat_data: newPublicDataStr,
      }).catch(err => logger.debug('editMessageWidgetData error:', err.message));
    }
  }

  await ctx.telegram.callApi('answerWidgetQuery', {
    widget_query_id: query.id,
    data: answerData,
  }).catch(() => {});
}

/**
 * Handles incoming `shared_widget_query` update from Telegram Bot API 10.4.
 * Uses `editSharedWidgetData` per https://core.telegram.org/bots/api#editsharedwidgetdata.
 *
 * @param {object} ctx - Telegraf context
 * @param {object} query - shared_widget_query object
 */
async function handleSharedWidgetQuery(ctx, query) {
  if (!query) return;

  const userId = query.from?.id;
  const userKey = userId ? String(userId) : 'default';
  const session = (await getCramSession(userKey)) || cramSessions.get(userKey);

  if (!session) {
    const rawData = String(query.data || '');
    if (rawData.includes('docx')) {
      const testCreation = require('./testCreation');
      if (typeof testCreation.handleDocxSharedWidgetQuery === 'function') {
        return testCreation.handleDocxSharedWidgetQuery(ctx, query);
      }
    }
  }

  let answerData = 'OK';

  if (session) {
    if (session.blitzMode && session.blitzExpiresAt && Date.now() > session.blitzExpiresAt) {
      session.blitzMode = false;
    }

    const rawAction = String(query.data || '').trim();
    let action = 'known';
    let targetIdx = null;

    try {
      if (rawAction.startsWith('{')) {
        const parsed = JSON.parse(rawAction);
        action = parsed.a || parsed.action || 'known';
        targetIdx = parsed.i !== undefined ? parsed.i : null;
      } else {
        action = rawAction === 'repeat' ? 'repeat' : 'known';
      }
    } catch {}

    processCardAction(session.deck, action, targetIdx);
    session.isRevealed = false;
    await saveCramSession(userKey, session);

    const viewData = buildFlashcardViewData(session.deck, session.subjectName, session.blockName);
    const newPublicDataStr = makeSafeWidgetPublicData(viewData, session.subjectName, session.blockName);
    answerData = newPublicDataStr;

    if (query.widget_id) {
      await ctx.telegram.callApi('editSharedWidgetData', {
        widget_id: query.widget_id,
        public_data: newPublicDataStr,
        cache_time: 5,
      }).catch(err => logger.debug('editSharedWidgetData error:', err.message));
    }
  }

  await ctx.telegram.callApi('answerWidgetQuery', {
    widget_query_id: query.id,
    data: answerData,
  }).catch(() => {});
}

/**
 * Registers cram review actions into Telegraf bot instance.
 *
 * @param {object} bot - Telegraf bot instance
 */
function register(bot) {
  if (!bot || typeof bot.action !== 'function') return;

  bot.action(/^cram_start_(.+)_(.+)$/, cbCramStart);
  bot.action(/^cram_reveal_(\d+)$/, cbCramReveal);
  bot.action(/^cram_hide_(\d+)$/, cbCramHide);
  bot.action(/^cram_known_(\d+)$/, cbCramKnown);
  bot.action(/^cram_repeat_(\d+)$/, cbCramRepeat);
  bot.action(/^cram_blitz(?:_(\d+))?$/, cbCramBlitz);
  bot.action(/^cram_exit$/, cbCramExit);
}

module.exports = {
  cramSessions,
  getCramSession,
  extractCorrectAnswerText,
  initFlashcardDeck,
  processCardAction,
  handleBlitzExpiration,
  buildFlashcardViewData,
  getFlashcardFallbackKeyboard,
  getWidgetInlineKeyboard,
  makeSafeWidgetPublicData,
  getCramFinishedKeyboard,
  formatFlashcardMessage,
  launchFlashcardReview,
  handleWidgetQuery,
  handleSharedWidgetQuery,
  cbCramStart,
  cbCramReveal,
  cbCramHide,
  cbCramKnown,
  cbCramRepeat,
  cbCramBlitz,
  cbCramExit,
  register,
  setMemoryDb,
};
