'use strict';

/**
 * Holiday & Admin Vacation Management Handler + Student Calendar Viewer
 *
 * Admin features (adminGuard):
 * - /holidays, /tatil, admin_holidays_dash
 * - /tatil <start> [end] <title>
 * - /add_holiday <date> <title>
 * - /del_holiday <id>
 * - Interactive wizard (States.ADMIN_HOLIDAY_ADD, States.ADMIN_HOLIDAY_GREETING)
 *
 * Student features (FEATURE_SMART_HOLIDAYS):
 * - /bayramlar, holidays_student_menu, holidays_calendar_2026, holidays_calendar_2027
 */

const { Markup } = require('telegraf');
const logger = require('../core/logger');
const holidayService = require('../services/holidayService');
const featureFlagService = require('../services/featureFlagService');
const errorReporter = require('../services/errorReporterService');
const {
  States,
  setState,
  clearState,
  updateData,
  getData,
  escapeHtml,
  safeEdit,
  safeAnswerCb,
  safeCallbackData,
  truncateText,
  adminGuard,
} = require('../core/utils');

function formatDateRangeShort(startIso, endIso) {
  if (!startIso) return '';
  if (!endIso || startIso === endIso) {
    return holidayService.formatUzbekDate(startIso, false);
  }
  return `${holidayService.formatUzbekDate(startIso, false)} — ${holidayService.formatUzbekDate(endIso, false)}`;
}

function buildAdminDashboardKeyboard(customCount = 0) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('🏖 Ta’til qo‘shish', 'adm_hol_add_vac'),
      Markup.button.callback('🎉 Bayram qo‘shish', 'adm_hol_add_hol'),
    ],
    [
      Markup.button.callback('📚 O‘qish kuni (Override)', 'adm_hol_add_work'),
      Markup.button.callback(`📋 Maxsus kunlar (${customCount})`, 'adm_hol_custom_list'),
    ],
    [
      Markup.button.callback('📅 2026 Taqvim', 'adm_hol_year_2026'),
      Markup.button.callback('📅 2027 Taqvim', 'adm_hol_year_2027'),
    ],
    [
      Markup.button.callback('👁 Tabrik ko‘rinishi', 'adm_hol_preview'),
      Markup.button.callback('🎛 Feature Flags', 'flags_dash'),
    ],
    [
      Markup.button.callback('🔄 Yangilash', 'admin_holidays_dash'),
      Markup.button.callback('🔙 Admin Panel', 'admin_panel_main'),
    ],
  ]);
}

async function renderAdminHolidaysDashboard(ctx) {
  clearState(ctx);
  await safeAnswerCb(ctx);
  try {
    const todayIso = holidayService.toTashkentIsoDate();
    const todayStatus = await holidayService.getDateStatus(todayIso);
    const nextStudy = holidayService.getNextStudyDay(todayIso);
    const customList = await holidayService.listCustomHolidays({ includeInactive: true });
    const activeCount = customList.filter((e) => e.is_active !== false).length;
    const flagState = featureFlagService.getFeatureState('FEATURE_SMART_HOLIDAYS') || 'ADMIN_ONLY';

    let statusLine = '📚 <b>Oddiy o‘qish kuni</b>';
    if (todayStatus.isOverriddenWorkday) {
      statusLine = `📚 <b>Admin belgilagan o‘qish kuni</b> (${escapeHtml(todayStatus.entry?.title || '')})`;
    } else if (todayStatus.isDayOff && todayStatus.entry) {
      statusLine = `${escapeHtml(todayStatus.entry.emoji || '🎉')} <b>Dam olish kuni:</b> ${escapeHtml(todayStatus.entry.title)}`;
    } else if (todayStatus.isSunday) {
      statusLine = '🛌 <b>Yakshanba — dam olish kuni</b>';
    } else if (todayStatus.isObservance && todayStatus.entry) {
      statusLine = `${escapeHtml(todayStatus.entry.emoji || '🎉')} <b>O‘qish kuni (Nishonlanadigan sana):</b> ${escapeHtml(todayStatus.entry.title)}`;
    }

    const text =
      `🎉 <b>BAYRAM VA TA’TIL BOSHQARUVI</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `📅 <b>Bugun:</b> ${escapeHtml(holidayService.formatUzbekDate(todayIso))}\n` +
      `📌 <b>Holat:</b> ${statusLine}\n` +
      (nextStudy ? `📖 <b>Keyingi o‘qish kuni:</b> ${escapeHtml(nextStudy.formattedDate)}\n` : '') +
      `🎛 <b>Rollout holati:</b> <code>${escapeHtml(flagState)}</code>\n` +
      `🗂 <b>Admin qo‘shgan kunlar:</b> <b>${activeCount}</b> ta faol (jami ${customList.length})\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `💡 <i>Tezkor buyruqlar:</i>\n` +
      `• <code>/tatil 2026-12-28 2027-01-10 Qishki ta'til</code>\n` +
      `• <code>/add_holiday 2026-12-25 Universitet kuni</code>\n` +
      `• <code>/del_holiday ID</code>`;

    const kb = buildAdminDashboardKeyboard(customList.length);
    if (ctx.callbackQuery) {
      await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', ...kb });
    }
  } catch (err) {
    logger.error('renderAdminHolidaysDashboard error', { error: err.message });
    errorReporter.report(err, { source: 'holidayAdminHandler.dashboard', featureKey: 'FEATURE_SMART_HOLIDAYS' }).catch(() => {});
    await ctx.reply('⚠️ Bayram panelini yuklashda xatolik yuz berdi.').catch(() => {});
  }
}

async function startHolidayWizard(ctx, mode) {
  await safeAnswerCb(ctx);
  clearState(ctx);
  await updateData(ctx, { holidayDraft: { type: mode } });
  setState(ctx, States.ADMIN_HOLIDAY_ADD);

  const labels = {
    admin_vacation: {
      title: '🏖 <b>Yangi Ta’til (Oraliq) qo‘shish</b>',
      example: '<code>2026-12-28..2027-01-10 | Qishki ta’til</code>\nyoki: <code>28.12.2026 - 10.01.2027 | Qishki ta’til</code>',
    },
    admin_holiday: {
      title: '🎉 <b>Yangi Dam olish / Bayram kuni qo‘shish</b>',
      example: '<code>2026-12-25 | Universitet tashkil topgan kun</code>\nyoki: <code>25.12.2026 | Universitet kuni</code>',
    },
    override_workday: {
      title: '📚 <b>O‘qish kuni (Override) belgilash</b>',
      example: '<code>2027-03-10 | Ramazon hayiti sanasi o‘zgardi (o‘qish kuni)</code>',
    },
  };
  const info = labels[mode] || labels.admin_vacation;

  const text =
    `${info.title}\n\n` +
    `Sana (yoki sana oralig‘i) va nomini <code>|</code> belgisi bilan ajratib yuboring:\n\n` +
    `📝 <b>Namuna:</b>\n${info.example}`;

  const kb = Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'admin_holidays_dash')]]);
  if (ctx.callbackQuery) {
    await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
  } else {
    await ctx.reply(text, { parse_mode: 'HTML', ...kb });
  }
}

async function onHolidayAddInput(ctx) {
  const raw = (ctx.message?.text || '').trim();
  const data = await getData(ctx);
  const draft = data.holidayDraft || { type: 'admin_vacation' };

  let datePart = '';
  let titlePart = '';
  if (raw.includes('|')) {
    const idx = raw.indexOf('|');
    datePart = raw.slice(0, idx).trim();
    titlePart = raw.slice(idx + 1).trim();
  } else {
    const tokens = raw.split(/\s+/);
    if (tokens.length >= 3 && holidayService.parseDateToken(tokens[0]) && holidayService.parseDateToken(tokens[1])) {
      datePart = `${tokens[0]}..${tokens[1]}`;
      titlePart = tokens.slice(2).join(' ').trim();
    } else if (tokens.length >= 2) {
      datePart = tokens[0];
      titlePart = tokens.slice(1).join(' ').trim();
    }
  }

  const range = holidayService.parseHolidayDateRange(datePart);
  if (!range || !titlePart) {
    return ctx.reply(
      '⚠️ <b>Format noto‘g‘ri!</b>\n\nIltimos, quyidagi ko‘rinishda yuboring:\n<code>2026-12-28..2027-01-10 | Qishki ta’til</code>',
      { parse_mode: 'HTML' }
    );
  }

  const nextDraft = {
    ...draft,
    start_date: range.startDate,
    end_date: range.endDate,
    title: titlePart,
  };

  if (draft.type === 'override_workday') {
    try {
      const saved = await holidayService.addCustomHoliday({
        ...nextDraft,
        emoji: '📚',
        is_day_off: false,
        greeting_mode: 'none',
        created_by: ctx.from?.id,
      });
      clearState(ctx);
      return ctx.reply(
        `✅ <b>O‘qish kuni (Override) saqlandi!</b>\n\n` +
        `🆔 ID: <code>${saved.id}</code>\n` +
        `📅 Sana: <b>${escapeHtml(formatDateRangeShort(saved.start_date, saved.end_date))}</b>\n` +
        `📝 Izoh: ${escapeHtml(saved.title)}`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Bayram paneliga qaytish', 'admin_holidays_dash')]]),
        }
      );
    } catch (err) {
      errorReporter.report(err, { source: 'holidayAdminHandler.onHolidayAddInput', featureKey: 'FEATURE_SMART_HOLIDAYS' }).catch(() => {});
      return ctx.reply(`⚠️ Saqlashda xatolik: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
  }

  await updateData(ctx, { holidayDraft: nextDraft });
  setState(ctx, States.ADMIN_HOLIDAY_GREETING);

  return ctx.reply(
    `✅ <b>Sana va nom qabul qilindi:</b>\n` +
    `📅 ${escapeHtml(formatDateRangeShort(range.startDate, range.endDate))}\n` +
    `🏷 <b>${escapeHtml(titlePart)}</b>\n\n` +
    `Endi talabalarga yuboriladigan <b>tabrik matnini</b> yozing yoki standart matn uchun o‘tkazib yuboring:`,
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('⏭ Standart matn bilan saqlash', 'adm_hol_skip_greet')],
        [Markup.button.callback('❌ Bekor qilish', 'admin_holidays_dash')],
      ]),
    }
  );
}

async function saveDraftHoliday(ctx, greetingText = null, greetingMode = 'first_day') {
  const data = await getData(ctx);
  const draft = data.holidayDraft;
  if (!draft || !draft.start_date || !draft.title) {
    clearState(ctx);
    return ctx.reply('⚠️ Ma’lumot eskirgan, iltimos qaytadan boshlang.');
  }

  const saved = await holidayService.addCustomHoliday({
    ...draft,
    emoji: draft.type === 'admin_vacation' ? '🏖' : '🎉',
    is_day_off: true,
    greeting_text: greetingText,
    greeting_mode: greetingMode,
    created_by: ctx.from?.id,
  });
  clearState(ctx);

  const msg =
    `✅ <b>Muvaffaqiyatli saqlandi!</b>\n\n` +
    `🆔 ID: <code>${saved.id}</code>\n` +
    `${escapeHtml(saved.emoji)} <b>${escapeHtml(saved.title)}</b>\n` +
    `📅 <b>Sana:</b> ${escapeHtml(formatDateRangeShort(saved.start_date, saved.end_date))}\n` +
    `🔔 <b>Tabrik rejimi:</b> <code>${escapeHtml(saved.greeting_mode)}</code>`;

  const kb = Markup.inlineKeyboard([
    [Markup.button.callback('📋 Maxsus kunlar ro‘yxati', 'adm_hol_custom_list')],
    [Markup.button.callback('🔙 Bayram paneli', 'admin_holidays_dash')],
  ]);

  if (ctx.callbackQuery) {
    await safeEdit(ctx, msg, { parse_mode: 'HTML', ...kb });
  } else {
    await ctx.reply(msg, { parse_mode: 'HTML', ...kb });
  }
}

async function onHolidayGreetingInput(ctx) {
  const text = (ctx.message?.text || '').trim();
  if (!text) {
    return ctx.reply('⚠️ Iltimos, tabrik matnini yuboring yoki "Standart matn" tugmasini bosing.');
  }
  try {
    return await saveDraftHoliday(ctx, text, 'first_day');
  } catch (err) {
    errorReporter.report(err, { source: 'holidayAdminHandler.onHolidayGreetingInput', featureKey: 'FEATURE_SMART_HOLIDAYS' }).catch(() => {});
    return ctx.reply(`⚠️ Saqlashda xatolik: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
  }
}

const CUSTOM_HOLIDAYS_PAGE_SIZE = 8;

async function cbAdminCustomList(ctx, requestedPage = 0) {
  await safeAnswerCb(ctx);
  try {
    const { UI_LABELS } = require('../config/uiLabels');
    const entries = await holidayService.listCustomHolidays({ includeInactive: true });
    if (entries.length === 0) {
      return safeEdit(
        ctx,
        '📋 <b>Maxsus bayram va ta’tillar ro‘yxati bo‘sh.</b>\n\nYuqoridagi tugmalar yoki <code>/tatil</code> orqali qo‘shishingiz mumkin.',
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[Markup.button.callback(UI_LABELS.BACK, 'admin_holidays_dash')]]),
        }
      );
    }

    const totalPages = Math.max(1, Math.ceil(entries.length / CUSTOM_HOLIDAYS_PAGE_SIZE));
    const page = Math.max(0, Math.min(totalPages - 1, Number(requestedPage) || 0));
    const start = page * CUSTOM_HOLIDAYS_PAGE_SIZE;
    const pageEntries = entries.slice(start, start + CUSTOM_HOLIDAYS_PAGE_SIZE);

    const headerSuffix = totalPages > 1 ? ` (${page + 1}/${totalPages})` : '';
    const lines = [`📋 <b>ADMIN BELGILAGAN KUNLAR VA TA’TILLAR${headerSuffix}</b>`, '━━━━━━━━━━━━━━━━━━━━', ''];
    const rows = [];
    for (const e of pageEntries) {
      const stateIcon = e.is_active ? '🟢' : '⚪️';
      const typeLabel = e.type === 'override_workday' ? 'O‘qish kuni' : (e.type === 'admin_vacation' ? 'Ta’til' : 'Bayram');
      lines.push(
        `${stateIcon} <b>#${e.id}</b> ${escapeHtml(e.emoji)} <b>${escapeHtml(e.title)}</b>\n` +
        `   📅 ${escapeHtml(formatDateRangeShort(e.start_date, e.end_date))} • <i>${typeLabel}</i>`
      );
      rows.push([
        Markup.button.callback(
          `${e.is_active ? '⏸ O‘chirish' : '▶️ Yoqish'} #${e.id}`,
          safeCallbackData(`adm_hol_tog_${e.id}`)
        ),
        Markup.button.callback(`🗑 O‘chirish #${e.id}`, safeCallbackData(`adm_hol_del_${e.id}`)),
      ]);
    }
    if (totalPages > 1) {
      const navRow = [];
      if (page > 0) navRow.push(Markup.button.callback(UI_LABELS.PREV_PAGE, `adm_hol_custom_list_p_${page - 1}`));
      navRow.push(Markup.button.callback(`📄 ${page + 1}/${totalPages}`, 'noop'));
      if (page < totalPages - 1) navRow.push(Markup.button.callback(UI_LABELS.NEXT_PAGE, `adm_hol_custom_list_p_${page + 1}`));
      rows.push(navRow);
    }
    rows.push([Markup.button.callback('🔙 Bayram paneli', 'admin_holidays_dash')]);

    await safeEdit(ctx, truncateText(lines.join('\n'), 3900), {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard(rows),
    });
  } catch (err) {
    errorReporter.report(err, { source: 'holidayAdminHandler.customList', featureKey: 'FEATURE_SMART_HOLIDAYS' }).catch(() => {});
  }
}

async function renderYearCalendar(ctx, year, isAdminView = true) {
  await safeAnswerCb(ctx);
  try {
    const data = await holidayService.getYearHolidays(year);
    const lines = [
      `📅 <b>${year}-YIL O‘ZBEKISTON BAYRAM TAQVIMI</b>`,
      '━━━━━━━━━━━━━━━━━━━━',
      '',
      '✅ <b>Dam olish beriladigan bayram va kunlar:</b>',
    ];

    for (const h of data.daysOff) {
      const tent = h.isTentative ? ' <i>(taxminiy)</i>' : '';
      lines.push(`• <code>${h.date}</code> — ${escapeHtml(h.emoji)} ${escapeHtml(h.title)}${tent}`);
    }

    if (data.custom.length > 0) {
      lines.push('', '🏖 <b>Admin belgilagan ta’til va maxsus kunlar:</b>');
      for (const c of data.custom) {
        const rangeStr = c.start_date === c.end_date ? c.start_date : `${c.start_date}..${c.end_date}`;
        const mark = c.is_day_off ? '🏖' : '📚';
        lines.push(`• <code>${rangeStr}</code> — ${mark} ${escapeHtml(c.title)}`);
      }
    }

    lines.push('', '📚 <b>Nishonlanadigan (dars bo‘ladigan) kunlar:</b>');
    for (const obs of data.observances) {
      lines.push(`• <code>${obs.date}</code> — ${escapeHtml(obs.emoji)} ${escapeHtml(obs.title)}`);
    }

    const otherYear = year === 2026 ? 2027 : 2026;
    const kb = isAdminView
      ? Markup.inlineKeyboard([
          [Markup.button.callback(`📅 ${otherYear}-yilni ko‘rish`, `adm_hol_year_${otherYear}`)],
          [Markup.button.callback('🔙 Bayram paneli', 'admin_holidays_dash')],
        ])
      : Markup.inlineKeyboard([
          [Markup.button.callback(`📅 ${otherYear}-yilni ko‘rish`, `holidays_calendar_${otherYear}`)],
          [Markup.button.callback('🔙 Taqvimga qaytish', 'holidays_student_menu')],
        ]);

    const msg = truncateText(lines.join('\n'), 3950);
    if (ctx.callbackQuery) {
      await safeEdit(ctx, msg, { parse_mode: 'HTML', ...kb });
    } else {
      await ctx.reply(msg, { parse_mode: 'HTML', ...kb });
    }
  } catch (err) {
    errorReporter.report(err, { source: 'holidayAdminHandler.yearCalendar', featureKey: 'FEATURE_SMART_HOLIDAYS' }).catch(() => {});
  }
}

async function cbAdminPreviewGreeting(ctx) {
  await safeAnswerCb(ctx);
  try {
    const todayIso = holidayService.toTashkentIsoDate();
    let targetStatus = await holidayService.getDateStatus(todayIso);
    let prefix = '👁 <b>Bugungi bayram tabrigi ko‘rinishi:</b>\n\n';
    if (!targetStatus.isDayOff || targetStatus.isSunday || !targetStatus.entry) {
      const upcoming = await holidayService.getUpcomingHolidays(todayIso, 1);
      if (upcoming.length > 0) {
        targetStatus = upcoming[0].status;
        prefix = `👁 <b>Navbatdagi bayram tabrigi ko‘rinishi (${upcoming[0].daysAway} kundan so‘ng):</b>\n\n`;
      }
    }
    const card = targetStatus?.entry
      ? holidayService.formatHolidayGreetingMessage(targetStatus, { groupName: 'BHA-56/24i' })
      : '📭 Yaqin 120 kun ichida bayram topilmadi.';

    await safeEdit(ctx, `${prefix}${card}`, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Bayram paneli', 'admin_holidays_dash')]]),
    });
  } catch (err) {
    errorReporter.report(err, { source: 'holidayAdminHandler.preview', featureKey: 'FEATURE_SMART_HOLIDAYS' }).catch(() => {});
  }
}

async function handleQuickHolidayCommand(ctx, mode = 'admin_vacation') {
  const raw = (ctx.message?.text || '').trim();
  const argStr = raw.replace(/^\/\w+(?:@\w+)?\s*/, '').trim();
  if (!argStr) {
    if (mode === 'admin_vacation') {
      return renderAdminHolidaysDashboard(ctx);
    }
    return ctx.reply(
      '⚠️ <b>Foydalanish:</b>\n<code>/add_holiday 2026-12-25 Universitet kuni</code>',
      { parse_mode: 'HTML' }
    );
  }

  const tokens = argStr.split(/\s+/);
  let range = null;
  let title = '';

  if (tokens.length >= 3 && holidayService.parseDateToken(tokens[0]) && holidayService.parseDateToken(tokens[1])) {
    range = holidayService.parseHolidayDateRange(`${tokens[0]}..${tokens[1]}`);
    title = tokens.slice(2).join(' ').trim();
  } else if (tokens.length >= 2) {
    range = holidayService.parseHolidayDateRange(tokens[0]);
    title = tokens.slice(1).join(' ').trim();
  }

  if (!range || !title) {
    return ctx.reply(
      '⚠️ <b>Sana yoki nom noto‘g‘ri!</b>\nNamuna: <code>/tatil 2026-12-28 2027-01-10 Qishki ta\'til</code>',
      { parse_mode: 'HTML' }
    );
  }

  try {
    const saved = await holidayService.addCustomHoliday({
      type: mode,
      title,
      emoji: mode === 'admin_vacation' ? '🏖' : '🎉',
      start_date: range.startDate,
      end_date: range.endDate,
      is_day_off: true,
      greeting_mode: 'first_day',
      created_by: ctx.from?.id,
    });
    return ctx.reply(
      `✅ <b>Saqlandi!</b> (ID: <code>${saved.id}</code>)\n` +
      `${escapeHtml(saved.emoji)} <b>${escapeHtml(saved.title)}</b>\n` +
      `📅 ${escapeHtml(formatDateRangeShort(saved.start_date, saved.end_date))}`,
      { parse_mode: 'HTML' }
    );
  } catch (err) {
    errorReporter.report(err, { source: 'holidayAdminHandler.quickCmd', featureKey: 'FEATURE_SMART_HOLIDAYS' }).catch(() => {});
    return ctx.reply(`⚠️ Xatolik: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
  }
}

async function cmdDelHoliday(ctx) {
  const raw = (ctx.message?.text || '').trim();
  const idStr = raw.replace(/^\/del_holiday(?:@\w+)?\s*/i, '').trim();
  const id = Number(idStr);
  if (!id) {
    return ctx.reply('⚠️ <b>Foydalanish:</b> <code>/del_holiday &lt;ID&gt;</code>', { parse_mode: 'HTML' });
  }
  const ok = await holidayService.deleteCustomHoliday(id);
  if (ok) {
    return ctx.reply(`✅ #${id} raqamli maxsus kun o‘chirildi.`);
  }
  return ctx.reply(`❌ #${id} raqamli yozuv topilmadi.`);
}

// ── Student Holiday Calendar Viewer ──────────────────────────────────────────

async function cmdStudentHolidays(ctx) {
  await safeAnswerCb(ctx);
  try {
    const enabled = await featureFlagService.isFeatureEnabled(
      'FEATURE_SMART_HOLIDAYS',
      ctx.from?.id,
      { chatId: ctx.chat?.id, isGroup: ctx.chat?.type !== 'private' }
    );
    if (!enabled) {
      const msg = '⏳ Bayramlar taqvimi tez orada barcha talabalar uchun ochiladi!';
      if (ctx.callbackQuery) return safeEdit(ctx, msg);
      return ctx.reply(msg);
    }

    const todayIso = holidayService.toTashkentIsoDate();
    const todayStatus = await holidayService.getDateStatus(todayIso);
    const upcoming = await holidayService.getUpcomingHolidays(todayIso, 5);
    const nextStudy = holidayService.getNextStudyDay(todayIso);

    const lines = [
      '🎉 <b>BAYRAMLAR VA TA’TIL TAQVIMI</b>',
      '━━━━━━━━━━━━━━━━━━━━',
      `📅 <b>Bugun:</b> ${escapeHtml(holidayService.formatUzbekDate(todayIso))}`,
    ];

    if (todayStatus.isDayOff && !todayStatus.isSunday && todayStatus.entry) {
      lines.push(`📌 <b>Bugungi holat:</b> ${escapeHtml(todayStatus.entry.emoji)} <b>${escapeHtml(todayStatus.entry.title)}</b> (Dam olish kuni)`);
    } else if (todayStatus.isSunday) {
      lines.push('📌 <b>Bugungi holat:</b> 🛌 Yakshanba — dam olish kuni');
    } else {
      lines.push('📌 <b>Bugungi holat:</b> 📚 O‘qish kuni');
    }

    if (todayStatus.isDayOff && nextStudy) {
      lines.push(`📖 <b>Keyingi o‘qish kuni:</b> ${escapeHtml(nextStudy.formattedDate)}`);
    }

    lines.push('', '🗓 <b>Yaqinlashayotgan dam olish kunlari:</b>');
    if (upcoming.length === 0) {
      lines.push('• Yaqin orada dam olish kunlari topilmadi.');
    } else {
      for (const u of upcoming) {
        const when = u.daysAway === 0 ? 'Bugun' : (u.daysAway === 1 ? 'Ertaga' : `${u.daysAway} kundan so‘ng`);
        lines.push(`• <code>${u.dateIso}</code> (${when}) — ${escapeHtml(u.status.entry?.emoji || '🎉')} ${escapeHtml(u.status.entry?.title || '')}`);
      }
    }

    const kb = Markup.inlineKeyboard([
      [
        Markup.button.callback('📅 2026 Taqvim', 'holidays_calendar_2026'),
        Markup.button.callback('📅 2027 Taqvim', 'holidays_calendar_2027'),
      ],
      [
        Markup.button.callback('🎓 Jadval Markazi', 'schedule_menu'),
        Markup.button.callback('🏠 Asosiy Menyu', 'back_to_main'),
      ],
    ]);

    const msg = lines.join('\n');
    if (ctx.callbackQuery) {
      await safeEdit(ctx, msg, { parse_mode: 'HTML', ...kb });
    } else {
      await ctx.reply(msg, { parse_mode: 'HTML', ...kb });
    }
  } catch (err) {
    logger.error('cmdStudentHolidays error', { error: err.message });
    errorReporter.report(err, { source: 'holidayAdminHandler.student', featureKey: 'FEATURE_SMART_HOLIDAYS' }).catch(() => {});
  }
}

function register(bot) {
  // Admin Commands
  bot.command('holidays', adminGuard(renderAdminHolidaysDashboard));
  bot.command('tatil', adminGuard((ctx) => handleQuickHolidayCommand(ctx, 'admin_vacation')));
  bot.command('add_holiday', adminGuard((ctx) => handleQuickHolidayCommand(ctx, 'admin_holiday')));
  bot.command('del_holiday', adminGuard(cmdDelHoliday));

  // Admin Callbacks
  bot.action('admin_holidays_dash', adminGuard(renderAdminHolidaysDashboard));
  bot.action('adm_hol_add_vac', adminGuard((ctx) => startHolidayWizard(ctx, 'admin_vacation')));
  bot.action('adm_hol_add_hol', adminGuard((ctx) => startHolidayWizard(ctx, 'admin_holiday')));
  bot.action('adm_hol_add_work', adminGuard((ctx) => startHolidayWizard(ctx, 'override_workday')));
  bot.action('adm_hol_skip_greet', adminGuard((ctx) => saveDraftHoliday(ctx, null, 'first_day')));
  bot.action('adm_hol_custom_list', adminGuard((ctx) => cbAdminCustomList(ctx, 0)));
  bot.action(/^adm_hol_custom_list_p_(\d+)$/, adminGuard((ctx) => cbAdminCustomList(ctx, parseInt(ctx.match[1], 10))));
  bot.action('adm_hol_year_2026', adminGuard((ctx) => renderYearCalendar(ctx, 2026, true)));
  bot.action('adm_hol_year_2027', adminGuard((ctx) => renderYearCalendar(ctx, 2027, true)));
  bot.action('adm_hol_preview', adminGuard(cbAdminPreviewGreeting));

  bot.action(/^adm_hol_tog_(\d+)$/, adminGuard(async (ctx) => {
    const id = Number(ctx.match[1]);
    await holidayService.toggleCustomHoliday(id);
    const { recordAdminAction } = require('../services/adminAuditService');
    await recordAdminAction({
      actorId: ctx.from?.id,
      actorName: ctx.from?.username || ctx.from?.first_name,
      action: 'admin_holiday_toggle',
      target: String(id),
      authMethod: 'telegram_bot',
    });
    return cbAdminCustomList(ctx);
  }));

  bot.action(/^adm_hol_del_(\d+)$/, adminGuard(async (ctx) => {
    const id = Number(ctx.match[1]);
    await holidayService.deleteCustomHoliday(id);
    const { recordAdminAction } = require('../services/adminAuditService');
    await recordAdminAction({
      actorId: ctx.from?.id,
      actorName: ctx.from?.username || ctx.from?.first_name,
      action: 'admin_holiday_delete',
      target: String(id),
      authMethod: 'telegram_bot',
    });
    return cbAdminCustomList(ctx);
  }));

  // Student Commands & Callbacks
  bot.command('bayramlar', cmdStudentHolidays);
  bot.action('holidays_student_menu', cmdStudentHolidays);
  bot.action('holidays_calendar_2026', (ctx) => renderYearCalendar(ctx, 2026, false));
  bot.action('holidays_calendar_2027', (ctx) => renderYearCalendar(ctx, 2027, false));
}

module.exports = {
  register,
  renderAdminHolidaysDashboard,
  onHolidayAddInput,
  onHolidayGreetingInput,
  handleQuickHolidayCommand,
  cmdDelHoliday,
  cmdStudentHolidays,
  renderYearCalendar,
};
