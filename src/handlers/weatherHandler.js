'use strict';

/**
 * Interactive Smart Weather Handler & Full Settings UI
 *
 * Commands:
 * - /obhavo, /weather: Live Tashkent weather + shift commute forecast
 * - /obhavo_sozlama, /weather_settings: Full customizable weather alert settings
 * - /test_weather_tick (adminGuard): Instant preview of pre-class & pre-dismissal cards
 */

const { Markup } = require('telegraf');
const config = require('../config/config');
const logger = require('../core/logger');
const dbService = require('../services/dbService');
const edupageService = require('../services/edupageService');
const scheduleService = require('../services/scheduleService');
const holidayService = require('../services/holidayService');
const weatherService = require('../services/weatherService');
const weatherRepository = require('../repositories/weatherRepository');
const widgetService = require('../services/widgetService');
const featureFlagService = require('../services/featureFlagService');
const errorReporter = require('../services/errorReporterService');
const {
  States,
  setState,
  clearState,
  escapeHtml,
  safeEdit,
  safeAnswerCb,
  timeToMinutes,
  adminGuard,
} = require('../core/utils');

async function ensureWeatherFeatureEnabled(ctx) {
  const enabled = await featureFlagService.isFeatureEnabled(
    'FEATURE_SMART_WEATHER',
    ctx.from?.id,
    { chatId: ctx.chat?.id, isGroup: ctx.chat?.type !== 'private' }
  );
  if (!enabled) {
    const msg = '⏳ Aqlli ob-havo ogohlantirish tizimi tez orada barcha talabalar uchun ochiladi!';
    if (ctx.callbackQuery) {
      await safeAnswerCb(ctx, msg, { show_alert: true });
    } else {
      await ctx.reply(msg).catch(() => {});
    }
    return false;
  }
  return true;
}

function getUserShiftContext(className, nowTashkent) {
  if (!className) return { firstLesson: null, lastLesson: null, isAfternoonShift: false, arrivalMin: 8 * 60, dismissalMin: 12 * 60 + 20 };
  const dayOfWeek = (nowTashkent.getDay() + 6) % 7;
  if (dayOfWeek === 6) {
    return { firstLesson: null, lastLesson: null, isAfternoonShift: false, arrivalMin: 8 * 60, dismissalMin: 12 * 60 + 20 };
  }
  const lessons = scheduleService.getGroupScheduleForDay(className, dayOfWeek, nowTashkent);
  if (!lessons || lessons.length === 0) {
    return { firstLesson: null, lastLesson: null, isAfternoonShift: false, arrivalMin: 8 * 60, dismissalMin: 12 * 60 + 20 };
  }
  const { firstLesson, lastLesson, isAfternoonShift } = edupageService.getFirstAndLastLessonOfDay(lessons);
  const pStart = firstLesson ? edupageService.PERIOD_TIMINGS[firstLesson.period] : null;
  const pEnd = lastLesson ? edupageService.PERIOD_TIMINGS[lastLesson.period] : null;
  const arrivalMin = firstLesson ? timeToMinutes(firstLesson.startTime || pStart?.start || '08:00') : 8 * 60;
  const dismissalMin = lastLesson ? timeToMinutes(lastLesson.endTime || pEnd?.end || '12:20') : 12 * 60 + 20;
  return { firstLesson, lastLesson, isAfternoonShift, arrivalMin, dismissalMin };
}

function buildLiveWeatherKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('🔄 Yangilash', 'weather_live'),
      Markup.button.callback('⚙️ Eslatma sozlamalari', 'weather_settings'),
    ],
    [
      Markup.button.callback('👁 Chiqish oldi', 'w_preview_pre'),
      Markup.button.callback('👁 Dars tugashi oldi', 'w_preview_end'),
    ],
    [
      Markup.button.callback('🎓 Jadval Markazi', 'schedule_menu'),
      Markup.button.callback('🏠 Asosiy Menyu', 'back_to_main'),
    ],
  ]);
}

function buildWeatherSettingsKeyboard(prefs) {
  const masterOn = prefs.weather_enabled !== false;
  const preOn = prefs.pre_class_enabled !== false;
  const preMode = prefs.pre_class_mode || 'offset_before_first';
  const preOff = Number(prefs.pre_class_offset_min) || 90;
  const endOn = prefs.pre_dismissal_enabled !== false;
  const endOff = Number(prefs.pre_dismissal_offset_min) || 30;
  const endMode = prefs.pre_dismissal_mode || 'always';
  const dropT = Number(prefs.temp_drop_threshold_c) || 5;
  const tipsOn = prefs.clothing_tips_enabled !== false;

  const markPre = (m) => (preMode === 'offset_before_first' && preOff === m ? '🔘' : '⚪️');
  const markEnd = (m) => (endOff === m ? '🔘' : '⚪️');
  const markDrop = (d) => (dropT === d ? '🔘' : '⚪️');

  return Markup.inlineKeyboard([
    [
      Markup.button.callback(
        `🌦 Aqlli Ob-havo: ${masterOn ? 'YOQILGAN ✅' : "O'CHIRILGAN ❌"}`,
        'w_toggle_master'
      ),
    ],
    [
      Markup.button.callback(
        `🌅 O'qishdan oldin: ${preOn ? '✅' : '❌'}`,
        'w_toggle_pre'
      ),
      Markup.button.callback(
        `${preMode === 'shift_aware' ? '🔘' : '⚪️'} 🌗 Avto-smena`,
        'w_pre_mode_shift'
      ),
    ],
    [
      Markup.button.callback(`${markPre(30)} 30d`, 'w_pre_off_30'),
      Markup.button.callback(`${markPre(45)} 45d`, 'w_pre_off_45'),
      Markup.button.callback(`${markPre(60)} 1s`, 'w_pre_off_60'),
      Markup.button.callback(`${markPre(90)} 1.5s`, 'w_pre_off_90'),
      Markup.button.callback(`${markPre(120)} 2s`, 'w_pre_off_120'),
    ],
    [
      Markup.button.callback(
        `${preMode === 'custom_time' ? '🔘' : '⚪️'} 🎯 Maxsus vaqt (${prefs.custom_morning_time} / ${prefs.custom_afternoon_time})`,
        'w_pre_mode_custom'
      ),
    ],
    [
      Markup.button.callback(
        `🏁 Dars tugashidan oldin: ${endOn ? '✅' : '❌'}`,
        'w_toggle_end'
      ),
      Markup.button.callback(
        endMode === 'alerts_only' ? '🚨 Faqat noqulayda' : '📢 Har kuni',
        'w_toggle_end_mode'
      ),
    ],
    [
      Markup.button.callback(`${markEnd(15)} 15 daq`, 'w_end_off_15'),
      Markup.button.callback(`${markEnd(30)} 30 daq`, 'w_end_off_30'),
      Markup.button.callback(`${markEnd(45)} 45 daq`, 'w_end_off_45'),
    ],
    [
      Markup.button.callback(`${markDrop(3)} Sovish ≥3°C`, 'w_drop_3'),
      Markup.button.callback(`${markDrop(5)} ≥5°C`, 'w_drop_5'),
      Markup.button.callback(`${markDrop(7)} ≥7°C`, 'w_drop_7'),
    ],
    [
      Markup.button.callback(`🧣 Kiyim tavsiyasi: ${tipsOn ? '✅' : '❌'}`, 'w_toggle_tips'),
      Markup.button.callback('🌤 Jonli ob-havo', 'weather_live'),
    ],
    [
      Markup.button.callback('⬅️ Sozlamalar', 'schedule_notify_settings'),
      Markup.button.callback('🏠 Menyu', 'back_to_main'),
    ],
  ]);
}

async function buildUserWeatherContextAndPayload(userId, mode = 'live', options = {}) {
  const normalizedMode = mode === 'pre' || mode === 'end' ? mode : 'live';
  const rawClass = options.groupName !== undefined
    ? options.groupName
    : (userId ? await dbService.getUserClass(userId) : null);
  const className = rawClass ? (edupageService.getCanonicalGroupName(rawClass) || rawClass) : null;

  const nowTashkent = options.nowOverride
    ? edupageService.getTashkentNow(options.nowOverride)
    : edupageService.getTashkentNow();
  const todayIso = `${nowTashkent.getFullYear()}-${String(nowTashkent.getMonth() + 1).padStart(2, '0')}-${String(nowTashkent.getDate()).padStart(2, '0')}`;
  const todayHol = await holidayService.getDateStatus(todayIso).catch(() => null);
  const isHolidayOff = Boolean(todayHol && todayHol.isDayOff && !todayHol.isSunday);

  const shiftCtx = getUserShiftContext(className, nowTashkent);
  const prefs = await weatherRepository.getUserWeatherSettings(userId);
  const forecast = options.forecastOverride || (await weatherService.getTashkentForecast(Boolean(options.forceRefresh)));

  const nowMin = normalizedMode === 'end'
    ? Math.max(0, shiftCtx.dismissalMin - (prefs.pre_dismissal_offset_min || 30))
    : (normalizedMode === 'pre'
      ? Math.max(0, shiftCtx.arrivalMin - (prefs.pre_class_offset_min || 90))
      : nowTashkent.getHours() * 60 + nowTashkent.getMinutes());

  const analysis = weatherService.analyzeCommuteWeather(forecast, {
    dateIso: todayIso,
    arrivalMin: shiftCtx.arrivalMin,
    dismissalMin: shiftCtx.dismissalMin,
    nowMin,
    tempDropThresholdC: prefs.temp_drop_threshold_c,
  });

  const displayGroup = className || (normalizedMode === 'live' ? null : 'Namuna-guruh');
  const timingLabel = `1-darsdan ${prefs.pre_class_offset_min || 90} daqiqa oldin`;
  const shiftLabel = shiftCtx.isAfternoonShift ? '2-smena' : '1-smena';

  const widgetPayload = weatherService.buildWeatherWidgetPayload(forecast, analysis, {
    mode: normalizedMode,
    groupName: className,
    shiftLabel,
    timingLabel,
    firstLesson: shiftCtx.firstLesson || { startTime: '08:00' },
    lastLesson: shiftCtx.lastLesson || { endTime: '12:20' },
    minutesUntilEnd: prefs.pre_dismissal_offset_min || 30,
    isHolidayOff,
    clothingTipsEnabled: prefs.clothing_tips_enabled !== false,
    prefs,
  });

  const fallbackText = normalizedMode === 'end'
    ? weatherService.formatPreDismissalWeatherCard(analysis, {
        groupName: displayGroup,
        firstLesson: shiftCtx.firstLesson || { startTime: '08:00' },
        lastLesson: shiftCtx.lastLesson || { endTime: '12:20' },
        minutesUntilEnd: prefs.pre_dismissal_offset_min || 30,
        clothingTipsEnabled: prefs.clothing_tips_enabled !== false,
      })
    : (normalizedMode === 'pre'
      ? weatherService.formatPreClassWeatherCard(analysis, {
          groupName: displayGroup,
          firstLesson: shiftCtx.firstLesson || { startTime: '08:00' },
          lastLesson: shiftCtx.lastLesson || { endTime: '12:20' },
          shiftLabel,
          timingLabel,
          clothingTipsEnabled: prefs.clothing_tips_enabled !== false,
        })
      : weatherService.formatLiveWeatherCard(analysis, {
          groupName: className,
          prefs,
          firstLesson: shiftCtx.firstLesson,
          lastLesson: shiftCtx.lastLesson,
          isHolidayOff,
        }));

  return {
    forecast,
    analysis,
    prefs,
    shiftCtx,
    className,
    isHolidayOff,
    widgetPayload,
    fallbackText,
  };
}

async function sendWeatherWidgetOrFallback(telegram, chatId, userId, widgetPayload, fallbackText, fallbackKb, options = {}) {
  const {
    ctx = null,
    isPrivate = true,
    editIfCallback = false,
    forceTextOnly = false,
    baseUrl = null,
    preserveOriginMessage = false,
  } = options;

  const kbMarkup = fallbackKb?.reply_markup || fallbackKb || { inline_keyboard: [] };
  const weatherWidgetOn = !forceTextOnly && await featureFlagService.isFeatureEnabled(
    'FEATURE_WEATHER_WIDGET',
    userId,
    { chatId, isGroup: !isPrivate }
  );
  const widgetEngineOn = widgetService.isWidgetEngineEnabled(userId, { featureEnabled: weatherWidgetOn });

  if (
    weatherWidgetOn &&
    widgetEngineOn &&
    isPrivate &&
    widgetService.isNativeSendWidgetAllowed() &&
    telegram &&
    typeof telegram.callApi === 'function'
  ) {
    try {
      const inlineHtml = widgetService.buildInlineWeatherWidgetHtml(widgetPayload);
      const compression = widgetService.compressWidgetHtml(inlineHtml);
      if (compression.valid) {
        const safePublicData = weatherService.makeSafeWeatherWidgetPublicData(widgetPayload);
        const widgetRes = await telegram.callApi('sendWidget', {
          chat_id: chatId,
          html: inlineHtml,
          public_data: safePublicData,
          chat_data: safePublicData,
          is_shared: true,
          allow_queries: true,
          reply_markup: { inline_keyboard: [[{ text: '⚙️ Sozlamalar', callback_data: 'weather_settings' }]] },
        });

        if (widgetRes && widgetRes.message_id) {
          if (!preserveOriginMessage && ctx?.callbackQuery?.message) {
            await ctx.deleteMessage().catch(() => {});
          }
          return { sent: true, mode: 'native_widget', messageId: widgetRes.message_id };
        }
      }
    } catch (widgetErr) {
      const isNotAllowed = String(widgetErr?.message || '').includes('INPUT_MEDIA_WIDGET_NOT_ALLOWED');
      if (isNotAllowed) {
        widgetService.markSendWidgetNotAllowed(60 * 60 * 1000);
        logger.warn('Telegram Bot API: native sendWidget is not whitelisted for weather (INPUT_MEDIA_WIDGET_NOT_ALLOWED). Falling back to WebApp/Text.');
      } else {
        errorReporter.report(widgetErr, { source: 'weatherHandler.sendWidget', featureKey: 'FEATURE_WEATHER_WIDGET' }).catch(() => {});
        logger.warn('weatherHandler sendWidget failed, falling back:', { error: widgetErr.message });
      }
    }
  }

  let outText = fallbackText;
  let outMarkup = kbMarkup;
  let deliveryMode = 'classic_text';

  if (weatherWidgetOn && widgetEngineOn) {
    const widgetMsg = widgetService.buildWidgetMessage(
      'weather',
      widgetPayload,
      fallbackText,
      kbMarkup,
      {
        userId,
        baseUrl: baseUrl || config.APP_URL,
        ttlMs: 12 * 60 * 60 * 1000,
        featureEnabled: weatherWidgetOn,
      }
    );
    outText = widgetMsg.text || fallbackText;
    outMarkup = widgetMsg.reply_markup || kbMarkup;
    deliveryMode = widgetMsg.url ? 'webapp_fallback' : 'text_fallback';
  }

  const sendOpts = { parse_mode: 'HTML', reply_markup: outMarkup };
  if (!preserveOriginMessage && editIfCallback && ctx?.callbackQuery) {
    await safeEdit(ctx, outText, sendOpts);
  } else if (ctx && typeof ctx.reply === 'function') {
    await ctx.reply(outText, sendOpts);
  } else if (telegram && typeof telegram.sendMessage === 'function') {
    await telegram.sendMessage(chatId, outText, sendOpts);
  }

  return { sent: true, mode: deliveryMode };
}

function parseWeatherWidgetQueryData(rawData) {
  const str = String(rawData || '').trim();
  if (str === 'w:refresh') return { action: 'refresh', mode: null };
  if (str === 'w:mode:live' || str === 'w:mode:pre' || str === 'w:mode:end') {
    return { action: 'mode', mode: str.slice(7) };
  }
  if (str.startsWith('{')) {
    try {
      const parsed = JSON.parse(str);
      return {
        action: parsed.a || parsed.action || 'refresh',
        mode: parsed.m || parsed.mode || null,
      };
    } catch {}
  }
  return { action: 'refresh', mode: null };
}

async function handleWeatherWidgetQuery(ctx, query) {
  if (!query) return;
  const userId = query.from?.id;
  const chatId = query.message?.chat?.id || query.chat?.id || ctx.chat?.id || userId;
  const messageId = query.message?.message_id || query.message_id;

  const smartOn = await featureFlagService.isFeatureEnabled('FEATURE_SMART_WEATHER', userId, { chatId, isGroup: false });
  const widgetOn = await featureFlagService.isFeatureEnabled('FEATURE_WEATHER_WIDGET', userId, { chatId, isGroup: false });
  if (!smartOn || !widgetOn) {
    return ctx.telegram?.callApi('answerWidgetQuery', { widget_query_id: query.id, data: 'DISABLED' }).catch(() => {});
  }

  const { action, mode } = parseWeatherWidgetQueryData(query.data);
  let answerData = 'OK';
  try {
    const { widgetPayload } = await buildUserWeatherContextAndPayload(userId, mode || 'live', {
      forceRefresh: action === 'refresh',
    });
    const newPublicDataStr = weatherService.makeSafeWeatherWidgetPublicData(widgetPayload);
    answerData = newPublicDataStr;

    if (chatId && messageId) {
      await ctx.telegram?.callApi('editMessageWidgetData', {
        chat_id: chatId,
        message_id: messageId,
        public_data: newPublicDataStr,
        chat_data: newPublicDataStr,
      }).catch((err) => logger.debug('weather editMessageWidgetData error:', err.message));
    }
  } catch (err) {
    logger.warn('handleWeatherWidgetQuery error:', { error: err.message });
    errorReporter.report(err, { source: 'weatherHandler.widgetQuery', featureKey: 'FEATURE_WEATHER_WIDGET' }).catch(() => {});
  }

  await ctx.telegram?.callApi('answerWidgetQuery', {
    widget_query_id: query.id,
    data: answerData,
  }).catch(() => {});
}

async function handleWeatherSharedWidgetQuery(ctx, query) {
  if (!query) return;
  const userId = query.from?.id;
  const smartOn = await featureFlagService.isFeatureEnabled('FEATURE_SMART_WEATHER', userId);
  const widgetOn = await featureFlagService.isFeatureEnabled('FEATURE_WEATHER_WIDGET', userId);
  if (!smartOn || !widgetOn) {
    return ctx.telegram?.callApi('answerWidgetQuery', { widget_query_id: query.id, data: 'DISABLED' }).catch(() => {});
  }

  const { action, mode } = parseWeatherWidgetQueryData(query.data);
  let answerData = 'OK';
  try {
    const { widgetPayload } = await buildUserWeatherContextAndPayload(userId, mode || 'live', {
      forceRefresh: action === 'refresh',
    });
    const newPublicDataStr = weatherService.makeSafeWeatherWidgetPublicData(widgetPayload);
    answerData = newPublicDataStr;

    if (query.widget_id) {
      await ctx.telegram?.callApi('editSharedWidgetData', {
        widget_id: query.widget_id,
        public_data: newPublicDataStr,
        cache_time: 60,
      }).catch((err) => logger.debug('weather editSharedWidgetData error:', err.message));
    }
  } catch (err) {
    logger.warn('handleWeatherSharedWidgetQuery error:', { error: err.message });
    errorReporter.report(err, { source: 'weatherHandler.sharedWidgetQuery', featureKey: 'FEATURE_WEATHER_WIDGET' }).catch(() => {});
  }

  await ctx.telegram?.callApi('answerWidgetQuery', {
    widget_query_id: query.id,
    data: answerData,
  }).catch(() => {});
}

async function cmdWeatherLive(ctx) {
  if (!(await ensureWeatherFeatureEnabled(ctx))) return;
  await safeAnswerCb(ctx);
  clearState(ctx);

  try {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id || userId;
    const isPrivate = !ctx.chat?.type || ctx.chat.type === 'private';
    const { widgetPayload, fallbackText, className } = await buildUserWeatherContextAndPayload(userId, 'live');
    const remoteNote = className && edupageService.isGroupRemoteOnly(className)
      ? '\n\n💻 <i>Guruhingiz masofaviy (xonalar ko‘rsatilmagan) sifatida aniqlandi — avtomatik ob-havo va dars tugashi oldi ogohlantirishlari o‘chirilgan. Jonli ob-havoni istalgan vaqtda tekshirishingiz mumkin.</i>'
      : '';
    const kb = buildLiveWeatherKeyboard();

    await sendWeatherWidgetOrFallback(ctx.telegram, chatId, userId, widgetPayload, `${fallbackText}${remoteNote}`, kb, {
      ctx,
      isPrivate,
      editIfCallback: Boolean(ctx.callbackQuery),
    });
  } catch (err) {
    if (weatherService.isUpstreamWeatherError && weatherService.isUpstreamWeatherError(err)) {
      logger.warn('cmdWeatherLive upstream weather unavailable', { error: err.message });
    } else {
      logger.error('cmdWeatherLive error', { error: err.message });
      errorReporter.report(err, { source: 'weatherHandler.live', featureKey: 'FEATURE_SMART_WEATHER' }).catch(() => {});
    }
    await ctx.reply('⚠️ Ob-havo ma’lumotlarini yuklashda xatolik yuz berdi. Birozdan so‘ng qayta urinib ko‘ring.').catch(() => {});
  }
}

async function renderWeatherSettings(ctx, alertText = null) {
  if (!(await ensureWeatherFeatureEnabled(ctx))) return;
  clearState(ctx);

  const userId = ctx.from?.id;
  if (!userId) return;

  try {
    const prefs = await weatherRepository.getUserWeatherSettings(userId);
    const rawClass = await dbService.getUserClass(userId).catch(() => null);
    const className = rawClass ? (edupageService.getCanonicalGroupName(rawClass) || rawClass) : null;
    const remoteNotice = className && edupageService.isGroupRemoteOnly(className)
      ? `\n\n💻 <i>Guruhingiz (${escapeHtml(className)}) masofaviy (xonalar ko‘rsatilmagan) sifatida aniqlandi — avtomatik ob-havo va dars tugashi oldi ogohlantirishlari o‘chirilgan. Jonli ob-havoni istalgan vaqtda tekshirishingiz mumkin.</i>`
      : '';
    const preModeLabel =
      prefs.pre_class_mode === 'custom_time'
        ? `🎯 Maxsus vaqt (1-smena: ${prefs.custom_morning_time} | 2-smena: ${prefs.custom_afternoon_time})`
        : prefs.pre_class_mode === 'shift_aware'
          ? '🌗 Avto-smena (1-smena 06:30 / 2-smena 11:30)'
          : `⏱ 1-darsdan ${prefs.pre_class_offset_min} daqiqa oldin`;

    const endModeLabel =
      prefs.pre_dismissal_mode === 'alerts_only'
        ? '🚨 Faqat noqulay ob-havo yoki keskin sovishda'
        : '📢 Har kuni dars tugashidan oldin';

    const text =
      `🌦 <b>Aqlli Ob-havo Ogohlantirish Sozlamalari</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `📡 <b>Umumiy holat:</b> ${prefs.weather_enabled ? '✅ Yoqilgan' : '❌ O‘chirilgan'}\n` +
      `🌅 <b>O‘qishdan oldingi xabar:</b> ${prefs.pre_class_enabled ? escapeHtml(preModeLabel) : '❌ O‘chirilgan'}\n` +
      `🏁 <b>Dars tugashidan oldingi xabar:</b> ${prefs.pre_dismissal_enabled ? `Oxirgi darsdan <b>${prefs.pre_dismissal_offset_min} daq</b> oldin` : '❌ O‘chirilgan'}\n` +
      `🔔 <b>Chiqish rejimi:</b> ${endModeLabel}\n` +
      `📉 <b>Keskin sovish chegarasi:</b> <b>≥${prefs.temp_drop_threshold_c}°C</b> pasayish\n` +
      `🧣 <b>Kiyim va soyabon tavsiyasi:</b> ${prefs.clothing_tips_enabled ? '✅ Yoqilgan' : '❌ O‘chirilgan'}` +
      remoteNotice +
      `\n\n👇 <i>O‘zingizga mos parametrlarni tanlang:</i>`;

    const kb = buildWeatherSettingsKeyboard(prefs);
    if (ctx.callbackQuery) {
      await safeAnswerCb(ctx, alertText || undefined);
      await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', ...kb });
    }
  } catch (err) {
    logger.error('renderWeatherSettings error', { error: err.message });
    errorReporter.report(err, { source: 'weatherHandler.settings', featureKey: 'FEATURE_SMART_WEATHER' }).catch(() => {});
  }
}

async function cbCustomTimeMenu(ctx) {
  if (!(await ensureWeatherFeatureEnabled(ctx))) return;
  await safeAnswerCb(ctx);
  const prefs = await weatherRepository.getUserWeatherSettings(ctx.from?.id);

  const text =
    `🎯 <b>O‘qishdan oldingi ob-havo uchun maxsus vaqt</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `☀️ <b>1-smena (ertalabki) kunlar uchun:</b> <code>${escapeHtml(prefs.custom_morning_time)}</code>\n` +
    `🌤 <b>2-smena (abeddan keyin) kunlar uchun:</b> <code>${escapeHtml(prefs.custom_afternoon_time)}</code>\n\n` +
    `👇 <i>Tayyor vaqtlardan tanlang yoki o‘z vaqtingizni kiriting (5 daqiqalik aniqlikda):</i>`;

  const kb = Markup.inlineKeyboard([
    [
      Markup.button.callback('☀️ 06:00', 'w_c_am:06:00'),
      Markup.button.callback('☀️ 06:30', 'w_c_am:06:30'),
      Markup.button.callback('☀️ 07:00', 'w_c_am:07:00'),
      Markup.button.callback('☀️ 07:30', 'w_c_am:07:30'),
    ],
    [
      Markup.button.callback('🌤 10:30', 'w_c_pm:10:30'),
      Markup.button.callback('🌤 11:00', 'w_c_pm:11:00'),
      Markup.button.callback('🌤 11:30', 'w_c_pm:11:30'),
      Markup.button.callback('🌤 12:00', 'w_c_pm:12:00'),
    ],
    [
      Markup.button.callback('✍️ 1-smena vaqtini yozish', 'w_ask_custom_am'),
      Markup.button.callback('✍️ 2-smena vaqtini yozish', 'w_ask_custom_pm'),
    ],
    [Markup.button.callback('⬅️ Orqaga', 'weather_settings')],
  ]);

  if (ctx.callbackQuery) {
    await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
  } else {
    await ctx.reply(text, { parse_mode: 'HTML', ...kb });
  }
}

async function onCustomWeatherTimeInput(ctx, shiftType = 'morning') {
  const userId = ctx.from?.id;
  if (!userId) return;
  const raw = (ctx.message?.text || '').trim();
  const snap = weatherService.snapTo5MinuteInterval(raw);
  if (!snap) {
    return ctx.reply(
      '⚠️ <b>Noto‘g‘ri vaqt formati!</b>\n\nIltimos, <code>05:00</code> dan <code>22:00</code> gacha bo‘lgan vaqtni <code>HH:mm</code> formatida yuboring (masalan: <code>06:45</code> yoki <code>11:20</code>).',
      { parse_mode: 'HTML' }
    );
  }

  clearState(ctx);
  const patch = shiftType === 'afternoon'
    ? { pre_class_mode: 'custom_time', custom_afternoon_time: snap.snappedTime }
    : { pre_class_mode: 'custom_time', custom_morning_time: snap.snappedTime };

  await weatherRepository.upsertUserWeatherSettings(userId, patch);
  const label = shiftType === 'afternoon' ? '2-smena (abeddan keyin)' : '1-smena (ertalabki)';
  const snapNote = snap.isExact5 ? '' : `\n<i>(Kiritilgan ${snap.original} vaqti 5 daqiqalik intervalga moslandi)</i>`;

  return ctx.reply(
    `✅ <b>Saqlandi!</b>\n\n🕒 <b>${label} kunlar uchun ob-havo vaqti:</b> <code>${snap.snappedTime}</code>${snapNote}`,
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('⚙️ Sozlamalarga qaytish', 'weather_settings')]]),
    }
  );
}

async function previewWeatherCard(ctx, type = 'pre') {
  if (!(await ensureWeatherFeatureEnabled(ctx))) return;
  await safeAnswerCb(ctx);
  try {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id || userId;
    const isPrivate = !ctx.chat?.type || ctx.chat.type === 'private';
    const mode = type === 'end' ? 'end' : 'pre';
    const { widgetPayload, fallbackText } = await buildUserWeatherContextAndPayload(userId, mode);
    const kb = Markup.inlineKeyboard([[Markup.button.callback('⬅️ Ob-havoga qaytish', 'weather_live')]]);

    await sendWeatherWidgetOrFallback(ctx.telegram, chatId, userId, widgetPayload, fallbackText, kb, {
      ctx,
      isPrivate,
      editIfCallback: Boolean(ctx.callbackQuery),
    });
  } catch (err) {
    if (weatherService.isUpstreamWeatherError && weatherService.isUpstreamWeatherError(err)) {
      logger.warn('previewWeatherCard upstream weather unavailable', { error: err.message });
    } else {
      errorReporter.report(err, { source: 'weatherHandler.preview', featureKey: 'FEATURE_SMART_WEATHER' }).catch(() => {});
    }
    await ctx.reply('⚠️ Ob-havo ko‘rinishini tayyorlab bo‘lmadi.').catch(() => {});
  }
}

async function cmdTestWeatherTick(ctx) {
  await previewWeatherCard(ctx, 'pre');
  await previewWeatherCard({ ...ctx, callbackQuery: null }, 'end');
}

async function cbWeatherBriefingDetails(ctx) {
  if (!(await ensureWeatherFeatureEnabled(ctx))) return;
  await safeAnswerCb(ctx, '🌤 To‘liq ob-havo yuklanmoqda...');
  try {
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id || userId;
    const isPrivate = !ctx.chat?.type || ctx.chat.type === 'private';
    const { widgetPayload, fallbackText } = await buildUserWeatherContextAndPayload(userId, 'pre');
    const kb = Markup.inlineKeyboard([
      [
        Markup.button.callback('⚙️ Sozlamalar', 'weather_settings'),
        Markup.button.callback('🌤 Jonli ob-havo', 'weather_live'),
      ],
    ]);

    await sendWeatherWidgetOrFallback(ctx.telegram, chatId, userId, widgetPayload, fallbackText, kb, {
      ctx,
      isPrivate,
      editIfCallback: false,
      preserveOriginMessage: true,
    });
  } catch (err) {
    logger.warn('cbWeatherBriefingDetails error', { error: err.message });
    errorReporter.report(err, { source: 'weatherHandler.briefDetails', featureKey: 'FEATURE_WEATHER_SCHEDULE_MERGE' }).catch(() => {});
    await ctx.reply('⚠️ To‘liq ob-havo ma’lumotini yuklab bo‘lmadi.').catch(() => {});
  }
}

function register(bot) {
  bot.command(['obhavo', 'weather', 'obhavo_widget', 'weather_widget'], cmdWeatherLive);
  bot.command(['obhavo_sozlama', 'weather_settings'], (ctx) => renderWeatherSettings(ctx));
  bot.command('test_weather_tick', adminGuard(cmdTestWeatherTick));

  bot.action(['weather_live', 'weather_widget'], cmdWeatherLive);
  bot.action('weather_settings', (ctx) => renderWeatherSettings(ctx));
  bot.action('w_preview_pre', (ctx) => previewWeatherCard(ctx, 'pre'));
  bot.action('w_preview_end', (ctx) => previewWeatherCard(ctx, 'end'));
  bot.action('w_brief_details', cbWeatherBriefingDetails);

  bot.action('w_toggle_master', async (ctx) => {
    if (!(await ensureWeatherFeatureEnabled(ctx))) return;
    const cur = await weatherRepository.getUserWeatherSettings(ctx.from.id);
    const next = !cur.weather_enabled;
    await weatherRepository.upsertUserWeatherSettings(ctx.from.id, { weather_enabled: next });
    return renderWeatherSettings(ctx, next ? '✅ Ob-havo ogohlantirishlari yoqildi!' : '🔕 Ob-havo ogohlantirishlari o‘chirildi');
  });

  bot.action('w_toggle_pre', async (ctx) => {
    if (!(await ensureWeatherFeatureEnabled(ctx))) return;
    const cur = await weatherRepository.getUserWeatherSettings(ctx.from.id);
    const next = !cur.pre_class_enabled;
    await weatherRepository.upsertUserWeatherSettings(ctx.from.id, { pre_class_enabled: next });
    return renderWeatherSettings(ctx, next ? '✅ O‘qishdan oldingi xabar yoqildi' : '❌ O‘qishdan oldingi xabar o‘chirildi');
  });

  bot.action('w_pre_mode_shift', async (ctx) => {
    if (!(await ensureWeatherFeatureEnabled(ctx))) return;
    await weatherRepository.upsertUserWeatherSettings(ctx.from.id, {
      pre_class_enabled: true,
      pre_class_mode: 'shift_aware',
    });
    return renderWeatherSettings(ctx, '✅ Avto-smena rejimi saqlandi!');
  });

  bot.action('w_pre_mode_custom', cbCustomTimeMenu);

  bot.action(/^w_pre_off_(30|45|60|90|120)$/, async (ctx) => {
    if (!(await ensureWeatherFeatureEnabled(ctx))) return;
    const mins = Number(ctx.match[1]);
    await weatherRepository.upsertUserWeatherSettings(ctx.from.id, {
      pre_class_enabled: true,
      pre_class_mode: 'offset_before_first',
      pre_class_offset_min: mins,
    });
    return renderWeatherSettings(ctx, `✅ 1-darsdan ${mins} daqiqa oldin belgilandi!`);
  });

  bot.action(/^w_c_(am|pm):(\d{2}:\d{2})$/, async (ctx) => {
    if (!(await ensureWeatherFeatureEnabled(ctx))) return;
    const shift = ctx.match[1];
    const time = ctx.match[2];
    const patch = shift === 'pm'
      ? { pre_class_enabled: true, pre_class_mode: 'custom_time', custom_afternoon_time: time }
      : { pre_class_enabled: true, pre_class_mode: 'custom_time', custom_morning_time: time };
    await weatherRepository.upsertUserWeatherSettings(ctx.from.id, patch);
    await safeAnswerCb(ctx, `✅ Saqlandi: ${time}`);
    return cbCustomTimeMenu(ctx);
  });

  bot.action('w_ask_custom_am', async (ctx) => {
    if (!(await ensureWeatherFeatureEnabled(ctx))) return;
    await safeAnswerCb(ctx);
    setState(ctx, States.WEATHER_CUSTOM_MORNING);
    return ctx.reply(
      '☀️ <b>1-smena (ertalabki) kunlar uchun vaqtni yozing:</b>\nMasalan: <code>06:45</code>',
      { parse_mode: 'HTML' }
    );
  });

  bot.action('w_ask_custom_pm', async (ctx) => {
    if (!(await ensureWeatherFeatureEnabled(ctx))) return;
    await safeAnswerCb(ctx);
    setState(ctx, States.WEATHER_CUSTOM_AFTERNOON);
    return ctx.reply(
      '🌤 <b>2-smena (abeddan keyin) kunlar uchun vaqtni yozing:</b>\nMasalan: <code>11:20</code>',
      { parse_mode: 'HTML' }
    );
  });

  bot.action('w_toggle_end', async (ctx) => {
    if (!(await ensureWeatherFeatureEnabled(ctx))) return;
    const cur = await weatherRepository.getUserWeatherSettings(ctx.from.id);
    const next = !cur.pre_dismissal_enabled;
    await weatherRepository.upsertUserWeatherSettings(ctx.from.id, { pre_dismissal_enabled: next });
    return renderWeatherSettings(ctx, next ? '✅ Dars tugashi oldi ogohlantirish yoqildi' : '❌ Dars tugashi oldi ogohlantirish o‘chirildi');
  });

  bot.action('w_toggle_end_mode', async (ctx) => {
    if (!(await ensureWeatherFeatureEnabled(ctx))) return;
    const cur = await weatherRepository.getUserWeatherSettings(ctx.from.id);
    const next = cur.pre_dismissal_mode === 'always' ? 'alerts_only' : 'always';
    await weatherRepository.upsertUserWeatherSettings(ctx.from.id, { pre_dismissal_mode: next });
    return renderWeatherSettings(
      ctx,
      next === 'alerts_only' ? '🚨 Rejim: Faqat noqulay ob-havoda' : '📢 Rejim: Har kuni dars tugashidan oldin'
    );
  });

  bot.action(/^w_end_off_(15|30|45)$/, async (ctx) => {
    if (!(await ensureWeatherFeatureEnabled(ctx))) return;
    const mins = Number(ctx.match[1]);
    await weatherRepository.upsertUserWeatherSettings(ctx.from.id, {
      pre_dismissal_enabled: true,
      pre_dismissal_offset_min: mins,
    });
    return renderWeatherSettings(ctx, `✅ Dars tugashidan ${mins} daqiqa oldin belgilandi!`);
  });

  bot.action(/^w_drop_(3|5|7)$/, async (ctx) => {
    if (!(await ensureWeatherFeatureEnabled(ctx))) return;
    const deg = Number(ctx.match[1]);
    await weatherRepository.upsertUserWeatherSettings(ctx.from.id, { temp_drop_threshold_c: deg });
    return renderWeatherSettings(ctx, `✅ Keskin sovish chegarasi: ≥${deg}°C`);
  });

  bot.action('w_toggle_tips', async (ctx) => {
    if (!(await ensureWeatherFeatureEnabled(ctx))) return;
    const cur = await weatherRepository.getUserWeatherSettings(ctx.from.id);
    const next = !cur.clothing_tips_enabled;
    await weatherRepository.upsertUserWeatherSettings(ctx.from.id, { clothing_tips_enabled: next });
    return renderWeatherSettings(ctx, next ? '✅ Kiyim tavsiyasi yoqildi' : '❌ Kiyim tavsiyasi o‘chirildi');
  });
}

module.exports = {
  register,
  cmdWeatherLive,
  renderWeatherSettings,
  onCustomWeatherTimeInput,
  buildWeatherSettingsKeyboard,
  buildLiveWeatherKeyboard,
  previewWeatherCard,
  cbWeatherBriefingDetails,
  buildUserWeatherContextAndPayload,
  sendWeatherWidgetOrFallback,
  handleWeatherWidgetQuery,
  handleWeatherSharedWidgetQuery,
};
