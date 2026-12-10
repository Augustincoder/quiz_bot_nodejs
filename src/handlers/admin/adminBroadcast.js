'use strict';

const crypto = require('crypto');
const { Markup } = require('telegraf');
const dbService = require('../../services/dbService');
const logger = require('../../core/logger');
const { States, setState, clearState, updateData, getData, safeEdit, escapeHtml, parseSuffix } = require('../../core/utils');
const { BATCH_SIZE, RATE_LIMIT_MS, isInFlight } = require('./adminShared');
const broadcastProgressService = require('../../services/broadcastProgressService');
const { classifyTelegramBlockError } = require('../../core/telegramResilience');

const broadcastMediaGroupBuffers = new Map();

function clearAdminMediaGroupBuffers(adminId) {
  for (const [mgId, buf] of broadcastMediaGroupBuffers.entries()) {
    if (buf.adminId === adminId) {
      if (buf.timer) clearTimeout(buf.timer);
      broadcastMediaGroupBuffers.delete(mgId);
    }
  }
}

function extractMediaItem(msg) {
  if (msg.photo && msg.photo.length > 0) {
    const photo = msg.photo[msg.photo.length - 1];
    return { type: 'photo', media: photo.file_id };
  } else if (msg.video) {
    return { type: 'video', media: msg.video.file_id };
  } else if (msg.document) {
    return { type: 'document', media: msg.document.file_id };
  } else if (msg.audio) {
    return { type: 'audio', media: msg.audio.file_id };
  }
  return null;
}

function formatAudienceLabel(audience, groupName = null) {
  if (audience === 'with_group') return '🎓 Guruhini belgilaganlar';
  if (audience === 'without_group') return '❓ Guruhini belgilamaganlar';
  if (audience === 'group') return `🏫 ${groupName || 'Tanlangan'} guruhi`;
  return '🌍 Barcha foydalanuvchilar';
}

async function resolveAudienceCount(audience, groupName = null) {
  if (audience === 'group') {
    const list = await dbService.getBroadcastRecipients({ mode: 'group', groupName });
    return list.length;
  }
  const counts = typeof dbService.getBroadcastAudienceCounts === 'function'
    ? await dbService.getBroadcastAudienceCounts()
    : { totalAll: 0, withGroup: 0, withoutGroup: 0 };
  if (audience === 'with_group') return counts.withGroup || 0;
  if (audience === 'without_group') return counts.withoutGroup || 0;
  if (counts.totalAll > 0) return counts.totalAll;
  return dbService.getUserCount();
}

async function showBroadcastComposePrompt(ctx, audience, groupName, count, useEdit = true) {
  await updateData(ctx, {
    broadcast_audience: audience || 'all',
    broadcast_group: groupName || null,
  });
  setState(ctx, States.ADMIN_BROADCAST);

  const label = escapeHtml(formatAudienceLabel(audience, groupName));
  const msgText =
    `📢 <b>OMMAVIY XABAR YUBORISH</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `🎯 Auditoriya: <b>${label}</b>\n` +
    `👥 Qabul qiluvchilar: <b>${count} ta</b>\n\n` +
    `✍️ <b>Xabar matnini yoki mediasini yuboring:</b>\n\n` +
    `📏 <b>Matn limitlari:</b>\n` +
    `• Sof matnli xabar: <b>4,096 ta belgi</b>gacha\n` +
    `• Rasm/video/media ostidagi izoh: <b>1,024 ta belgi</b>gacha\n\n` +
    `<i>💡 HTML formatlash, rasm, video yoki bir nechta rasmli album yuborishingiz mumkin.</i>`;

  const opts = {
    parse_mode: 'HTML',
    ...Markup.inlineKeyboard([
      [Markup.button.callback("🎯 Auditoriyani o'zgartirish", 'admin_broadcast')],
      [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
    ]),
  };

  if (useEdit && ctx.callbackQuery) {
    return safeEdit(ctx, msgText, opts);
  }
  return ctx.reply(msgText, opts);
}

async function processMediaGroupBroadcast(buffer) {
  const { items, caption, ctx } = buffer;
  try {
    const existingData = await getData(ctx);
    const audience = existingData.broadcast_audience || 'all';
    const groupName = existingData.broadcast_group || null;

    await updateData(ctx, {
      broadcast_text: caption || '',
      broadcast_message_id: ctx.message.message_id,
      broadcast_has_media: true,
      broadcast_is_album: true,
      broadcast_media_group: items,
    });
    setState(ctx, States.ADMIN_BROADCAST_CONFIRM);

    const usersCount = await resolveAudienceCount(audience, groupName);
    const audienceLabel = escapeHtml(formatAudienceLabel(audience, groupName));
    const previewGroup = items.map((it, idx) => ({
      type: it.type,
      media: it.media,
      ...(idx === 0 && caption ? { caption, parse_mode: 'HTML' } : {}),
    }));

    try {
      await ctx.telegram.sendMediaGroup(ctx.chat.id, previewGroup);
    } catch (mgErr) {
      logger.warn('Failed to send media group preview to admin', { error: mgErr.message });
    }

    const capLen = caption ? caption.length : 0;
    let previewCaption = '';
    if (caption) {
      const capText = capLen <= 3000
        ? escapeHtml(caption)
        : escapeHtml(caption.slice(0, 3000)) + '\n\n✂️ <i>... (preview uchun qisqartirildi)</i>';
      previewCaption = `\n\n📝 <b>Matn (${capLen} ta belgi):</b>\n${capText}`;
      if (capLen > 1024) {
        previewCaption += `\n\n⚠️ <b>DIQQAT:</b> Album (media group) izohi (caption) ko'pi bilan 1024 ta belgi bo'lishi mumkin!`;
      }
    }

    await ctx.reply(
      `📋 <b>ALBUM XABAR PREVIEW (${items.length} ta media)</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `🎯 Auditoriya: <b>${audienceLabel}</b>\n` +
      `👥 Qabul qiluvchilar: <b>${usersCount} ta</b>\n` +
      `📸 Rasmlar/Medialar soni: <b>${items.length} ta</b>${previewCaption}\n\n` +
      `⚠️ <b>Tanlangan auditoriyaga yuborilsinmi?</b>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ HA, yuborish', 'admin_broadcast_confirm')],
          [
            Markup.button.callback('✏️ Qayta yozish', 'admin_bc_rewrite'),
            Markup.button.callback('🎯 Auditoriya', 'admin_broadcast'),
          ],
          [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
        ]),
      }
    );
  } catch (err) {
    logger.error('processMediaGroupBroadcast error:', err);
    await ctx.reply('❌ Album xabarni tayyorlashda xatolik yuz berdi.');
  }
}

async function cbAdminBroadcast(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  clearAdminMediaGroupBuffers(ctx.from.id);
  clearState(ctx);

  const counts = typeof dbService.getBroadcastAudienceCounts === 'function'
    ? await dbService.getBroadcastAudienceCounts()
    : { totalAll: 0, withGroup: 0, withoutGroup: 0 };
  const totalAll = counts.totalAll > 0 ? counts.totalAll : await dbService.getUserCount();
  const withGroup = counts.withGroup || 0;
  const withoutGroup = counts.withoutGroup || 0;

  await safeEdit(
    ctx,
    `📢 <b>OMMAVIY XABAR YUBORISH</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `🎯 <b>Xabar kimga yuborilsin?</b>\n\n` +
    `• 🌍 Barchaga: <b>${totalAll} ta</b>\n` +
    `• 🎓 Guruhini belgilaganlarga: <b>${withGroup} ta</b>\n` +
    `• ❓ Guruhini belgilamaganlarga: <b>${withoutGroup} ta</b>\n` +
    `• 🏫 Ma'lum bir guruh o'quvchilariga\n\n` +
    `👇 <i>Auditoriyani tanlang:</i>`,
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback(`🌍 Barchaga (${totalAll})`, 'admin_bc_aud_all')],
        [Markup.button.callback(`🎓 Guruhini belgilaganlar (${withGroup})`, 'admin_bc_aud_with_group')],
        [Markup.button.callback(`❓ Guruhini belgilamaganlar (${withoutGroup})`, 'admin_bc_aud_without_group')],
        [Markup.button.callback('🏫 Aniq bir guruhga', 'admin_bc_aud_group')],
        [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
      ]),
    }
  );
}

async function cbAdminBroadcastAudience(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const match = String(ctx.callbackQuery?.data || '').match(/^admin_bc_aud_(all|with_group|without_group|group)$/);
  const audience = match ? match[1] : 'all';

  if (audience === 'group') {
    setState(ctx, States.ADMIN_BROADCAST_GROUP);
    await updateData(ctx, { broadcast_audience: 'group', broadcast_group: null });
    return safeEdit(
      ctx,
      `🏫 <b>GURUHNI TANLANG</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `✍️ Xabar yubormoqchi bo'lgan guruh nomini yozing.\n` +
      `Masalan: <code>BHA-56/24i</code> yoki <code>56i</code>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('⬅️ Orqaga', 'admin_broadcast')],
          [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
        ]),
      }
    );
  }

  const count = await resolveAudienceCount(audience, null);
  return showBroadcastComposePrompt(ctx, audience, null, count, true);
}

async function onBroadcastGroupInput(ctx) {
  const raw = (ctx.message?.text || '').trim();
  if (!raw) {
    return ctx.reply('⚠️ Iltimos, guruh nomini matn ko‘rinishida yuboring (masalan: <code>BHA-56/24i</code>).', {
      parse_mode: 'HTML',
    });
  }

  const edupageService = require('../../services/edupageService');
  const canonical = edupageService.getCanonicalGroupName(raw) || raw;
  const recipients = await dbService.getBroadcastRecipients({ mode: 'group', groupName: canonical });

  if (!recipients || recipients.length === 0) {
    setState(ctx, States.ADMIN_BROADCAST_GROUP);
    return ctx.reply(
      `❌ "<b>${escapeHtml(raw)}</b>" guruhida ro'yxatdan o'tgan foydalanuvchilar topilmadi.\n\n` +
      `✍️ Boshqa guruh nomini yuboring yoki bekor qiling:`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('⬅️ Orqaga', 'admin_broadcast')],
          [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
        ]),
      }
    );
  }

  return showBroadcastComposePrompt(ctx, 'group', canonical, recipients.length, false);
}

async function cbAdminBroadcastRewrite(ctx) {
  await ctx.answerCbQuery().catch(() => {});
  const data = await getData(ctx);
  const audience = data.broadcast_audience || 'all';
  const groupName = data.broadcast_group || null;
  const count = await resolveAudienceCount(audience, groupName);
  return showBroadcastComposePrompt(ctx, audience, groupName, count, true);
}

async function onBroadcastMessage(ctx) {
  if (ctx.message?.media_group_id) {
    const mgId = String(ctx.message.media_group_id);
    const mediaItem = extractMediaItem(ctx.message);
    if (mediaItem) {
      let buffer = broadcastMediaGroupBuffers.get(mgId);
      if (!buffer) {
        buffer = {
          mediaGroupId: mgId,
          items: [],
          caption: ctx.message.caption || '',
          adminId: ctx.from.id,
          ctx,
          timer: null,
        };
        broadcastMediaGroupBuffers.set(mgId, buffer);
      }
      buffer.items.push(mediaItem);
      if (!buffer.caption && ctx.message.caption) {
        buffer.caption = ctx.message.caption;
      }
      if (buffer.timer) clearTimeout(buffer.timer);
      buffer.timer = setTimeout(async () => {
        broadcastMediaGroupBuffers.delete(mgId);
        await processMediaGroupBroadcast(buffer);
      }, 750);
      return;
    }
  }

  const hasMedia = !!(
    ctx.message?.photo ||
    ctx.message?.video ||
    ctx.message?.voice ||
    ctx.message?.document ||
    ctx.message?.audio ||
    ctx.message?.animation ||
    ctx.message?.sticker
  );
  const text = ctx.message?.text || ctx.message?.caption;

  if (!text && !hasMedia) {
    return ctx.reply('⚠️ Iltimos, matn yoki media yuboring.');
  }

  try {
    const existingData = await getData(ctx);
    const audience = existingData.broadcast_audience || 'all';
    const groupName = existingData.broadcast_group || null;

    await updateData(ctx, {
      broadcast_text: text || '',
      broadcast_message_id: ctx.message.message_id,
      broadcast_has_media: hasMedia,
      broadcast_is_album: false,
      broadcast_media_group: null,
    });
    setState(ctx, States.ADMIN_BROADCAST_CONFIRM);

    const usersCount = await resolveAudienceCount(audience, groupName);
    const audienceLabel = escapeHtml(formatAudienceLabel(audience, groupName));
    const textLen = text ? text.length : 0;
    let previewText = '<i>[Media xabar]</i>';
    let lengthNotice = '';

    if (text) {
      if (textLen <= 3500) {
        previewText = escapeHtml(text);
      } else {
        previewText = escapeHtml(text.slice(0, 3500)) + '\n\n✂️ <i>... (preview uchun qisqartirildi, foydalanuvchilarga to‘liq yuboriladi)</i>';
      }
      lengthNotice = `📊 Xabar uzunligi: <b>${textLen} ta belgi</b> (Maksimal: ${hasMedia ? '1024' : '4096'} ta)\n`;
    }

    let mediaWarning = '';
    if (hasMedia && textLen > 1024) {
      mediaWarning = `\n⚠️ <b>DIQQAT:</b> Telegramda rasm/video ostidagi izoh (caption) ko‘pi bilan <b>1024 ta belgi</b> bo‘lishi mumkin! Siz yuborgan matn esa <b>${textLen} ta belgi</b>. Agar matn to‘liq yetib borishini istasangiz, xabarni rasmsiz (faqat matn sifatida) yuboring (sof matnda 4096 tagacha ruxsat etiladi)!\n`;
    }

    await ctx.reply(
      `📋 <b>XABAR PREVIEW</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `🎯 Auditoriya: <b>${audienceLabel}</b>\n` +
      `👥 Qabul qiluvchilar: <b>${usersCount} ta</b>\n` +
      `${lengthNotice}${mediaWarning}\n` +
      `📨 <b>Xabar matni:</b>\n${previewText}\n\n` +
      `⚠️ <b>Tanlangan auditoriyaga yuborilsinmi?</b>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ HA, yuborish', 'admin_broadcast_confirm')],
          [
            Markup.button.callback('✏️ Qayta yozish', 'admin_bc_rewrite'),
            Markup.button.callback('🎯 Auditoriya', 'admin_broadcast'),
          ],
          [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
        ]),
      }
    );
  } catch (err) {
    logger.error('onBroadcastMessage', err);
    await ctx.reply('❌ Xatolik yuz berdi.');
  }
}

async function onBroadcastConfirmInput(ctx) {
  if (ctx.message?.media_group_id) {
    const mgId = String(ctx.message.media_group_id);
    const buffer = broadcastMediaGroupBuffers.get(mgId);
    if (buffer) {
      const mediaItem = extractMediaItem(ctx.message);
      if (mediaItem) buffer.items.push(mediaItem);
      if (!buffer.caption && ctx.message.caption) buffer.caption = ctx.message.caption;
      return;
    }
  }

  return ctx.reply(
    '⚠️ <b>Ommaviy xabar tasdiqlanishi kutilmoqda.</b>\n\nIltimos, yuqoridagi tugmalardan birini tanlang: "✅ HA, yuborish" yoki "❌ Bekor qilish".',
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('✅ HA, yuborish', 'admin_broadcast_confirm')],
        [Markup.button.callback('✏️ Qayta yozish', 'admin_broadcast')],
        [Markup.button.callback('❌ Bekor qilish', 'admin_cancel')],
      ]),
    }
  );
}

async function cbBroadcastConfirm(ctx) {
  if (isInFlight(ctx.from.id, 'broadcast', 60_000)) {
    return ctx.answerCbQuery('⏳ Yuborish allaqachon boshlangan!', { show_alert: true });
  }
  await ctx.answerCbQuery('📤 Yuborilmoqda...').catch(() => {});

  const data = await getData(ctx);
  const msgText = data.broadcast_text;
  const hasMedia = data.broadcast_has_media;
  const isAlbum = !!data.broadcast_is_album && Array.isArray(data.broadcast_media_group) && data.broadcast_media_group.length > 1;
  const mediaGroup = data.broadcast_media_group;
  const messageId = data.broadcast_message_id;
  const audience = data.broadcast_audience || 'all';
  const groupName = data.broadcast_group || null;
  const audienceLabel = formatAudienceLabel(audience, groupName);

  if (!msgText && !hasMedia && !isAlbum) {
    return ctx.reply('❌ Yuborish uchun xabar topilmadi. Qayta urinib ko\'ring.');
  }

  clearState(ctx);
  clearAdminMediaGroupBuffers(ctx.from.id);

  const progress = await ctx.reply('⏳ <b>Xabar yuborilmoqda...</b>\n\n📊 0%', { parse_mode: 'HTML' });

  try {
    const recipients = await dbService.getBroadcastRecipients({ mode: audience, groupName });
    if (!recipients?.length) {
      return ctx.telegram.editMessageText(
        ctx.chat.id, progress.message_id, undefined,
        '❌ Tanlangan auditoriya bo‘yicha foydalanuvchilar topilmadi.'
      );
    }

    let success = 0;
    let blocked = 0;
    let failed = 0;
    const total = recipients.length;

    const albumCaption = msgText ? (msgText.length > 1024 ? msgText.slice(0, 1020) + '...' : msgText) : '';
    const albumPayload = isAlbum
      ? mediaGroup.slice(0, 10).map((item, idx) => ({
          type: item.type || 'photo',
          media: item.media,
          ...(idx === 0 && albumCaption ? { caption: albumCaption, parse_mode: 'HTML' } : {}),
        }))
      : null;

    const { broadcastQueue, ensureQueueResumed } = require('../../jobs/queues');
    if (broadcastQueue && !broadcastQueue.isDummy && typeof broadcastQueue.addBulk === 'function') {
      await ensureQueueResumed(broadcastQueue, 'broadcastQueue');
      const broadcastId = 'bc_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
      const startedAt = Date.now();
      await broadcastProgressService.initBroadcastRun({
        broadcastId,
        adminChatId: ctx.chat.id,
        progressMessageId: progress.message_id,
        total,
        startedAt,
        audienceLabel,
      });

      const ADD_BULK_CHUNK = 250;
      const basePayload = {
        broadcastId,
        enqueuedAt: startedAt,
        message: msgText || '',
        hasMedia: Boolean(hasMedia),
        sourceChatId: ctx.chat.id,
        sourceMessageId: messageId,
        isAlbum: Boolean(isAlbum),
        albumPayload,
        albumCaption,
      };
      let firstJobId = 'queued';
      let totalQueued = 0;

      for (let i = 0; i < total; i += ADD_BULK_CHUNK) {
        const chunk = recipients.slice(i, i + ADD_BULK_CHUNK).map((uid) => ({
          name: 'send-broadcast-item',
          data: {
            ...basePayload,
            targetUserId: uid,
          },
          opts: {
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 },
          },
        }));
        const queuedJobs = await broadcastQueue.addBulk(chunk);
        if (i === 0 && queuedJobs?.[0]?.id) {
          firstJobId = queuedJobs[0].id;
        }
        totalQueued += chunk.length;
      }
      logger.info('admin:broadcast:queued', { broadcastId, total: totalQueued, firstJobId });

      const initialText = broadcastProgressService.formatBroadcastProgressText(
        { total, sent: 0, blocked: 0, failed: 0, processed: 0, startedAt, audienceLabel },
        false
      );
      const initialKb = broadcastProgressService.buildBroadcastProgressKeyboard(broadcastId, false);
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        progress.message_id,
        undefined,
        initialText,
        { parse_mode: 'HTML', ...initialKb }
      ).catch(() => {});
      return;
    }

    const sendToRecipient = async (telegramId) => {
      try {
        if (isAlbum) {
          await ctx.telegram.sendMediaGroup(telegramId, albumPayload);
        } else if (hasMedia) {
          await ctx.telegram.copyMessage(telegramId, ctx.chat.id, messageId);
        } else {
          await ctx.telegram.sendMessage(telegramId, msgText, { parse_mode: 'HTML' });
        }
      } catch (sendErr) {
        if (sendErr.message && sendErr.message.includes("can't parse entities")) {
          if (isAlbum) {
            const fallbackAlbum = albumPayload.map((item, idx) => ({
              type: item.type,
              media: item.media,
              ...(idx === 0 && albumCaption ? { caption: albumCaption } : {}),
            }));
            await ctx.telegram.sendMediaGroup(telegramId, fallbackAlbum);
          } else if (!hasMedia) {
            await ctx.telegram.sendMessage(telegramId, msgText);
          } else {
            throw sendErr;
          }
        } else {
          throw sendErr;
        }
      }
    };

    for (let i = 0; i < total; i += BATCH_SIZE) {
      const batch = recipients.slice(i, i + BATCH_SIZE);

      await Promise.allSettled(batch.map(async telegramId => {
        try {
          await sendToRecipient(telegramId);
          success++;
        } catch (err) {
          const retrySec = err.response?.parameters?.retry_after || err.parameters?.retry_after;
          if (retrySec) {
            logger.warn('broadcast:rate_limit_hit', { retrySec });
            await new Promise(r => setTimeout(r, (retrySec + 1) * 1000));
            try {
              await sendToRecipient(telegramId);
              success++;
              return;
            } catch {
              failed++;
              return;
            }
          }
          const msg = err.message || '';
          const blockReason = classifyTelegramBlockError(err);
          if (blockReason) {
            blocked++;
            dbService.markUserBlocked(telegramId, true, blockReason).catch(() => {});
          } else {
            failed++;
            logger.warn('broadcast:send_fail', { uid: telegramId, err: msg });
          }
        }
      }));

      const done = Math.min(i + BATCH_SIZE, total);
      const isLastBatch = done >= total;
      if (i % (BATCH_SIZE * 5) === 0 || isLastBatch) {
        const percent = Math.round((done / total) * 100);
        await ctx.telegram.editMessageText(
          ctx.chat.id, progress.message_id, undefined,
          `⏳ <b>Yuborilmoqda...</b>\n\n` +
          `📊 ${percent}% (${done}/${total})\n` +
          `✅ Yuborildi: ${success}\n` +
          `🔴 Bloklagan: ${blocked}\n` +
          `⚠️ Xato: ${failed}`,
          { parse_mode: 'HTML' }
        ).catch(() => {});
      }

      await new Promise(r => setTimeout(r, RATE_LIMIT_MS));
    }

    logger.info('admin:broadcast:done', { success, blocked, failed, total });
    await ctx.telegram.editMessageText(
      ctx.chat.id, progress.message_id, undefined,
      `✅ <b>YUBORISH YAKUNLANDI!</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `📊 <b>Natijalar:</b>\n` +
      `├─ Jami: <b>${total} ta</b>\n` +
      `├─ ✅ Yuborildi: <b>${success} ta</b>\n` +
      `├─ 🔴 Bloklagan: <b>${blocked} ta</b>\n` +
      `└─ ⚠️ Xato: <b>${failed} ta</b>\n\n` +
      `🎯 Muvaffaqiyat: <b>${Math.round((success / total) * 100)}%</b>`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('🔙 Dashboard', 'admin_panel_main')]]),
      }
    ).catch(() => {});
  } catch (err) {
    logger.error('cbBroadcastConfirm', err);
    await ctx.telegram.editMessageText(
      ctx.chat.id, progress.message_id, undefined,
      '❌ Yuborishda xatolik yuz berdi.'
    ).catch(() => {});
  }
}

async function cbBroadcastRefresh(ctx) {
  const broadcastId = parseSuffix(ctx.callbackQuery?.data || '', 'admin_bc_refresh_');
  if (!broadcastId) {
    return ctx.answerCbQuery('❌ Noto‘g‘ri broadcast ID').catch(() => {});
  }
  return broadcastProgressService.refreshBroadcastProgressMessage(ctx, broadcastId);
}

module.exports = {
  clearAdminMediaGroupBuffers,
  cbAdminBroadcast,
  cbAdminBroadcastAudience,
  cbAdminBroadcastRewrite,
  onBroadcastGroupInput,
  onBroadcastMessage,
  onBroadcastConfirmInput,
  cbBroadcastConfirm,
  cbBroadcastRefresh,
};
