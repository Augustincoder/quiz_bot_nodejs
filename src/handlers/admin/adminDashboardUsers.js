'use strict';

const { Markup } = require('telegraf');
const { ADMIN_ID, ADMIN_IDS, SUBJECTS } = require('../../config/config');
const dbService = require('../../services/dbService');
const featureFlagService = require('../../services/featureFlagService');
const logger = require('../../core/logger');
const { classifyTelegramBlockError } = require('../../core/telegramResilience');
const {
  States,
  setState,
  clearState,
  updateData,
  getData,
  safeEdit,
  safeCallbackData,
  backToMainKb,
  progressBar,
  parseSuffix,
  escapeHtml,
  sanitizeForTelegram,
  isAdmin,
} = require('../../core/utils');
const {
  PER_PAGE,
  toSafeUtf8,
  safeTruncate,
  safeUserText,
  cacheInvalidate,
  isInFlight,
  buildPanelContent,
} = require('./adminShared');

async function cmdAdmin(ctx) {
  if (!isAdmin(ctx.from.id)) {
    return ctx.reply(
      '⛔ <b>Kirish taqiqlangan!</b>\n\nBu bo\'lim faqat adminlar uchun.',
      { parse_mode: 'HTML' }
    );
  }

  const loading = await ctx.reply('⏳ Dashboard yuklanmoqda...');
  try {
    const { text, kb } = await buildPanelContent();
    await ctx.telegram.deleteMessage(ctx.chat.id, loading.message_id).catch(() => {});
    await ctx.reply(text, { parse_mode: 'HTML', ...kb });
  } catch (err) {
    logger.error('cmdAdmin', err);
    await ctx.telegram.editMessageText(
      ctx.chat.id,
      loading.message_id,
      undefined,
      '❌ Dashboard yuklanmadi. /admin buyrug\'ini qayta yuboring.'
    ).catch(() => {});
  }
}

async function cbAdminPanelMain(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  try {
    const { text, kb } = await buildPanelContent();
    await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
  } catch (err) {
    logger.error('cbAdminPanelMain', err);
    await ctx.answerCbQuery('❌ Xatolik yuz berdi', { show_alert: true }).catch(() => {});
  }
}

async function cbAdminRefreshDashboard(ctx) {
  if (isInFlight(ctx.from.id, 'refresh', 5000)) {
    return ctx.answerCbQuery('⏳ Yangilanmoqda, kuting...').catch(() => {});
  }
  await ctx.answerCbQuery('🔄 Yangilanmoqda...').catch(() => {});
  cacheInvalidate('admin:dashboard');

  try {
    const { text, kb } = await buildPanelContent(true);
    await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
  } catch (err) {
    logger.error('cbAdminRefreshDashboard', err);
    await ctx.answerCbQuery('❌ Xatolik yuz berdi', { show_alert: true }).catch(() => {});
  }
}

async function cbAdminUsersList(ctx) {
  await ctx.answerCbQuery().catch(() => {});

  const page = Math.max(
    0,
    parseInt(parseSuffix(ctx.callbackQuery.data, 'admin_users_page_'), 10) || 0
  );

  try {
    const { users: chunk, total } = await dbService.getUsersPaginated(page, PER_PAGE);
    if (!chunk.length && page === 0) {
      return safeEdit(
        ctx,
        '👥 <b>Foydalanuvchilar yo\'q</b>\n\nHali hech kim botni ishlatmagan.',
        { parse_mode: 'HTML', ...backToMainKb() }
      );
    }

    const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));
    const p = Math.min(page, totalPages - 1);
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

    const statsMap = await dbService.getUsersStatsSummaryByIds(
      chunk.map(u => u.telegram_id)
    );
    const botStatusMap = await dbService.getUsersBotStatusMap(chunk);
    const betaSet = new Set((featureFlagService.getBetaUsers?.() || []).map(String));

    const lines = chunk.map((u, i) => {
      const st = statsMap.get(String(u.telegram_id)) || null;
      const isUnavailable = Boolean(st?._unavailable);
      const history = Array.isArray(st?.history) ? st.history : [];
      const isActive = !isUnavailable && history.some(h => (h.timestamp || 0) > sevenDaysAgo);
      const safeName = safeUserText(u.full_name, 25);

      let unameDisplay = '';
      if (u.username && u.username !== "yo'q" && u.username !== 'null') {
        const safeUsername = toSafeUtf8(sanitizeForTelegram(u.username))
          .replace(/[^a-zA-Z0-9_]/g, '')
          .slice(0, 32);
        if (safeUsername) {
          unameDisplay = ` (@${safeUsername})`;
        }
      }

      const uid = Number.isSafeInteger(Number(u.telegram_id)) ? u.telegram_id : 0;
      const botSt = botStatusMap.get(String(u.telegram_id)) || dbService.formatBotStatusMeta('active');
      const statusBadge = isUnavailable
        ? '⚠️'
        : (botSt.state !== 'active' ? botSt.badge : (isActive ? '🟢' : '⚫'));
      const betaBadge = betaSet.has(String(u.telegram_id)) ? ' 🧪' : '';
      const statsLine = isUnavailable ? '⚠️ Statistika vaqtincha mavjud emas' : `📝 ${history.length} ta test`;

      return (
        `${statusBadge}${betaBadge} <b>${p * PER_PAGE + i + 1}.</b> ` +
        `<a href="tg://user?id=${uid}">${safeName}</a>${unameDisplay}\n` +
        `   ${statsLine} | 🤖 ${botSt.shortLabel}`
      );
    });

    const header =
      `👥 <b>FOYDALANUVCHILAR RO'YXATI</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `📊 ${p * PER_PAGE + 1}–${Math.min((p + 1) * PER_PAGE, total)} / ${total}\n` +
      `🟢 Test faol (7 kun) | ⚫ Nofaol | 🚫 Botni bloklagan | ⛔ Ban\n\n`;

    let body = lines.join('\n\n');
    const MAX_MSG = 4000;
    if ((header + body).length > MAX_MSG) {
      body = safeTruncate(body, MAX_MSG - header.length - 20) + '\n\n<i>...</i>';
    }

    const nav = [];
    if (p > 0) nav.push(Markup.button.callback('⬅️ Oldingi', `admin_users_page_${p - 1}`));
    nav.push(Markup.button.callback(`📄 ${p + 1}/${totalPages}`, 'ignore'));
    if (p < totalPages - 1) nav.push(Markup.button.callback('Keyingi ➡️', `admin_users_page_${p + 1}`));

    const opts = {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...Markup.inlineKeyboard([
        nav,
        [
          Markup.button.callback('🔍 Qidirish', 'admin_search_user'),
          Markup.button.callback('🧪 Beta Tanlash', 'beta_pick_users_0'),
          Markup.button.callback('🔄 Yangilash', `admin_users_page_${p}`),
        ],
        [Markup.button.callback('🔙 Dashboard', 'admin_panel_main')],
      ]),
    };

    await safeEdit(ctx, header + body, opts);
  } catch (err) {
    logger.error('cbAdminUsersList', err);
    await ctx.answerCbQuery('❌ Xatolik yuz berdi', { show_alert: true }).catch(() => {});
  }
}

async function cbAdminSearchUser(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  setState(ctx, States.ADMIN_SEARCH_USER);

  await safeEdit(
    ctx,
    `🔍 <b>FOYDALANUVCHI QIDIRISH</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `<b>Quyidagilardan birini yuboring:</b>\n\n` +
    `🆔 Telegram ID\n` +
    `📛 @username\n` +
    `👤 Ism-familiya\n\n` +
    `<i>Qidiruv katta-kichik harfga sezgir emas</i>`,
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'admin_cancel')]]),
    }
  );
}

async function onAdminSearchInput(ctx) {
  clearState(ctx);
  const rawQuery = (ctx.message?.text || '').trim();
  const query = rawQuery.toLowerCase().replace(/^@/, '');

  if (query.length < 2) {
    return ctx.reply(
      '⚠️ Qidiruv so\'rovi juda qisqa. Kamida 2 ta belgi kiriting.',
      { parse_mode: 'HTML' }
    );
  }

  const searching = await ctx.reply('🔍 Qidirilmoqda...');
  try {
    const matches = await dbService.searchUsers(query, 20);
    await ctx.telegram.deleteMessage(ctx.chat.id, searching.message_id).catch(() => {});

    if (!matches.length) {
      return ctx.reply(
        `❌ <b>"${escapeHtml(rawQuery)}"</b> — hech narsa topilmadi.\n\n` +
        `<i>ID, username yoki ismni tekshiring.</i>`,
        { parse_mode: 'HTML' }
      );
    }

    if (matches.length === 1) {
      return showUserDetails(ctx, matches[0]);
    }

    const topMatches = matches.slice(0, 10);
    const botStatusMap = await dbService.getUsersBotStatusMap(topMatches);
    const lines = topMatches.map((u, i) => {
      const safeName = escapeHtml(sanitizeForTelegram(u.full_name || 'Ismsiz'));
      const uname = u.username && u.username !== "yo'q"
        ? `@${sanitizeForTelegram(u.username)}`
        : '—';
      const botSt = botStatusMap.get(String(u.telegram_id)) || dbService.formatBotStatusMeta('active');
      return (
        `<b>${i + 1}.</b> <a href="tg://user?id=${u.telegram_id}">${safeName}</a>\n` +
        `   🆔 <code>${u.telegram_id}</code> | 📛 ${uname} | 🤖 ${botSt.shortLabel}`
      );
    });

    const buttons = [
      ...matches.slice(0, 5).map((u, i) => [
        Markup.button.callback(
          `${i + 1}. ${(u.full_name || 'Ismsiz').slice(0, 25)}`,
          `admin_show_user_${u.telegram_id}`
        ),
      ]),
      [Markup.button.callback('🔙 Dashboard', 'admin_panel_main')],
    ];

    await ctx.reply(
      `🔍 <b>QIDIRUV NATIJALARI</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Topildi: <b>${matches.length} ta</b>` +
      `${matches.length > 10 ? ' (birinchi 10 ta)' : ''}\n\n` +
      lines.join('\n\n'),
      {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...Markup.inlineKeyboard(buttons),
      }
    );
  } catch (err) {
    logger.error('onAdminSearchInput', err);
    await ctx.telegram.editMessageText(
      ctx.chat.id, searching.message_id, undefined,
      '❌ Qidirishda xatolik yuz berdi.'
    ).catch(() => {});
  }
}

async function buildUserDetailsPayload(user) {
  const stats = await dbService.getUserStats(user.telegram_id);
  const isStatsUnavailable = Boolean(stats?._unavailable || stats?._fetchFailed || stats?._status === 'Unavailable');
  const history = Array.isArray(stats?.history) ? stats.history : [];
  const mistakes = history.flatMap(h => h.mistakes || []);

  const avgScore = history.length
    ? Math.round(
        history.reduce((s, h) => {
          if (typeof h.percent === 'number') return s + h.percent;
          const total = (h.correct || 0) + (h.wrong || 0);
          const pct = total > 0 ? Math.round(((h.correct || 0) / total) * 100) : 0;
          return s + pct;
        }, 0) / history.length
      )
    : 0;

  const safeName = escapeHtml(sanitizeForTelegram(user.full_name || 'Ismsiz'));
  const uname = user.username && user.username !== "yo'q"
    ? `@${sanitizeForTelegram(user.username)}`
    : '—';

  const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const isActive = !isStatsUnavailable && history.some(h => (h.timestamp || 0) > sevenDaysAgo);
  const lastTs = history.length
    ? history.reduce((max, h) => Math.max(max, h.timestamp || 0), 0)
    : 0;
  const lastActivity = lastTs ? new Date(lastTs).toLocaleDateString('uz-UZ') : '—';

  const betaUsers = featureFlagService.getBetaUsers?.() || [];
  const isBeta = betaUsers.includes(String(user.telegram_id));
  const botStatus = await dbService.getUserBotStatus(user.telegram_id, user);
  const botStatusLabel =
    botStatus.state === 'banned' && botStatus.isBotBlocked
      ? '⛔ Ban qilingan • 🚫 Botni bloklagan'
      : botStatus.label;

  const statsSection = isStatsUnavailable
    ? `⚠️ <b>STATISTIKA VAQTINCHA MAVJUD EMAS</b>\n<i>Ma'lumotlar bazasi bilan aloqa tiklanganda ko'rinadi.</i>`
    : `📊 <b>STATISTIKA:</b>\n` +
      `├─ Testlar: <b>${history.length} ta</b>\n` +
      `├─ O'rtacha ball: <b>${avgScore}%</b>\n` +
      `└─ Xatolar: <b>${mistakes.length} ta</b>\n\n` +
      `${progressBar(avgScore, 100)}`;

  const text =
    `👤 <b>FOYDALANUVCHI PROFILI</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📛 Ism: <a href="tg://user?id=${user.telegram_id}">${safeName}</a>\n` +
    `🆔 ID: <code>${user.telegram_id}</code>\n` +
    `📧 Username: ${uname}\n` +
    `🎓 Guruh: ${escapeHtml(user.class_name || '—')}\n` +
    `🧪 Beta tester: <b>${isBeta ? '✅ Ha' : '❌ Yo\'q'}</b>\n` +
    `🤖 Bot bilan holati: <b>${botStatusLabel}</b>\n` +
    `📅 Oxirgi faollik: ${lastActivity}\n` +
    `${isStatsUnavailable ? '⚠️ DB uzilgan' : (isActive ? '🟢 Test faol' : '⚫ Test nofaol')}\n\n` +
    statsSection;

  const kb = Markup.inlineKeyboard([
    [
      Markup.button.callback('↩️ Javob berish', safeCallbackData(`reply_${user.telegram_id}`)),
      Markup.button.callback('📊 Batafsil', safeCallbackData(`admin_user_stats_${user.telegram_id}`)),
    ],
    [
      Markup.button.callback(
        isBeta ? '🗑 Beta\'dan chiqarish' : '🧪 Beta\'ga qo\'shish',
        safeCallbackData(`admin_beta_toggle_${user.telegram_id}`)
      ),
    ],
    [Markup.button.callback('🔙 Dashboard', 'admin_panel_main')],
  ]);

  return { text, opts: { parse_mode: 'HTML', ...kb } };
}

async function showUserDetails(ctx, user) {
  try {
    const { text, opts } = await buildUserDetailsPayload(user);
    await ctx.reply(text, opts);
  } catch (err) {
    logger.error('showUserDetails', err);
    await ctx.reply('❌ Ma\'lumotlarni yuklab bo\'lmadi.');
  }
}

async function cbAdminToggleBetaUser(ctx) {
  const userId = parseInt(parseSuffix(ctx.callbackQuery?.data || '', 'admin_beta_toggle_'), 10);
  if (!userId || Number.isNaN(userId)) {
    return ctx.answerCbQuery('❌ Noto\'g\'ri ID', { show_alert: true }).catch(() => {});
  }

  try {
    const strId = String(userId);
    const betaUsers = featureFlagService.getBetaUsers?.() || [];
    const wasBeta = betaUsers.includes(strId);

    if (wasBeta) {
      await featureFlagService.removeBetaUser(strId);
      await ctx.answerCbQuery('🗑 Beta tester ro\'yxatidan chiqarildi').catch(() => {});
    } else {
      await featureFlagService.addBetaUser(strId);
      await ctx.answerCbQuery('✅ Beta tester qilib qo\'shildi!').catch(() => {});
    }

    const user = await dbService.getUserByTelegramId(userId);
    const targetUser = user || { telegram_id: userId, full_name: `ID: ${userId}`, username: null };
    const { text, opts } = await buildUserDetailsPayload(targetUser);
    await safeEdit(ctx, text, opts);
  } catch (err) {
    logger.error('cbAdminToggleBetaUser', err);
    await ctx.answerCbQuery('❌ Xatolik yuz berdi', { show_alert: true }).catch(() => {});
  }
}

async function cbAdminShowUser(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const userId = parseInt(parseSuffix(ctx.callbackQuery.data, 'admin_show_user_'), 10);

  if (!userId || Number.isNaN(userId)) {
    return ctx.answerCbQuery('❌ Noto\'g\'ri ID', { show_alert: true });
  }

  try {
    const user = await dbService.getUserByTelegramId(userId);
    if (!user) {
      return ctx.answerCbQuery('❌ Foydalanuvchi topilmadi', { show_alert: true });
    }
    await showUserDetails(ctx, user);
  } catch (err) {
    logger.error('cbAdminShowUser', err);
    await ctx.answerCbQuery('❌ Xatolik yuz berdi', { show_alert: true }).catch(() => {});
  }
}

async function cbAdminUserStats(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const userId = parseInt(parseSuffix(ctx.callbackQuery.data, 'admin_user_stats_'), 10);

  if (!userId || Number.isNaN(userId)) {
    return ctx.answerCbQuery('❌ Noto\'g\'ri ID', { show_alert: true });
  }

  try {
    const user = await dbService.getUserByTelegramId(userId);
    const stats = await dbService.getUserStats(userId);
    if (stats?._unavailable || stats?._fetchFailed || stats?._status === 'Unavailable') {
      return ctx.reply(
        `⚠️ <b>Foydalanuvchi statistikasi vaqtincha mavjud emas</b>\n\nID: <code>${userId}</code>\nMa'lumotlar bazasi bilan aloqa uzilgan.`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Dashboard', 'admin_panel_main')]]),
        }
      );
    }

    const history = stats?.history || [];
    const safeName = escapeHtml(user?.full_name || 'Talaba');
    const userClass = escapeHtml(user?.class_name || '—');
    const uname = user?.username ? `@${escapeHtml(user.username)}` : 'yo\'q';
    const botStatus = await dbService.getUserBotStatus(userId, user);

    let text = `📊 <b>${safeName} — BATAFSIL TEST STATISTIKASI</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `🆔 ID: <code>${userId}</code>\n` +
      `📧 Username: ${uname}\n` +
      `🎓 Guruh: <b>${userClass}</b>\n` +
      `🤖 Bot holati: <b>${botStatus.label}</b>\n\n` +
      `🔢 Jami topshirilgan testlar: <b>${history.length} ta</b>\n` +
      `✅ Jami to'g'ri javoblar: <b>${stats.total_correct || 0} ta</b>\n` +
      `❌ Jami xatolar: <b>${stats.total_wrong || 0} ta</b>\n\n`;

    if (history.length === 0) {
      text += `<i>Foydalanuvchi hali biron marta test yakunlamagan.</i>`;
    } else {
      text += `📜 <b>So'nggi testlar:</b>\n`;
      const recent = history.slice(0, 5);
      recent.forEach((h, i) => {
        const date = h.timestamp ? new Date(h.timestamp).toLocaleDateString('uz-UZ') : (h.date || '—');
        const subj = escapeHtml(h.subject || h.subjectKey || 'Test');
        let score = '—';
        if (h.percent !== undefined) {
          score = `${h.percent}%`;
        } else if (h.correct !== undefined && h.wrong !== undefined) {
          const total = h.correct + h.wrong;
          score = total > 0 ? `${Math.round((h.correct / total) * 100)}%` : '0%';
        } else if (h.score !== undefined) {
          score = `${h.score}/${h.total}`;
        }
        text += `${i + 1}. <b>${subj}</b> — ${score} (📅 ${date})\n`;
      });
    }

    const kb = Markup.inlineKeyboard([
      [
        Markup.button.callback('↩️ Javob berish', `reply_${userId}`),
        Markup.button.callback('👤 Profil', `admin_show_user_${userId}`),
      ],
      [Markup.button.callback('🔙 Dashboard', 'admin_panel_main')],
    ]);

    await ctx.reply(text, { parse_mode: 'HTML', ...kb });
  } catch (err) {
    logger.error('cbAdminUserStats', err);
    await ctx.answerCbQuery('❌ Xatolik yuz berdi', { show_alert: true }).catch(() => {});
  }
}

async function cbAdminStats(ctx) {
  if (isInFlight(ctx.from.id, 'stats', 5000)) {
    return ctx.answerCbQuery('⏳ Hisoblanmoqda...').catch(() => {});
  }
  await ctx.answerCbQuery('📊 Yuklanmoqda...').catch(() => {});

  const loading = await ctx.reply('⏳ Batafsil statistika tayyorlanmoqda...');
  try {
    const aggStats = typeof dbService.getAggregatedAdminStats === 'function'
      ? await dbService.getAggregatedAdminStats()
      : null;

    let count = aggStats?.totalUsers || 0;
    let activeUsers = aggStats?.activeUsers || 0;
    let totalTests = aggStats?.totalTests || 0;
    let totalCorrect = aggStats?.totalCorrect || 0;
    let totalWrong = aggStats?.totalWrong || 0;

    if (!aggStats) {
      count = await dbService.getUserCount();
    }

    const bySubject = {};
    Object.keys(SUBJECTS).forEach(k => {
      bySubject[k] = { count: 0, correct: 0, wrong: 0 };
    });

    if (aggStats?.bySubject && Object.keys(aggStats.bySubject).length > 0) {
      for (const [k, d] of Object.entries(aggStats.bySubject)) {
        bySubject[k] = d;
      }
    } else if (count) {
      const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const allStats = await dbService.getAllUserStats();
      const needsFullAgg = !aggStats;

      for (const stat of allStats) {
        const history = Array.isArray(stat.history) ? stat.history : [];
        if (!history.length) {
          if (needsFullAgg) {
            totalCorrect += stat.total_correct || 0;
            totalWrong += stat.total_wrong || 0;
            totalTests += stat.tests_completed || 0;
          }
          continue;
        }

        let isActive = false;
        for (const h of history) {
          const ts = h.timestamp ? (typeof h.timestamp === 'string' ? new Date(h.timestamp).getTime() : h.timestamp) : 0;
          if (!isActive && ts > sevenDaysAgo) isActive = true;

          const c = h.correct || 0;
          const w = h.wrong || 0;
          if (needsFullAgg) {
            totalCorrect += c;
            totalWrong += w;
          }

          const bucket = bySubject[h.subject];
          if (bucket) {
            bucket.count++;
            bucket.correct += c;
            bucket.wrong += w;
          }
        }

        if (needsFullAgg) {
          if (isActive) activeUsers++;
          totalTests += history.length;
        }
      }
    }

    const totalAnswers = totalCorrect + totalWrong;
    const avgGlobal = totalAnswers ? Math.round((totalCorrect / totalAnswers) * 100) : 0;
    const activityPct = count ? Math.round((activeUsers / count) * 100) : 0;

    const subjectLines = Object.entries(bySubject)
      .filter(([, d]) => d.count > 0)
      .sort((a, b) => b[1].count - a[1].count)
      .map(([subj, d]) => {
        const tot = d.correct + d.wrong;
        const pct = tot ? Math.round((d.correct / tot) * 100) : 0;
        return `<b>${escapeHtml(SUBJECTS[subj])}:</b> ${d.count} ta (${pct}%)`;
      });

    await ctx.telegram.deleteMessage(ctx.chat.id, loading.message_id).catch(() => {});
    await ctx.reply(
      `📊 <b>BATAFSIL STATISTIKA</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `👥 <b>FOYDALANUVCHILAR</b>\n` +
      `├─ Jami: <b>${count} ta</b>\n` +
      `├─ Faol (7 kun): <b>${activeUsers} ta</b>\n` +
      `└─ Faollik: <b>${activityPct}%</b>\n\n` +
      `📝 <b>TESTLAR</b>\n` +
      `├─ Jami yechilgan: <b>${totalTests} ta</b>\n` +
      `├─ To'g'ri javoblar: <b>${totalCorrect} ta</b>\n` +
      `├─ Xato javoblar: <b>${totalWrong} ta</b>\n` +
      `└─ O'rtacha natija: <b>${avgGlobal}%</b>\n` +
      `${progressBar(avgGlobal, 100)}\n\n` +
      `📚 <b>FANLAR BO'YICHA</b>\n` +
      (subjectLines.length ? subjectLines.join('\n') : '<i>Ma\'lumot yo\'q</i>') +
      `\n\n<i>Yangilangan: ${new Date().toLocaleString('uz-UZ')}</i>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🔄 Yangilash', 'admin_stats')],
          [Markup.button.callback('🔙 Dashboard', 'admin_panel_main')],
        ]),
      }
    );
  } catch (err) {
    logger.error('cbAdminStats', err);
    await ctx.telegram.editMessageText(
      ctx.chat.id, loading.message_id, undefined,
      '❌ Statistikani yuklab bo\'lmadi.'
    ).catch(() => {});
  }
}

async function cbReplyStart(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const parts = ctx.callbackQuery.data.split('_');
  const targetId = parts[1];
  const msgId = parts[2] || null;

  if (!targetId || !/^\d+$/.test(targetId)) {
    return ctx.answerCbQuery('❌ Noto\'g\'ri format', { show_alert: true });
  }

  await updateData(ctx, { target_id: targetId, target_msg_id: msgId });
  if (ctx.session) ctx.session.replyTargetUserId = targetId;
  setState(ctx, States.ADMIN_REPLY);

  await ctx.reply(
    `✍️ <b>FOYDALANUVCHIGA JAVOB</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `🆔 User ID: <code>${targetId}</code>\n\n` +
    `📝 Javobingizni yuboring (matn, rasm, video...)\n\n` +
    `<i>Xabar darhol yuboriladi</i>`,
    {
      parse_mode: 'HTML',
      reply_parameters: {
        message_id: ctx.callbackQuery.message.message_id,
        allow_sending_without_reply: true,
      },
      ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'admin_cancel')]]),
    }
  );
}

async function onReplyMessage(ctx) {
  const data = await getData(ctx);
  const targetUserId = parseInt(data.target_id || ctx.session?.replyTargetUserId, 10);
  const targetMsgId = (data.target_msg_id || ctx.session?.replyOriginalMsgId)
    ? parseInt(data.target_msg_id || ctx.session?.replyOriginalMsgId, 10)
    : null;
  clearState(ctx);

  if (!targetUserId || Number.isNaN(targetUserId)) {
    return ctx.reply('❌ Noto\'g\'ri foydalanuvchi ID.');
  }

  logger.info('admin:reply', { targetUserId });
  const sending = await ctx.reply('📤 Yuborilmoqda...');

  try {
    const adminText = ctx.message?.text || ctx.message?.caption || '';
    const hasMedia = !!(
      ctx.message?.photo ||
      ctx.message?.video ||
      ctx.message?.voice ||
      ctx.message?.audio ||
      ctx.message?.document ||
      ctx.message?.sticker ||
      ctx.message?.video_note ||
      ctx.message?.animation
    );

    const replyCard =
      `📩 <b>ADMINDAN JAVOB</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `${adminText ? escapeHtml(adminText) : '<i>Media xabar</i>'}\n\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `📨 <i>Yana savol bo'lsa pastdagi tugmani bosing</i>`;

    await ctx.telegram.sendMessage(targetUserId, replyCard, {
      parse_mode: 'HTML',
      ...(targetMsgId ? {
        reply_parameters: {
          message_id: targetMsgId,
          allow_sending_without_reply: true,
        },
      } : {}),
      ...Markup.inlineKeyboard([
        [Markup.button.callback('📞 Yana yozish', 'contact_admin')],
        [Markup.button.callback('🏠 Asosiy Menyu', 'back_to_main')],
      ]),
    });

    if (hasMedia) {
      await ctx.telegram.copyMessage(targetUserId, ctx.chat.id, ctx.message.message_id);
    }

    await ctx.telegram.editMessageText(
      ctx.chat.id, sending.message_id, undefined,
      `✅ <b>Javob yuborildi!</b>\n\n🆔 User ID: <code>${targetUserId}</code>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Dashboard', 'admin_panel_main')]]),
      }
    );
  } catch (err) {
    logger.error('onReplyMessage', { targetUserId, err: err.message });
    const blockReason = classifyTelegramBlockError(err);
    if (blockReason) {
      dbService.markUserBlocked(targetUserId, true, blockReason).catch(() => {});
    }
    await ctx.telegram.editMessageText(
      ctx.chat.id, sending.message_id, undefined,
      `❌ <b>Xatolik!</b>\n\nFoydalanuvchiga xabar yuborib bo\'lmadi.\n` +
      `<i>Sabab: Botni bloklagan bo\'lishi mumkin</i>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Dashboard', 'admin_panel_main')]]),
      }
    ).catch(() => {});
  }
}

async function cbCancelContact(ctx) {
  clearState(ctx);
  await ctx.answerCbQuery().catch(() => {});
  await ctx.reply('❌ Bekor qilindi.', backToMainKb());
}

async function onContactMessage(ctx) {
  clearState(ctx);

  const msgText = ctx.message?.text;
  if (!msgText?.trim()) {
    return ctx.reply('⚠️ Bo\'sh xabar yuborib bo\'lmaydi.', backToMainKb());
  }

  try {
    const fName = escapeHtml(sanitizeForTelegram(
      [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || 'Anonim'
    ));

    const targetAdmins = (Array.isArray(ADMIN_IDS) && ADMIN_IDS.length > 0)
      ? ADMIN_IDS
      : (ADMIN_ID ? [ADMIN_ID] : []);

    if (targetAdmins.length === 0) {
      logger.warn('No ADMIN_ID configured to receive user contact messages.');
    } else {
      await Promise.allSettled(
        targetAdmins.map(targetAdminId =>
          ctx.telegram.sendMessage(
            targetAdminId,
            `📨 <b>YANGI MUROJAAT</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━\n\n` +
            `👤 <a href="tg://user?id=${ctx.from.id}">${fName}</a>\n` +
            `🆔 <code>${ctx.from.id}</code>\n\n` +
            `💬 ${escapeHtml(msgText)}`,
            {
              parse_mode: 'HTML',
              ...Markup.inlineKeyboard([[
                Markup.button.callback('↩️ Javob berish', `reply_${ctx.from.id}_${ctx.message.message_id}`),
              ]]),
            }
          ).catch(adminErr => logger.error('Failed to notify admin of contact message', { targetAdminId, error: adminErr.message }))
        )
      );
    }

    await ctx.reply(
      '✅ <b>Xabar yuborildi!</b>\n\nAdmin tez orada javob beradi.',
      { parse_mode: 'HTML', ...backToMainKb() }
    );
  } catch (err) {
    logger.error('onContactMessage', err);
    await ctx.reply('❌ Xatolik yuz berdi.', backToMainKb());
  }
}

module.exports = {
  cmdAdmin,
  cbAdminPanelMain,
  cbAdminRefreshDashboard,
  cbAdminUsersList,
  cbAdminSearchUser,
  onAdminSearchInput,
  showUserDetails,
  cbAdminShowUser,
  cbAdminUserStats,
  cbAdminToggleBetaUser,
  cbAdminStats,
  cbReplyStart,
  onReplyMessage,
  cbCancelContact,
  onContactMessage,
};
