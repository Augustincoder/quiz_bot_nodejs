'use strict';

const { Markup } = require('telegraf');
const aiService = require('../services/aiService');
const dbService = require('../services/dbService');
const { SUBJECTS } = require('../config/config');
const { States, setState, clearState, updateData, getData, safeEdit, escapeHtml, adminGuard, parseSuffix, safeAnswerCb, downloadFile, TTLMap } = require('../core/utils');
const logger = require('../core/logger');

// ============================================
// 📊 AI ADMIN RATE LIMITING
// ============================================

// Admin-specific rate limiting (avtomatik tozalanuvchi TTLMap)
const adminAIUsage = new TTLMap(24 * 60 * 60 * 1000, 200); // 24 soatlik TTL, max 200 slots
// In-flight active request lock to prevent duplicate concurrent AI test generations (Bug 45)
const activeAdminAiUsers = new Set();

const ADMIN_AI_LIMITS = {
  HOURLY_LIMIT: 250,        // Admin soatiga 20 ta AI test yarata oladi
  DAILY_LIMIT: 1000,        // Kuniga 100 ta
  COOLDOWN_SECONDS: 5     // Har bir so'rov orasida 10 soniya
};

/**
 * Admin uchun AI rate limit tekshiruvi
 */
function checkAdminAILimit(adminId) {
  const now = Date.now();
  const userLimit = adminAIUsage.get(adminId);

  if (!userLimit) {
    adminAIUsage.set(adminId, {
      hourlyCount: 1,
      dailyCount: 1,
      hourlyResetTime: now + 60 * 60 * 1000,
      dailyResetTime: now + 24 * 60 * 60 * 1000,
      lastRequestTime: now
    });
    return { allowed: true, remaining: ADMIN_AI_LIMITS.DAILY_LIMIT - 1 };
  }

  // Hourly reset
  if (now > userLimit.hourlyResetTime) {
    userLimit.hourlyCount = 0;
    userLimit.hourlyResetTime = now + 60 * 60 * 1000;
  }

  // Daily reset
  if (now > userLimit.dailyResetTime) {
    userLimit.dailyCount = 0;
    userLimit.dailyResetTime = now + 24 * 60 * 60 * 1000;
  }

  // Cooldown check (har bir so'rov orasida)
  const timeSinceLastRequest = (now - userLimit.lastRequestTime) / 1000;
  if (timeSinceLastRequest < ADMIN_AI_LIMITS.COOLDOWN_SECONDS) {
    const waitTime = Math.ceil(ADMIN_AI_LIMITS.COOLDOWN_SECONDS - timeSinceLastRequest);
    return {
      allowed: false,
      reason: 'cooldown',
      waitTime,
      message: `⏳ Iltimos, ${waitTime} soniya kuting.`
    };
  }

  // Hourly limit check
  if (userLimit.hourlyCount >= ADMIN_AI_LIMITS.HOURLY_LIMIT) {
    const minutesLeft = Math.ceil((userLimit.hourlyResetTime - now) / 60000);
    return {
      allowed: false,
      reason: 'hourly_limit',
      minutesLeft,
      message: `⚠️ Soatlik limit tugadi (${ADMIN_AI_LIMITS.HOURLY_LIMIT} ta). ${minutesLeft} daqiqadan keyin qayta urinib ko'ring.`
    };
  }

  // Daily limit check
  if (userLimit.dailyCount >= ADMIN_AI_LIMITS.DAILY_LIMIT) {
    const hoursLeft = Math.ceil((userLimit.dailyResetTime - now) / 3600000);
    return {
      allowed: false,
      reason: 'daily_limit',
      hoursLeft,
      message: `⚠️ Kunlik limit tugadi (${ADMIN_AI_LIMITS.DAILY_LIMIT} ta). ${hoursLeft} soatdan keyin qayta urinib ko'ring.`
    };
  }

  // Increment counters
  userLimit.hourlyCount++;
  userLimit.dailyCount++;
  userLimit.lastRequestTime = now;

  return {
    allowed: true,
    remaining: ADMIN_AI_LIMITS.DAILY_LIMIT - userLimit.dailyCount
  };
}

/**
 * Admin AI usage statistikasini olish
 */
function getAdminAIStats(adminId) {
  const usage = adminAIUsage.get(adminId);
  if (!usage) {
    return {
      hourly: { used: 0, limit: ADMIN_AI_LIMITS.HOURLY_LIMIT },
      daily: { used: 0, limit: ADMIN_AI_LIMITS.DAILY_LIMIT }
    };
  }

  return {
    hourly: {
      used: usage.hourlyCount,
      limit: ADMIN_AI_LIMITS.HOURLY_LIMIT,
      remaining: ADMIN_AI_LIMITS.HOURLY_LIMIT - usage.hourlyCount
    },
    daily: {
      used: usage.dailyCount,
      limit: ADMIN_AI_LIMITS.DAILY_LIMIT,
      remaining: ADMIN_AI_LIMITS.DAILY_LIMIT - usage.dailyCount
    }
  };
}

// ============================================
// 🤖 AI TESTS MENU
// ============================================

async function cbAdminAiTests(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  
  // Admin statistikasini ko'rsatish
  const stats = getAdminAIStats(ctx.from.id);
  const statsText = `\n\n📊 <b>Sizning limitingiz:</b>\n` +
    `├ Soatlik: ${stats.hourly.used}/${stats.hourly.limit}\n` +
    `└ Kunlik: ${stats.daily.used}/${stats.daily.limit}`;
  
  const buttons = Object.entries(SUBJECTS).map(([k, v]) => [Markup.button.callback(v, `ai_tests_subj_${k}`)]);
  buttons.push([Markup.button.callback('📊 Limitlar', 'admin_ai_stats')]);
  buttons.push([Markup.button.callback('❌ Bekor qilish', 'admin_cancel')]);
  
  await safeEdit(ctx, 
    `🤖 <b>AI Testlar</b>\n\nQaysi fanga AI test yaratmoqchisiz?${statsText}`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) }
  );
  setState(ctx, States.ADMIN_AI_TESTS_SUBJECT);
}

async function cbAiTestsSubj(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const subj = parseSuffix(ctx.callbackQuery.data, 'ai_tests_subj_');
  await updateData(ctx, { subject: subj });
  setState(ctx, States.ADMIN_AI_TESTS_TYPE);
  await safeEdit(ctx,
    `✅ Fan: <b>${escapeHtml(SUBJECTS[subj] || subj)}</b>\n\nAI test turini tanlang:`,
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('📝 Matn asosida', 'ai_tests_type_text')],
        [Markup.button.callback('🖼 Rasmdan', 'ai_tests_type_image')],
        [Markup.button.callback('🔄 Adaptiv (xatolardan)', 'ai_tests_type_adaptive')],
        [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
      ]),
    },
  );
}

async function cbAiTestsType(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const type = parseSuffix(ctx.callbackQuery.data, 'ai_tests_type_');
  await updateData(ctx, { ai_test_type: type });
  
  if (type === 'text') {
    setState(ctx, States.ADMIN_AI_TESTS_TEXT);
    await safeEdit(ctx,
      `📝 <b>Matn asosida AI test</b>\n\nTest yaratish uchun o'quv matnini yuboring.\n\n💡 <i>Ixtiyoriy: Birinchi qatorga savollar sonini yozishingiz mumkin (masalan, <code>10</code>). Standart holatda miqdor avtomatik (auto) belgilanadi.</i>`,
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'admin_cancel')]]) },
    );
  } else if (type === 'image') {
    setState(ctx, States.ADMIN_AI_TESTS_IMAGE);
    await safeEdit(ctx,
      `🖼 <b>Rasmdan AI test</b>\n\nTest yaratish uchun rasm yuboring:\n\n<i>Yoki "auto" deb yozing, AI o'zi miqdorni belgilasin</i>`,
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'admin_cancel')]]) },
    );
  } else if (type === 'adaptive') {
    setState(ctx, States.ADMIN_AI_TESTS_ADAPTIVE_USER);
    await safeEdit(ctx,
      `🔄 <b>Adaptiv AI test</b>\n\nFoydalanuvchi Telegram ID sini kiriting (xatolar asosida test yaratiladi):`,
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'admin_cancel')]]) },
    );
  }
}

// ============================================
// 📝 TEXT BASED AI TEST (with rate limiting)
// ============================================

async function onAiTestsText(ctx) {
  const rawInput = ctx.message.text ? ctx.message.text.trim() : '';
  if (!rawInput) return;
  const adminId = ctx.from?.id;
  
  // Matn va sonni ajratib olish:
  let count = 'auto';
  let studyText = rawInput;

  // Agar 1-qator faqat raqam bo'lsa (masalan: "10\nMatn...")
  const lines = rawInput.split('\n');
  if (lines.length > 1 && /^\d+$/.test(lines[0].trim())) {
    const parsedCount = parseInt(lines[0].trim(), 10);
    if (parsedCount >= 1 && parsedCount <= 50) {
      count = parsedCount;
      studyText = lines.slice(1).join('\n').trim();
    }
  }

  if (studyText.length < 10 || studyText.toLowerCase() === 'auto') {
    return ctx.reply("⚠️ Matn juda qisqa. Iltimos, test tuzish uchun yetarli o'quv matnini (kamida 10 ta belgi) yuboring.");
  }

  // 🔒 Rate limit tekshiruvi (faqat matn to'g'ri bo'lgandagina hisoblanadi)
  const limitCheck = checkAdminAILimit(adminId);
  if (!limitCheck.allowed) {
    return ctx.reply(limitCheck.message, { parse_mode: 'HTML' });
  }
  
  if (activeAdminAiUsers.has(adminId)) {
    return ctx.reply("⏳ Sizning AI test generatsiyangiz allaqachon bajarilmoqda, iltimos biroz kuting...");
  }
  activeAdminAiUsers.add(adminId);
  
  await updateData(ctx, { ai_test_text: studyText, ai_test_count: count });
  setState(ctx, States.ADMIN_AI_TESTS_GENERATE);
  
  const status = await ctx.reply(
    `⏳ <b>AI test yaratilmoqda...</b>\n\n📊 Qolgan limit: ${limitCheck.remaining}/${ADMIN_AI_LIMITS.DAILY_LIMIT}`,
    { parse_mode: 'HTML' }
  );
  
  try {
    const questions = await aiService.generateQuizFromText(studyText, count);
    if (!questions || !questions.length) {
      await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, "❌ AI test yaratishda xatolik yuz berdi.").catch(() => {});
      clearState(ctx);
      return;
    }
    
    await updateData(ctx, { ai_generated_questions: questions });
    await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined,
      `✅ <b>AI test yaratildi!</b>\n\n📊 Savollar soni: <b>${questions.length} ta</b>\n\nNima qilamiz?`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('👁 Ko\'rib chiqish', 'ai_tests_preview')],
          [Markup.button.callback('💾 Saqlash', 'ai_tests_save')],
          [Markup.button.callback('🔄 Qayta yaratish', 'ai_tests_regenerate')],
          [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
        ]),
      },
    ).catch(() => {});
  } catch (e) {
    logger.error('onAiTestsText error:', { error: e.message });
    await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, "❌ Xatolik yuz berdi.").catch(() => {});
    clearState(ctx);
  } finally {
    activeAdminAiUsers.delete(adminId);
  }
}

// ============================================
// 🖼 IMAGE BASED AI TEST (with rate limiting)
// ============================================

async function onAiTestsImage(ctx) {
  const adminId = ctx.from.id;
  const photo = ctx.message.photo;
  if (!photo) {
    // Agar "auto" deb yozgan bo'lsa
    const text = ctx.message.text;
    if (text && text.toLowerCase() === 'auto') {
      await updateData(ctx, { ai_test_count: 'auto' });
      setState(ctx, States.ADMIN_AI_TESTS_IMAGE_WAIT);
      await ctx.reply(
        "🖼 <b>Rasmdan AI test</b>\n\nEndi test yaratish uchun rasm yuboring:",
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'admin_cancel')]]) },
      );
      return;
    }
    return ctx.reply("⚠️ Iltimos, rasm yuboring yoki 'auto' deb yozing.");
  }
  
  if (activeAdminAiUsers.has(adminId)) {
    return ctx.reply("⏳ <b>Generatsiya davom etmoqda...</b>\n\nOldingi so'rov yakunlanishini kuting.", { parse_mode: 'HTML' });
  }

  // 🔒 Rate limit tekshiruvi
  const limitCheck = checkAdminAILimit(adminId);
  if (!limitCheck.allowed) {
    return ctx.reply(limitCheck.message, { parse_mode: 'HTML' });
  }
  
  const data = await getData(ctx);
  let count = data.ai_test_count || 'auto';
  
  // Agar avval "auto" deb yozgan bo'lsa, endi rasmni qabul qilamiz
  if (!data.ai_test_count) {
    count = 'auto';
  }
  
  await updateData(ctx, { ai_test_count: count });
  setState(ctx, States.ADMIN_AI_TESTS_GENERATE);
  
  const status = await ctx.reply(
    `⏳ <b>AI test yaratilmoqda...</b>\n\n📊 Qolgan limit: ${limitCheck.remaining}/${ADMIN_AI_LIMITS.DAILY_LIMIT}`,
    { parse_mode: 'HTML' }
  );
  
  activeAdminAiUsers.add(adminId);
  try {
    // Rasmni temporary faylga yuklab olish
    const fileLink = await ctx.telegram.getFileLink(photo[photo.length - 1].file_id);
    const filePath = require('path').join(require('os').tmpdir(), `ai_test_${ctx.from.id}_${Date.now()}.jpg`);
    const fs = require('fs');

    try {
      await downloadFile(fileLink.href, filePath);
      const questions = await aiService.generateQuizFromImage(filePath, 'image/jpeg', count);
      
      if (!questions || !questions.length) {
        await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, "❌ AI test yaratishda xatolik yuz berdi.").catch(() => {});
        clearState(ctx);
        return;
      }
      
      await updateData(ctx, { ai_generated_questions: questions });
      await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined,
        `✅ <b>AI test yaratildi!</b>\n\n📊 Savollar soni: <b>${questions.length} ta</b>\n\nNima qilamiz?`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('👁 Ko\'rib chiqish', 'ai_tests_preview')],
            [Markup.button.callback('💾 Saqlash', 'ai_tests_save')],
            [Markup.button.callback('🔄 Qayta yaratish', 'ai_tests_regenerate')],
            [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
          ]),
        },
      ).catch(() => {});
    } finally {
      if (filePath) {
        await fs.promises.unlink(filePath).catch(() => {});
      }
    }
  } catch (e) {
    logger.error('onAiTestsImage error:', { error: e.message });
    await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, "❌ Xatolik yuz berdi.").catch(() => {});
    clearState(ctx);
  } finally {
    activeAdminAiUsers.delete(adminId);
  }
}

// ============================================
// 🔄 ADAPTIVE AI TEST (with rate limiting)
// ============================================

async function onAiTestsAdaptiveUser(ctx) {
  const text = ctx.message.text;
  if (!text || !/^\d+$/.test(text)) {
    return ctx.reply("⚠️ Iltimos, foydalanuvchi Telegram ID sini kiriting (faqat raqam).");
  }
  
  const userId = parseInt(text, 10);
  await updateData(ctx, { adaptive_user_id: userId });
  setState(ctx, States.ADMIN_AI_TESTS_ADAPTIVE_COUNT);
  
  await ctx.reply(
    `🔄 <b>Adaptiv AI test</b>\n\nFoydalanuvchi ID: <b>${userId}</b>\n\nTestdagi savollar sonini kiriting yoki "auto" deb yozing:`,
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'admin_cancel')]]) },
  );
}

async function onAiTestsAdaptiveCount(ctx) {
  const adminId = ctx.from.id;
  const text = ctx.message.text;

  if (activeAdminAiUsers.has(adminId)) {
    return ctx.reply("⏳ <b>Generatsiya davom etmoqda...</b>\n\nOldingi so'rov yakunlanishini kuting.", { parse_mode: 'HTML' });
  }
  
  let count = 'auto';
  if (text && text.toLowerCase() !== 'auto') {
    if (!/^\d+$/.test(text.trim())) {
      return ctx.reply("⚠️ Iltimos, 1 dan 50 gacha son kiriting yoki \"auto\" deb yozing.");
    }
    const parsedCount = parseInt(text.trim(), 10);
    if (parsedCount < 1 || parsedCount > 50) {
      return ctx.reply("⚠️ Savollar soni 1 dan 50 gacha bo'lishi kerak.");
    }
    count = parsedCount;
  }

  // 🔒 Rate limit tekshiruvi
  const limitCheck = checkAdminAILimit(adminId);
  if (!limitCheck.allowed) {
    return ctx.reply(limitCheck.message, { parse_mode: 'HTML' });
  }
  
  await updateData(ctx, { ai_test_count: count });
  setState(ctx, States.ADMIN_AI_TESTS_GENERATE);
  
  const data = await getData(ctx);
  const userId = data.adaptive_user_id;
  
  const status = await ctx.reply(
    `⏳ <b>AI test yaratilmoqda...</b>\n\n📊 Qolgan limit: ${limitCheck.remaining}/${ADMIN_AI_LIMITS.DAILY_LIMIT}`,
    { parse_mode: 'HTML' }
  );
  
  activeAdminAiUsers.add(adminId);
  try {
    // Foydalanuvchi statistikasidan xatolarni olish
    const userStats = await dbService.getUserStats(userId);
    const mistakes = (userStats?.history || []).flatMap(h => h.mistakes || []);
    
    if (!mistakes.length) {
      await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined,
        `⚠️ <b>Foydalanuvchida hali xatolar yo'q</b>\n\nID: ${userId}\n\nAdaptiv test yaratish uchun avval foydalanuvchi test yechishi kerak.`,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'admin_cancel')]]) },
      ).catch(() => {});
      clearState(ctx);
      return;
    }
    
    const questions = await aiService.generateAdaptiveQuiz(data.subject, mistakes, count);
    if (!questions || !questions.length) {
      await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, "❌ AI test yaratishda xatolik yuz berdi.").catch(() => {});
      clearState(ctx);
      return;
    }
    
    await updateData(ctx, { ai_generated_questions: questions });
    await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined,
      `✅ <b>Adaptiv AI test yaratildi!</b>\n\n📊 Savollar soni: <b>${questions.length} ta</b>\n\nNima qilamiz?`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('👁 Ko\'rib chiqish', 'ai_tests_preview')],
          [Markup.button.callback('💾 Saqlash', 'ai_tests_save')],
          [Markup.button.callback('🔄 Qayta yaratish', 'ai_tests_regenerate')],
          [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
        ]),
      },
    ).catch(() => {});
  } catch (e) {
    logger.error('onAiTestsAdaptiveCount error:', { error: e.message });
    await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, "❌ Xatolik yuz berdi.").catch(() => {});
    clearState(ctx);
  } finally {
    activeAdminAiUsers.delete(adminId);
  }
}

// ============================================
// 🎬 AI TESTS ACTIONS
// ============================================

async function cbAiTestsPreview(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const data = await getData(ctx);
  const questions = data.ai_generated_questions || [];
  
  if (!questions.length) {
    return ctx.answerCbQuery('❌ Hali savol yo\'q!', { show_alert: true }).catch(() => {});
  }
  
  const lines = questions.slice(0, 10).map((q, i) =>
    `<b>${i + 1}.</b> ${escapeHtml(q.question)}\n✅ ${escapeHtml(q.options[q.correct_index])}`,
  );
  let text = `👁 <b>AI Test Preview — ${questions.length} ta savol:</b>\n\n` + lines.join('\n\n');
  if (text.length > 4000) text = text.slice(0, 3900) + `\n\n<i>...va yana ${questions.length - 10} ta savol</i>`;
  
  await ctx.reply(text, { parse_mode: 'HTML' });
}

async function cbAiTestsSave(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const data = await getData(ctx);
  const questions = data.ai_generated_questions || [];
  const subject = data.subject;
  const type = data.ai_test_type;
  
  if (!questions.length || !subject) {
    return ctx.answerCbQuery('❌ Ma\'lumotlar yetishmaydi!', { show_alert: true }).catch(() => {});
  }
  
  try {
    // AI testlarni ketma-ket blok ID bilan saqlash (rasmiy bloklar tartibi uchun)
    const botModule = require('../core/bot');
    const memDb = botModule.memoryDb || {};
    const existingTests = Object.keys(memDb[subject] || {})
      .map(Number)
      .filter(n => !isNaN(n) && n > 0 && n < 1000000000);
    const testId = existingTests.length > 0 ? Math.max(...existingTests) + 1 : 1;
    const success = await dbService.saveOfficialTest(subject, testId, questions);
    
    if (!success) {
      return ctx.answerCbQuery("❌ Bazaga saqlashda xatolik.", { show_alert: true }).catch(() => {});
    }
    
    const stats = getAdminAIStats(ctx.from.id);
    
    await safeEdit(ctx,
      `✅ <b>AI test saqlandi!</b>\n\n` +
      `📚 Fan: <b>${escapeHtml(SUBJECTS[subject] || subject)}</b>\n` +
      `🏷 Turi: <b>${type === 'text' ? 'Matn asosida' : type === 'image' ? 'Rasmdan' : 'Adaptiv'}</b>\n` +
      `🔖 Blok: <b>${testId}-Blok</b>\n` +
      `🔢 Savollar: <b>${questions.length} ta</b>\n\n` +
      `📊 Bugungi limitingiz: ${stats.daily.used}/${stats.daily.limit}`,
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Admin panel', 'admin_panel_main')]]) },
    );
    clearState(ctx);
  } catch (e) {
    logger.error('cbAiTestsSave error:', { error: e.message });
    await ctx.answerCbQuery('❌ Xatolik yuz berdi.', { show_alert: true }).catch(() => {});
  }
}

async function cbAiTestsRegenerate(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  
  const adminId = ctx.from.id;
  if (activeAdminAiUsers.has(adminId)) {
    return ctx.answerCbQuery("⏳ AI test qayta yaratilmoqda, iltimos kuting...", { show_alert: true }).catch(() => {});
  }

  const data = await getData(ctx);
  const subject = data.subject;
  const type = data.ai_test_type;
  
  if (!subject || !type) {
    return safeAnswerCb(ctx, '❌ Ma\'lumotlar yetishmaydi!', { show_alert: true });
  }

  // 🔒 Rate limit tekshiruvi (bandlik va ma'lumot tekshiruvidan keyin)
  const limitCheck = checkAdminAILimit(adminId);
  if (!limitCheck.allowed) {
    return ctx.answerCbQuery(limitCheck.message, { show_alert: true }).catch(() => {});
  }
  activeAdminAiUsers.add(adminId);

  const status = await ctx.reply(
    `⏳ <b>AI test qayta yaratilmoqda...</b>\n\n📊 Qolgan limit: ${limitCheck.remaining}/${ADMIN_AI_LIMITS.DAILY_LIMIT}`,
    { parse_mode: 'HTML' }
  );
  
  try {
    let questions = null;
    const count = data.ai_test_count || 'auto';
    
    if (type === 'text') {
      questions = await aiService.generateQuizFromText(data.ai_test_text, count);
    } else if (type === 'image') {
      // Rasmni qayta yuklash kerak bo'ladi, shu sababli oddiygina xabar beramiz
      await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined,
        "⚠️ <b>Rasmni qayta yuklang</b>\n\nRasm asosida test qayta yaratish uchun rasmni qayta yuboring.",
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'admin_cancel')]]) },
      );
      return;
    } else if (type === 'adaptive') {
      const userStats = await dbService.getUserStats(data.adaptive_user_id);
      const mistakes = (userStats?.history || []).flatMap(h => h.mistakes || []);
      questions = await aiService.generateAdaptiveQuiz(subject, mistakes, count);
    }
    
    if (!questions || !questions.length) {
      await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, "❌ AI test yaratishda xatolik yuz berdi.").catch(() => {});
      return;
    }
    
    await updateData(ctx, { ai_generated_questions: questions });
    await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined,
      `✅ <b>AI test qayta yaratildi!</b>\n\n📊 Savollar soni: <b>${questions.length} ta</b>\n\nNima qilamiz?`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('👁 Ko\'rib chiqish', 'ai_tests_preview')],
          [Markup.button.callback('💾 Saqlash', 'ai_tests_save')],
          [Markup.button.callback('🔄 Qayta yaratish', 'ai_tests_regenerate')],
          [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
        ]),
      },
    ).catch(() => {});
  } catch (e) {
    logger.error('cbAiTestsRegenerate error:', { error: e.message });
    await ctx.telegram.editMessageText(ctx.chat.id, status.message_id, undefined, "❌ Xatolik yuz berdi.").catch(() => {});
  } finally {
    activeAdminAiUsers.delete(adminId);
  }
}

// ============================================
// 📊 ADMIN AI STATISTICS
// ============================================

async function cbAdminAiStats(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  
  const stats = getAdminAIStats(ctx.from.id);
  
  const text = `📊 <b>AI Test Limitlari</b>\n\n` +
    `<b>Soatlik limit:</b>\n` +
    `├ Ishlatilgan: ${stats.hourly.used}/${stats.hourly.limit}\n` +
    `└ Qolgan: ${stats.hourly.remaining}\n\n` +
    `<b>Kunlik limit:</b>\n` +
    `├ Ishlatilgan: ${stats.daily.used}/${stats.daily.limit}\n` +
    `└ Qolgan: ${stats.daily.remaining}\n\n` +
    `⏱ <b>Cooldown:</b> ${ADMIN_AI_LIMITS.COOLDOWN_SECONDS} soniya\n\n` +
    `<i>Limitlar har soat va har kecha avtomatik tiklanadi.</i>`;
  
  await safeEdit(ctx, text, {
    parse_mode: 'HTML',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('🔙 Orqaga', 'admin_ai_tests')],
      [Markup.button.callback('🏠 Asosiy menyu', 'admin_panel_main')]
    ])
  });
}

// ============================================
// 🔗 REGISTRATION
// ============================================

function register(bot) {
  bot.action('admin_ai_tests', adminGuard(cbAdminAiTests));
  bot.action(/^ai_tests_subj_/, adminGuard(cbAiTestsSubj));
  bot.action(/^ai_tests_type_/, adminGuard(cbAiTestsType));
  bot.action('ai_tests_preview', adminGuard(cbAiTestsPreview));
  bot.action('ai_tests_save', adminGuard(cbAiTestsSave));
  bot.action('ai_tests_regenerate', adminGuard(cbAiTestsRegenerate));
  bot.action('admin_ai_stats', adminGuard(cbAdminAiStats));
}

module.exports = {
  register,
  cbAdminAiTests,
  cbAiTestsSubj,
  cbAiTestsType,
  onAiTestsText,
  onAiTestsImage,
  onAiTestsAdaptiveUser,
  onAiTestsAdaptiveCount,
  cbAiTestsPreview,
  cbAiTestsSave,
  cbAiTestsRegenerate,
  cbAdminAiStats,
  getAdminAIStats, // Export for potential monitoring
  _activeAdminAiUsers: activeAdminAiUsers,
};