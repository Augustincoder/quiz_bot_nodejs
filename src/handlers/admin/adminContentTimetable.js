'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Markup } = require('telegraf');
const { SUBJECTS } = require('../../config/config');
const dbService = require('../../services/dbService');
const logger = require('../../core/logger');
const timetableCdnService = require('../../services/timetableCdnService');
const edupageService = require('../../services/edupageService');
const {
  States,
  setState,
  clearState,
  updateData,
  getData,
  safeEdit,
  progressBar,
  parseSuffix,
  parseDocxQuestions,
  parseTextQuestions,
  escapeHtml,
  isAdmin,
  downloadFile,
} = require('../../core/utils');
const { MAX_DOCX_SIZE, MAX_TIMETABLE_DOC_SIZE, cacheInvalidate } = require('./adminShared');

// ============================================
// 📅 TIMETABLE SYNCHRONIZATION & EDUPAGE ENGINE
// ============================================

async function cmdRefreshAllTimetable(ctx) {
  if (!isAdmin(ctx.from.id)) {
    return ctx.reply('⛔ <b>Bu buyruq faqat bot adminlari uchun!</b>', { parse_mode: 'HTML' });
  }

  const currentStatus = timetableCdnService.getWorkerStatus();
  if (currentStatus.isRunning) {
    const elapsedSec = Math.floor((Date.now() - (currentStatus.startTime || Date.now())) / 1000);
    const percent = currentStatus.total > 0 ? ((currentStatus.processed / currentStatus.total) * 100).toFixed(1) : '0';
    return ctx.reply(
      `⚠️ <b>Sinxronizatsiya jarayoni allaqachon bormoqda!</b>\n\n` +
      `📊 <b>Jarayon:</b> ${currentStatus.processed}/${currentStatus.total} (${percent}%)\n` +
      `🆕 <b>Yangilandi:</b> ${currentStatus.generated} ta\n` +
      `⏭️ <b>O'zgarishsiz:</b> ${currentStatus.skipped} ta\n` +
      `❌ <b>Xatolar:</b> ${currentStatus.failed} ta\n` +
      `🎯 <b>Joriy guruh:</b> <code>${escapeHtml(currentStatus.currentGroup || 'N/A')}</code> [${currentStatus.currentTheme || 'N/A'}]\n` +
      `⏱️ <b>Vaqt:</b> ${elapsedSec}s\n\n` +
      `🛑 To'xtatish uchun: /stop_refresh_timetable`,
      { parse_mode: 'HTML' }
    );
  }

  let statusMsg = null;
  try {
    statusMsg = await ctx.reply(
      `🔄 <b>Jadvallarni EduPage bilan solishtirish va yangilash boshlanmoqda...</b>\n\n` +
      `⏳ <i>EduPage serverlaridan eng so'nggi ma'lumotlar yuklanmoqda...</i>`,
      { parse_mode: 'HTML' }
    );
  } catch (replyErr) {
    logger.error('cmdRefreshAllTimetable cannot send initial statusMsg', replyErr);
    return;
  }

  try {
    await edupageService.getIndexedDatabase(true);

    const result = await timetableCdnService.prewarmAllTimetables(ctx.telegram, {
      delayMs: 1200,
      activeOnly: false,
    });

    if (result.status !== 'started') {
      if (statusMsg?.message_id) {
        return ctx.telegram.editMessageText(
          ctx.chat.id,
          statusMsg.message_id,
          undefined,
          `❌ <b>Xatolik:</b> Worker ishga tushmadi (${result.status}).`,
          { parse_mode: 'HTML' }
        ).catch(() => {});
      }
      return;
    }

    let lastEditTime = Date.now();
    const monitorStartTime = Date.now();
    const MAX_MONITOR_DURATION_MS = 15 * 60 * 1000;

    const interval = setInterval(async () => {
      try {
        if (Date.now() - monitorStartTime > MAX_MONITOR_DURATION_MS) {
          clearInterval(interval);
          logger.warn('cmdRefreshAllTimetable monitoring reached 15m safety ceiling; timer cleared.');
          return;
        }

        const st = timetableCdnService.getWorkerStatus();
        if (!st.isRunning) {
          clearInterval(interval);
          const durationSec = Math.floor((Date.now() - (st.startTime || Date.now())) / 1000);
          const min = Math.floor(durationSec / 60);
          const sec = durationSec % 60;
          const timeStr = min > 0 ? `${min}m ${sec}s` : `${sec}s`;

          if (statusMsg?.message_id) {
            await ctx.telegram.editMessageText(
              ctx.chat.id,
              statusMsg.message_id,
              undefined,
              `🎉 <b>EduPage jadvallari to'liq sinxronlashtirildi!</b>\n\n` +
              `✅ <b>Jami tekshirildi:</b> ${st.processed} ta\n` +
              `🆕 <b>Yangi yangilandi:</b> ${st.generated} ta guruh jadvali\n` +
              `⏭️ <b>O'zgarishsiz (bazadan):</b> ${st.skipped} ta\n` +
              `❌ <b>Xatoliklar:</b> ${st.failed} ta\n` +
              `⏱️ <b>Umumiy ketgan vaqt:</b> ${timeStr}\n\n` +
              `⚡ <i>Barcha talabalar eng so'nggi jadvalni darhol ko'rishlari mumkin.</i>`,
              { parse_mode: 'HTML' }
            ).catch(() => {});
          }
          return;
        }

        if (Date.now() - lastEditTime >= 4000) {
          lastEditTime = Date.now();
          const percent = st.total > 0 ? ((st.processed / st.total) * 100).toFixed(1) : '0';
          const elapsed = Math.floor((Date.now() - (st.startTime || Date.now())) / 1000);

          if (statusMsg?.message_id) {
            await ctx.telegram.editMessageText(
              ctx.chat.id,
              statusMsg.message_id,
              undefined,
              `🔄 <b>EduPage bilan to'liq solishtirish davom etmoqda...</b>\n\n` +
              `📊 <b>Jarayon:</b> ${st.processed}/${st.total} (${percent}%)\n` +
              `🆕 <b>Yangilandi:</b> ${st.generated} ta\n` +
              `⏭️ <b>O'zgarishsiz:</b> ${st.skipped} ta\n` +
              `❌ <b>Xatolar:</b> ${st.failed} ta\n` +
              `🎯 <b>Hozirgi guruh:</b> <code>${escapeHtml(st.currentGroup || '...')}</code> [${st.currentTheme || ''}]\n` +
              `⏱️ <b>O'tgan vaqt:</b> ${elapsed}s\n\n` +
              `🛑 To'xtatish uchun: /stop_refresh_timetable`,
              { parse_mode: 'HTML' }
            ).catch(() => {});
          }
        }
      } catch (intervalErr) {
        logger.error('cmdRefreshAllTimetable interval error', intervalErr);
      }
    }, 2000);
    interval.unref();
  } catch (err) {
    logger.error('cmdRefreshAllTimetable', err);
    if (statusMsg?.message_id) {
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        undefined,
        `❌ <b>Sinxronizatsiyada xatolik yuz berdi:</b> ${escapeHtml(err.message)}`,
        { parse_mode: 'HTML' }
      ).catch(() => {});
    }
  }
}

async function cmdStopRefreshTimetable(ctx) {
  if (!isAdmin(ctx.from.id)) {
    return ctx.reply('⛔ <b>Bu buyruq faqat bot adminlari uchun!</b>', { parse_mode: 'HTML' });
  }

  const stopped = timetableCdnService.stopPrewarmWorker();
  if (stopped) {
    return ctx.reply('🛑 <b>Jadvallarni sinxronizatsiya qilish jarayoni to\'xtatildi!</b>', { parse_mode: 'HTML' });
  }
  return ctx.reply('ℹ️ Ayni vaqtda hech qanday sinxronizatsiya jarayoni ishlamayapti.', { parse_mode: 'HTML' });
}

async function cbAdminSyncTimetables(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  return cmdRefreshAllTimetable(ctx);
}

// ============================================
// ➕ OFFICIAL TEST CREATION
// ============================================

function adminControlsKb() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('📝 Matn', 'adm_switch_text'),
      Markup.button.callback('📄 Word', 'adm_switch_docx'),
    ],
    [
      Markup.button.callback('👁 Ko\'rib chiqish', 'adm_preview'),
      Markup.button.callback('✅ Saqlash', 'adm_finish'),
    ],
    [
      Markup.button.callback('🗑 Tozalash', 'adm_reset'),
      Markup.button.callback('❌ Bekor qilish', 'admin_cancel'),
    ],
  ]);
}

async function adminPrompt(ctx, fmt, total, edit = false) {
  const fmtLabel = fmt === 'text' ? '📝 Matn' : '📄 Word (.docx)';
  const bar = progressBar(Math.min(total, 30), 30);

  const hint = fmt === 'text'
    ? (
      `📝 <b>Matn formatida yuboring:</b>\n\n` +
      `Savol?\n` +
      `A) variant\nB) variant\nC) variant\nD) variant\n` +
      `# A (yoki to'g'ri variant oldiga # qo'ying: #A) variant)`
    )
    : `📄 <b>Word (.docx) fayl yuboring</b>`;

  const text =
    `➕ <b>TEST QO'SHISH</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📌 Format: ${fmtLabel}\n` +
    `📊 Yig'ilgan: <b>${total} ta savol</b>\n` +
    `${bar}\n\n${hint}`;

  const msgOpts = { parse_mode: 'HTML', ...adminControlsKb() };
  return edit ? safeEdit(ctx, text, msgOpts) : ctx.reply(text, msgOpts);
}

async function cbAdminAddTest(ctx) {
  await ctx.answerCbQuery().catch(() => {});

  const buttons = [
    ...Object.entries(SUBJECTS).map(([k, v]) => [
      Markup.button.callback(v, `adm_subj_${k}`),
    ]),
    [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
  ];

  await safeEdit(
    ctx,
    `📂 <b>TEST QO'SHISH</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📚 <b>Fanni tanlang:</b>`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard(buttons) }
  );
  setState(ctx, States.ADM_CREATE_SUBJECT);
}

async function cbAdmSubj(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const subj = parseSuffix(ctx.callbackQuery.data, 'adm_subj_');

  if (!SUBJECTS[subj]) {
    return ctx.answerCbQuery('❌ Noto\'g\'ri fan', { show_alert: true });
  }

  await updateData(ctx, { subject: subj });
  setState(ctx, States.ADM_CREATE_TEST_ID);

  await safeEdit(
    ctx,
    `✅ Fan: <b>${escapeHtml(SUBJECTS[subj])}</b>\n\n` +
    `🔢 <b>Blok raqamini kiriting:</b>\n\n` +
    `<i>Masalan: 1, 2, 15, 30...</i>`,
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'admin_cancel')]]),
    }
  );
}

async function onAdmTestId(ctx) {
  const text = (ctx.message.text || '').trim();
  if (!/^\d+$/.test(text) || parseInt(text, 10) < 1) {
    return ctx.reply(
      '⚠️ <b>Noto\'g\'ri format!</b>\n\nFaqat musbat raqam kiriting.',
      { parse_mode: 'HTML' }
    );
  }

  await updateData(ctx, { test_id: parseInt(text, 10) });
  setState(ctx, States.ADM_CREATE_FORMAT);

  await ctx.reply(
    `✅ Blok raqami: <b>${text}</b>\n\n` +
    `📄 <b>Savol formatini tanlang:</b>`,
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('📝 Matn (ketma-ket yozish)', 'adm_fmt_text')],
        [Markup.button.callback('📄 Word fayl (.docx)', 'adm_fmt_docx')],
        [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
      ]),
    }
  );
}

async function cbAdmFmt(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const fmt = parseSuffix(ctx.callbackQuery.data, 'adm_fmt_');
  if (!['text', 'docx'].includes(fmt)) {
    return ctx.answerCbQuery('❌ Noto\'g\'ri format', { show_alert: true });
  }

  await updateData(ctx, { format: fmt, questions: [] });
  setState(ctx, States.ADM_CREATE_CONTENT);
  await adminPrompt(ctx, fmt, 0, true);
}

async function cbAdmSwitchFmt(ctx) {
  await ctx.answerCbQuery('Format o\'zgartirilmoqda...').catch(() => {});
  const fmt = parseSuffix(ctx.callbackQuery.data, 'adm_switch_');
  if (!['text', 'docx'].includes(fmt)) return;

  const data = await getData(ctx);
  await updateData(ctx, { format: fmt });
  await adminPrompt(ctx, fmt, (data.questions || []).length, true);
}

async function cbAdmPreview(ctx) {
  const data = await getData(ctx);
  const questions = data.questions || [];
  if (!questions.length) {
    return ctx.answerCbQuery('❌ Hali savol yo\'q!', { show_alert: true }).catch(() => {});
  }

  await ctx.answerCbQuery().catch(() => {});
  const lines = questions.slice(0, 10).map((q, i) =>
    `<b>${i + 1}.</b> ${escapeHtml(q.question)}\n` +
    `   ✅ ${escapeHtml(q.options?.[q.correct_index] ?? '?')}`
  );

  let previewText =
    `👁 <b>PREVIEW</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📊 Jami: <b>${questions.length} ta savol</b>\n\n` +
    lines.join('\n\n');

  if (questions.length > 10) {
    previewText += `\n\n<i>... va yana ${questions.length - 10} ta savol</i>`;
  }
  if (previewText.length > 4000) {
    previewText = previewText.slice(0, 3900) + '\n\n<i>...</i>';
  }

  await ctx.reply(previewText, { parse_mode: 'HTML' });
}

async function cbAdmReset(ctx) {
  await ctx.answerCbQuery('🗑 Tozalanmoqda...').catch(() => {});
  const data = await getData(ctx);
  await updateData(ctx, { questions: [] });
  await adminPrompt(ctx, data.format || 'text', 0, true);
}

async function onAdmTextContent(ctx) {
  const data = await getData(ctx);
  if (data.format !== 'text') {
    return ctx.reply(
      '⚠️ Word formati tanlangan. "📝 Matn" tugmasini bosing.',
      { parse_mode: 'HTML' }
    );
  }

  const parsed = parseTextQuestions(ctx.message.text);
  const newQs = parsed.valid || [];
  if (!newQs.length) {
    return ctx.reply(
      '⚠️ <b>Savol topilmadi!</b>\n\n' +
      '<code>Savol?\nA) ...\nB) ...\nC) ...\nD) ...\n# A</code>',
      { parse_mode: 'HTML' }
    );
  }

  const questions = [...(data.questions || []), ...newQs];
  await updateData(ctx, { questions });

  await ctx.reply(
    `✅ <b>Qo\'shildi: ${newQs.length} ta</b> | Jami: <b>${questions.length} ta</b>`,
    { parse_mode: 'HTML' }
  );
  await adminPrompt(ctx, 'text', questions.length);
}

async function onAdmDocxContent(ctx) {
  const data = await getData(ctx);
  if (data.format !== 'docx') {
    return ctx.reply('⚠️ Matn formati tanlangan. "📄 Word" tugmasini bosing.', {
      parse_mode: 'HTML',
    });
  }

  const doc = ctx.message?.document;
  if (!doc || !doc.file_name?.endsWith('.docx')) {
    return ctx.reply(
      '⚠️ <b>Fayl formati noto\'g\'ri!</b>\n\nFaqat <code>.docx</code> qabul qilinadi.',
      { parse_mode: 'HTML' }
    );
  }

  if (doc.file_size && doc.file_size > MAX_DOCX_SIZE) {
    return ctx.reply(
      `⚠️ Fayl juda katta (max ${MAX_DOCX_SIZE / 1024 / 1024}MB).`,
      { parse_mode: 'HTML' }
    );
  }

  const status = await ctx.reply('⏳ Fayl o\'qilmoqda...');
  const filePath = path.join(os.tmpdir(), `adm_${ctx.from.id}_${Date.now()}_${Math.random().toString(36).slice(2)}.docx`);

  try {
    const link = await ctx.telegram.getFileLink(doc.file_id);
    await downloadFile(link.href, filePath);

    const parsed = await parseDocxQuestions(filePath);
    const newQs = parsed.valid || [];
    if (!newQs.length) {
      await ctx.telegram.editMessageText(
        ctx.chat.id, status.message_id, undefined,
        '❌ <b>Fayldan savol topilmadi!</b>\n\n<i>Fayl formatini tekshiring</i>',
        { parse_mode: 'HTML' }
      );
      return;
    }

    const questions = [...(data.questions || []), ...newQs];
    await updateData(ctx, { questions });

    await ctx.telegram.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
    await ctx.reply(
      `✅ <b>Qo\'shildi: ${newQs.length} ta</b> | Jami: <b>${questions.length} ta</b>`,
      { parse_mode: 'HTML' }
    );
    await adminPrompt(ctx, 'docx', questions.length);
  } catch (err) {
    logger.error('onAdmDocxContent', err);
    await ctx.telegram.editMessageText(
      ctx.chat.id, status.message_id, undefined,
      `❌ <b>Xatolik:</b> ${escapeHtml(err.message)}`,
      { parse_mode: 'HTML' }
    ).catch(() => {});
  } finally {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (cleanupErr) {
      logger.warn('onAdmDocxContent:cleanup', cleanupErr);
    }
  }
}

async function cbAdmFinish(ctx) {
  const data = await getData(ctx);
  const questions = data.questions || [];
  if (!questions.length) {
    return ctx.answerCbQuery('⚠️ Savol yo\'q!', { show_alert: true }).catch(() => {});
  }
  if (!data.subject || !data.test_id) {
    return ctx.answerCbQuery('⚠️ Fan yoki blok raqami tanlanmagan!', { show_alert: true });
  }

  await ctx.answerCbQuery('💾 Saqlanmoqda...').catch(() => {});
  const saving = await ctx.reply('⏳ Saqlanmoqda...');

  try {
    const success = await dbService.saveOfficialTest(data.subject, data.test_id, questions);
    if (!success) {
      await ctx.telegram.editMessageText(
        ctx.chat.id, saving.message_id, undefined,
        '❌ Saqlashda muammo yuz berdi. Qayta urinib ko\'ring.',
        { parse_mode: 'HTML' }
      );
      return;
    }

    clearState(ctx);
    cacheInvalidate('admin:dashboard');
    logger.info('admin:test_created', {
      subject: data.subject,
      testId: data.test_id,
      count: questions.length,
    });

    await ctx.telegram.editMessageText(
      ctx.chat.id, saving.message_id, undefined,
      `✅ <b>TEST SAQLANDI!</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `📚 Fan: <b>${escapeHtml(SUBJECTS[data.subject] || data.subject)}</b>\n` +
      `🔖 Blok: <b>${data.test_id}</b>\n` +
      `📊 Savollar: <b>${questions.length} ta</b>\n\n` +
      `<i>Test foydalanuvchilar uchun tayyor!</i>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Dashboard', 'admin_panel_main')]]),
      }
    );
  } catch (err) {
    logger.error('cbAdmFinish', err);
    await ctx.telegram.editMessageText(
      ctx.chat.id, saving.message_id, undefined,
      '❌ Xatolik yuz berdi.'
    ).catch(() => {});
  }
}

// ============================================
// 🌐 EDUPAGE DIAGNOSTICS & EMERGENCY UPLOAD
// ============================================

async function cmdEduPageStatus(ctx) {
  try {
    const status = edupageService.getEduPageDiagnosticStatus();
    const stateEmoji = status.circuitBreakerState === 'CLOSED' ? '🟢' : (status.circuitBreakerState === 'HALF_OPEN' ? '🟡' : '🔴');
    const transportEmoji = status.activeTransport === 'direct' ? '🌐 Direct (To\'g\'ridan-to\'g\'ri)' : (status.activeTransport === 'proxy' ? '🛡️ Proxy (Proksi orqali)' : '🪞 Mirror (Cloudflare Worker)');

    const msg =
      `📊 <b>EduPage Tizim Holati & Diagnostika</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `• <b>Circuit Breaker:</b> ${stateEmoji} <code>${status.circuitBreakerState}</code>\n` +
      `• <b>Ketma-ket xatoliklar:</b> <code>${status.consecutiveFailures}</code>\n` +
      (status.nextCircuitRetryInSec > 0 ? `• <b>Keyingi sinovgacha:</b> <code>${status.nextCircuitRetryInSec}s</code>\n` : '') +
      `• <b>Faol kanal:</b> ${transportEmoji}\n` +
      `• <b>Proksi sozlangan:</b> ${status.proxyConfigured ? '✅ Ha' : '❌ Yo\'q'}\n` +
      `• <b>Maxsus URL / Mirror:</b> ${status.customBaseUrlConfigured ? '✅ Ha' : '❌ Yo\'q'}\n` +
      `• <b>Sessiya Cookie:</b> ${status.sessionCookieActive ? '✅ Faol' : '⏳ Yangilanmoqda'}\n` +
      `• <b>Joriy versiya (default_num):</b> <code>${status.cachedDefaultNum}</code>\n` +
      `• <b>Xotiradagi guruhlar (L1 RAM):</b> <code>${status.l1ClassesCount} ta</code>\n` +
      `• <b>Kesh holati:</b> ${status.l1IsFallback ? '⚠️ Offline Kesh (Fallback)' : '✅ Jonli Tarmoq (Live)'}\n` +
      (status.lastCacheTimeAgoSec !== null ? `• <b>So\'nggi yangilanish:</b> <code>${status.lastCacheTimeAgoSec}s avval</code>\n` : '') +
      `\n<i>Sinash: /edupage_test\nJadval yuklash: /upload_timetable\nSinxronlash: /sync_timetables</i>`;

    await ctx.reply(msg, { parse_mode: 'HTML' });
  } catch (err) {
    logger.error('cmdEduPageStatus error:', err);
    await ctx.reply(`❌ Xatolik: ${err.message}`);
  }
}

async function cmdEduPageTest(ctx) {
  const statusMsg = await ctx.reply('⏳ <b>EduPage barcha ulanish kanallari (Direct, Proxy, Mirror) tekshirilmoqda...</b>', { parse_mode: 'HTML' });
  try {
    const results = await edupageService.testTransports();
    let text = `🧪 <b>EduPage Tarmoq Sinovi Natijalari:</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n`;

    if (results.direct) {
      const d = results.direct;
      text += `• <b>Direct (To\'g\'ridan-to\'g\'ri):</b> ${d.ok ? `🟢 Muvaffaqiyatli (${d.latencyMs}ms, defNum: ${d.defaultNum})` : `🔴 Xato (${d.latencyMs}ms): <code>${d.error}</code>`}\n`;
    }
    if (results.proxy) {
      const p = results.proxy;
      text += `• <b>Proxy (Proksi orqali):</b> ${p.ok ? `🟢 Muvaffaqiyatli (${p.latencyMs}ms, defNum: ${p.defaultNum})` : `🔴 Xato (${p.latencyMs}ms): <code>${p.error}</code>`}\n`;
    } else {
      text += `• <b>Proxy:</b> ⚪ Sozlanmagan (EDUPAGE_PROXY_URL yo\'q)\n`;
    }
    if (results.mirror) {
      const m = results.mirror;
      text += `• <b>Mirror (Cloudflare Worker):</b> ${m.ok ? `🟢 Muvaffaqiyatli (${m.latencyMs}ms, defNum: ${m.defaultNum})` : `🔴 Xato (${m.latencyMs}ms): <code>${m.error}</code>`}\n`;
    } else {
      text += `• <b>Mirror:</b> ⚪ Sozlanmagan (EDUPAGE_BASE_URL yo\'q)\n`;
    }

    await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, text, { parse_mode: 'HTML' });
  } catch (err) {
    logger.error('cmdEduPageTest error:', err);
    await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, `❌ Sinovda xatolik: ${err.message}`);
  }
}

async function cmdUploadTimetable(ctx) {
  const doc = ctx.message?.document || ctx.message?.reply_to_message?.document;
  if (doc) {
    return handleTimetableDocumentIngest(ctx, doc);
  }

  setState(ctx, States.ADM_WAITING_TIMETABLE_UPLOAD);
  const helpText =
    `📥 <b>Dars jadvalini to\'g\'ridan-to\'g\'ri yuklash (Favqulodda Yangilash)</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `Agar universitet serveri EduPage tarmog\'ini bloklagan bo\'lsa yoki bot <i>timed out</i> berayotgan bo\'lsa:\n\n` +
    `1. Kompyuter yoki brauzerdan olingan <code>timetable_cache.json</code> faylini ushbu chatga <b>fayl (Document)</b> sifatida yuboring.\n` +
    `2. Yoki JSON matnini to\'g\'ridan-to\'g\'ri yuboring.\n\n` +
    `Tizim darhol xotirani (L1 RAM) va diskni (L3) yangilaydi, Circuit Breaker holatini 🟢 CLOSED ga qaytaradi va barcha guruhlardagi o\'zgarishlarni tekshirib talabalarga xabar beradi.\n\n` +
    `<i>Bekor qilish uchun: /cancel</i>`;

  await ctx.reply(helpText, {
    parse_mode: 'HTML',
    ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'admin_cancel')]]),
  });
}

async function handleTimetableDocumentIngest(ctx, doc) {
  if (doc?.file_size && doc.file_size > MAX_TIMETABLE_DOC_SIZE) {
    return ctx.reply('⚠️ <b>Fayl juda katta!</b> Jadval fayli maksimal 15 MB bo\'lishi mumkin.', { parse_mode: 'HTML' });
  }

  const statusMsg = await ctx.reply('⏳ <b>Jadval fayli yuklab olinmoqda va bazaga kiritilmoqda...</b>', { parse_mode: 'HTML' });
  const tempPath = path.join(os.tmpdir(), `tt_ingest_${ctx.from?.id || 'adm'}_${Date.now()}.json`);
  try {
    const fileLink = await ctx.telegram.getFileLink(doc.file_id);
    await downloadFile(fileLink.href, tempPath, 20_000, MAX_TIMETABLE_DOC_SIZE);

    const rawBuf = await fs.promises.readFile(tempPath);
    const result = await edupageService.manuallyIngestTimetable(rawBuf, `telegram_admin:${ctx.from.id}`);
    clearState(ctx);

    const scheduleWatcher = require('../../services/scheduleWatcherService');
    scheduleWatcher.checkScheduleChanges(true).catch(e => {
      logger.warn('Post-ingest scheduleWatcher check error:', { error: e.message });
    });

    const replyText =
      `✅ <b>Dars jadvali muvaffaqiyatli qabul qilindi va yangilandi!</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `• <b>Guruhlar soni:</b> <code>${result.classesCount} ta</code>\n` +
      `• <b>Darslar soni:</b> <code>${result.lessonsCount} ta</code>\n` +
      `• <b>Versiya (default_num):</b> <code>${result.defaultNum}</code>\n` +
      `• <b>Circuit Breaker:</b> 🟢 RESET TO CLOSED\n\n` +
      `<i>Barcha guruhlar dars jadvali tekshirilmoqda va o\'zgarishlar fon rejimida talabalarga yuboriladi.</i>`;

    await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, replyText, { parse_mode: 'HTML' });
  } catch (err) {
    logger.error('handleTimetableDocumentIngest error:', err);
    await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, `❌ <b>Jadvalni yuklashda xatolik:</b>\n<code>${escapeHtml(err.message)}</code>`, { parse_mode: 'HTML' });
  } finally {
    fs.promises.unlink(tempPath).catch(() => {});
  }
}

async function onTimetableUploadMessage(ctx) {
  if (ctx.message?.text === '/cancel' || ctx.message?.text === '❌ Bekor qilish') {
    clearState(ctx);
    return ctx.reply('❌ <b>Jadval yuklash bekor qilindi.</b>', { parse_mode: 'HTML' });
  }

  const doc = ctx.message?.document;
  if (doc) {
    return handleTimetableDocumentIngest(ctx, doc);
  }

  const text = ctx.message?.text;
  if (text && text.trim().startsWith('{') && text.trim().endsWith('}')) {
    const statusMsg = await ctx.reply('⏳ <b>JSON matni tekshirilmoqda...</b>', { parse_mode: 'HTML' });
    try {
      const parsed = JSON.parse(text);
      const result = await edupageService.manuallyIngestTimetable(parsed, `telegram_admin_text:${ctx.from.id}`);
      clearState(ctx);

      const scheduleWatcher = require('../../services/scheduleWatcherService');
      scheduleWatcher.checkScheduleChanges(true).catch(() => {});

      return ctx.telegram.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        undefined,
        `✅ <b>Jadval matndan muvaffaqiyatli yangilandi!</b>\n\n• Guruhlar: <code>${result.classesCount} ta</code>\n• Versiya: <code>${result.defaultNum}</code>\n• Circuit Breaker: 🟢 CLOSED`,
        { parse_mode: 'HTML' }
      );
    } catch (e) {
      return ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, `❌ JSON xatosi: ${e.message}`, { parse_mode: 'HTML' });
    }
  }

  return ctx.reply('⚠️ Iltimos, <code>timetable_cache.json</code> faylini yuboring yoki /cancel bosing.', { parse_mode: 'HTML' });
}

module.exports = {
  cmdRefreshAllTimetable,
  cmdStopRefreshTimetable,
  cbAdminSyncTimetables,
  cbAdminAddTest,
  cbAdmSubj,
  onAdmTestId,
  cbAdmFmt,
  cbAdmSwitchFmt,
  cbAdmPreview,
  cbAdmReset,
  onAdmTextContent,
  onAdmDocxContent,
  cbAdmFinish,
  cmdEduPageStatus,
  cmdEduPageTest,
  cmdUploadTimetable,
  handleTimetableDocumentIngest,
  onTimetableUploadMessage,
};
