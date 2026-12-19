'use strict';

const { Markup }        = require('telegraf');
const mutex             = require('../core/mutex');
const { SUBJECTS }      = require('../config/config');
const dbService         = require('../services/dbService');
const aiService         = require('../services/aiService');
const sessionService    = require('../services/sessionService');
const { safeEdit, parseSuffix } = require('../core/utils');
const { shuffleArray, sampleQuestions } = require('../core/questionUtils');
const { matchesSubjectRecord, quizOpTracker } = require('../domain/quiz/QuizStateMachine');

async function cbAdaptiveTest(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const rawKey     = parseSuffix(ctx.callbackQuery.data, 'adaptive_');
  let subjectKey   = rawKey;
  let subjName     = SUBJECTS[subjectKey] || subjectKey;
  let backTarget   = `subj_${subjectKey}`;

  const numericId = parseInt(String(subjectKey).replace(/^ugc_/, ''), 10);
  if (!SUBJECTS[subjectKey] && !isNaN(numericId) && numericId > 0) {
    backTarget = `hub_subj_ugc_${numericId}`;
    try {
      const subj = await dbService.getSubjectById(numericId);
      if (subj?.name) subjName = subj.name;
    } catch {}
  }

  try {
    const stats    = await dbService.getUserStats(ctx.from.id);
    const isUgc = !SUBJECTS[subjectKey] && !isNaN(numericId) && numericId > 0;
    const targetSubject = {
      subjectId: isUgc ? numericId : null,
      subjectKey: isUgc ? null : subjectKey,
      title: subjName,
      sourceType: isUgc ? 'ugc' : 'official',
    };
    const mistakes = (stats.history || [])
      .filter(r => matchesSubjectRecord(r, targetSubject) && r.mistakes?.length)
      .flatMap(r => r.mistakes);

    if (!mistakes.length) {
      return safeEdit(ctx,
        `🎯 <b>AI Adaptiv Diagnostika — ${subjName}</b>\n\n` +
        `Ushbu fandan hali xatolaringiz qayd etilmagan.\n` +
        `AI siz uchun fanning barcha bloklaridan bilim darajangizni aniqlovchi <b>Diagnostik Adaptiv Test</b> tuzib beradi!\n\n` +
        `<b>Nechta savol ishlashni tanlang:</b>`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('10 ta', `adp_run_${subjectKey}_10`), Markup.button.callback('15 ta', `adp_run_${subjectKey}_15`)],
            [Markup.button.callback('🔙 Fanga qaytish', backTarget)],
          ]),
        },
      );
    }

    const topicCount = Math.max(1, Math.floor(mistakes.length / 2));
    await safeEdit(ctx,
      `🎯 <b>AI Adaptiv Test</b>\n\n` +
      `AI sizning <b>avvalgi xatolaringiz</b> asosida maxsus test yaratadi — zaif joylaringizni mustahkamlash uchun eng samarali usul!\n\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `📊 <b>${subjName} bo'yicha tahlil:</b>\n` +
      `❌ Jamg'arilgan xatolar: <b>${mistakes.length} ta</b>\n` +
      `📌 Taxminiy zaif mavzular: <b>${topicCount} ta</b>\n` +
      `━━━━━━━━━━━━━━━━\n\n` +
      `<b>Nechta savol ishlashni tanlang:</b>\n` +
      `<i>💡 10–15 ta — diqqat va samaradorlik uchun eng maqbul.</i>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('5 ta',  `adp_run_${subjectKey}_5`),  Markup.button.callback('10 ta', `adp_run_${subjectKey}_10`)],
          [Markup.button.callback('15 ta', `adp_run_${subjectKey}_15`), Markup.button.callback('20 ta', `adp_run_${subjectKey}_20`)],
          [Markup.button.callback('🔙 Fanga qaytish', backTarget)],
        ]),
      },
    );
  } catch (e) {
    console.error('cbAdaptiveTest error:', e.message);
  }
}

async function cbAdaptiveRun(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const suffix     = parseSuffix(ctx.callbackQuery.data, 'adp_run_');
  const parts      = suffix.split('_');
  const count      = parts.pop();
  const rawSubject = parts.join('_');
  let subjectKey   = rawSubject;
  let subjName     = SUBJECTS[subjectKey] || subjectKey;
  let backTarget   = `subj_${subjectKey}`;
  const numericId  = parseInt(String(subjectKey).replace(/^ugc_/, ''), 10);
  if (!SUBJECTS[subjectKey] && !isNaN(numericId) && numericId > 0) {
    backTarget = `hub_subj_ugc_${numericId}`;
    try {
      const subj = await dbService.getSubjectById(numericId);
      if (subj?.name) subjName = subj.name;
    } catch {}
  }
  const chatId     = ctx.chat.id;

  const { checkActiveTestConflict } = require('./quizGame');
  const isUgc = !SUBJECTS[subjectKey] && !isNaN(numericId) && numericId > 0;
  const targetSubject = {
    subjectId: isUgc ? numericId : null,
    subjectKey: isUgc ? null : subjectKey,
    title: subjName,
    sourceType: isUgc ? 'ugc' : 'official',
  };
  const requestedCount = Number(count) || 10;
  const opId = quizOpTracker.startOperation(chatId);

  try {
    // Check conflict before slow AI call (lock is NOT held during AI network request)
    const lockCheck = await mutex.lock(`poll:${chatId}`);
    let hasConflict = false;
    try {
      hasConflict = await checkActiveTestConflict(ctx, chatId);
    } finally {
      lockCheck();
    }
    if (hasConflict) return;

    const stats    = await dbService.getUserStats(ctx.from.id);
    const mistakes = (stats.history || [])
      .filter(r => matchesSubjectRecord(r, targetSubject) && r.mistakes?.length)
      .flatMap(r => r.mistakes);

    let validQuestions = [];
    let generationSource = 'diagnostic_pool';

    if (mistakes.length > 0) {
      const shuffled  = shuffleArray(mistakes);
      const { isAdmin } = require('../core/utils');
      const aiRateLimiter = require('../services/aiRateLimiter');
      const limitCheck = await aiRateLimiter.checkUserLimit(ctx.from.id, false, isAdmin(ctx.from.id));

      if (limitCheck.allowed) {
        const msg = await ctx.reply(
          `⏳ <i>AI "${subjName}" fanidan sizning zaif joylaringiz asosida ${requestedCount} ta maxsus savol tuzmoqda...</i> 🧠`,
          { parse_mode: 'HTML' },
        );

        try {
          const questions = await aiService.generateAdaptiveQuiz(subjName, shuffled, requestedCount);
          validQuestions = (questions || []).filter(q =>
            q && q.question && Array.isArray(q.options) && q.options.length >= 2
          );
          if (validQuestions.length > 0) {
            generationSource = 'ai';
            await aiRateLimiter.recordUserUsage(ctx.from.id).catch(() => {});
          }
        } catch (aiErr) {
          console.warn('AI generation error, using raw mistakes:', aiErr.message);
        }

        await ctx.telegram.deleteMessage(chatId, msg.message_id).catch(() => {});
      }

      if (!validQuestions.length) {
        validQuestions = shuffled.slice(0, requestedCount);
        generationSource = 'mistakes_fallback';
      }
    } else {
      // Diagnostic test from available subject questions
      let subjectPool = [];
      const memDb = require('../core/bot').memoryDb || {};
      if (memDb[subjectKey]) {
        subjectPool = Object.values(memDb[subjectKey] || {}).flatMap(t => t.questions || []);
      } else if (!isNaN(numericId) && numericId > 0) {
        const blocks = await dbService.getSubjectBlocks(numericId);
        subjectPool = (blocks || []).flatMap(b => b.questions || []);
      }

      if (subjectPool.length > 0) {
        validQuestions = sampleQuestions(subjectPool, requestedCount);
      }
    }

    // Q-20: Discard if user navigated away while AI was generating
    if (!quizOpTracker.isOperationCurrent(chatId, opId)) {
      return;
    }
    quizOpTracker.clearOperation(chatId, opId);

    if (!validQuestions.length) {
      return ctx.reply("❌ Ushbu fandan test savollari topilmadi!", {
        ...Markup.inlineKeyboard([
          [Markup.button.callback("🔙 Fanga qaytish", backTarget)],
        ]),
      });
    }

    const { initAndStartTest } = require('./quizGame');
    const unlock = await mutex.lock(`poll:${chatId}`);
    try {
      if (await checkActiveTestConflict(ctx, chatId)) return;
      const quizLabel = generationSource === 'ai'
        ? `🤖 AI Adaptiv Test (${validQuestions.length} ta)`
        : (generationSource === 'mistakes_fallback'
          ? `🎯 Xatolar ustida ishlash (Klassik, ${validQuestions.length} ta)`
          : `📊 Diagnostik Test (${validQuestions.length} ta)`);
      await initAndStartTest(chatId, ctx.telegram, subjName, 'adaptive', { questions: validQuestions, block_name: quizLabel, generationSource }, ctx.from.id, 'private');
    } finally {
      unlock();
    }
  } catch (e) {
    console.error('cbAdaptiveRun error:', e.message);
  }
}

module.exports = { cbAdaptiveTest, cbAdaptiveRun };