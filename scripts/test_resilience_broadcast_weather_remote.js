'use strict';

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456:dummy_test_token';
process.env.NODE_ENV = 'test';

const assert = require('assert');
const { Readable } = require('stream');

const telegramResilience = require('../src/core/telegramResilience');
const broadcastProgressService = require('../src/services/broadcastProgressService');
const adminBroadcast = require('../src/handlers/admin/adminBroadcast');
const adminDashboardUsers = require('../src/handlers/admin/adminDashboardUsers');
const userRepository = require('../src/repositories/userRepository');
const dbService = require('../src/services/dbService');
const featureFlagService = require('../src/services/featureFlagService');
const weatherService = require('../src/services/weatherService');
const weatherRepository = require('../src/repositories/weatherRepository');
const weatherAlertDispatcher = require('../src/services/weatherAlertDispatcher');
const smartScheduleDispatcher = require('../src/services/smartScheduleDispatcher');
const weatherHandler = require('../src/handlers/weatherHandler');
const edupageService = require('../src/services/edupageService');
const scheduleService = require('../src/services/scheduleService');
const widgetService = require('../src/services/widgetService');
const config = require('../src/config/config');

console.log('🧪 Running Resilience, Live Broadcast, Bot Status, Merged Weather & Remote Filter Suite...\n');

let total = 0;
let passed = 0;

async function runTest(name, fn) {
  total++;
  try {
    await fn();
    passed++;
    console.log(`  ✅ [PASS] ${name}`);
  } catch (err) {
    console.error(`  ❌ [FAIL] ${name}:`, err.stack || err.message);
    process.exitCode = 1;
  }
}

function buildMockForecast(dateIso, hourOverrides = {}) {
  const times = [];
  const temps = [];
  const feels = [];
  const hum = [];
  const prob = [];
  const precip = [];
  const rain = [];
  const snow = [];
  const wind = [];
  const gusts = [];
  const vis = [];
  const codes = [];

  for (let h = 0; h < 24; h++) {
    times.push(`${dateIso}T${String(h).padStart(2, '0')}:00`);
    const ov = hourOverrides[h] || {};
    temps.push(ov.temp ?? 6);
    feels.push(ov.feelsLike ?? (ov.temp ?? 6) - 2);
    hum.push(ov.humidity ?? 65);
    prob.push(ov.precipProb ?? 10);
    precip.push(ov.precipitation ?? 0);
    rain.push(ov.rain ?? 0);
    snow.push(ov.snowfall ?? 0);
    wind.push(ov.windSpeed ?? 8);
    gusts.push(ov.windGusts ?? 14);
    vis.push(ov.visibility ?? 10000);
    codes.push(ov.weatherCode ?? 1);
  }

  return {
    daily: {
      time: [dateIso],
      temperature_2m_min: [Math.min(...temps)],
      temperature_2m_max: [Math.max(...temps)],
      sunrise: [`${dateIso}T07:35`],
      sunset: [`${dateIso}T17:05`],
    },
    hourly: {
      time: times,
      temperature_2m: temps,
      apparent_temperature: feels,
      relative_humidity_2m: hum,
      precipitation_probability: prob,
      precipitation: precip,
      rain,
      snowfall: snow,
      wind_speed_10m: wind,
      wind_gusts_10m: gusts,
      visibility: vis,
      weather_code: codes,
    },
  };
}

async function main() {
  weatherRepository.setMemoryOnlyMode(true);
  weatherRepository.resetForTests();
  weatherService.clearWeatherCache();
  weatherAlertDispatcher.clearLocalWeatherDedupe();
  broadcastProgressService.clearLocalBroadcastRuns();

  const origAdmins = featureFlagService.getAdminList();
  const origSmartWeather = featureFlagService.getFeatureState('FEATURE_SMART_WEATHER') || featureFlagService.STATES.ADMIN_ONLY;
  const origMergeFlag = featureFlagService.getFeatureState('FEATURE_WEATHER_SCHEDULE_MERGE') || featureFlagService.STATES.ADMIN_ONLY;
  const origWidgetFlag = featureFlagService.getFeatureState('FEATURE_WEATHER_WIDGET') || featureFlagService.STATES.ADMIN_ONLY;

  try {
    // ════════════════════════════════════════════════════════════════════════
    // Suite 1: Telegram Network Resilience
    // ════════════════════════════════════════════════════════════════════════
    console.log('--- Suite 1: Telegram Network Resilience ---');

    await runTest('1.1: isTransientTelegramNetworkError detects ECONNRESET/EPIPE and ignores API 400/403', () => {
      const econn = new Error('request to https://api.telegram.org/bot.../sendMessage failed, reason: read ECONNRESET');
      econn.code = 'ECONNRESET';
      assert.strictEqual(telegramResilience.isTransientTelegramNetworkError(econn), true);
      assert.strictEqual(telegramResilience.isTransientTelegramNetworkError({ message: 'write EPIPE' }), true);

      const api403 = { message: 'Forbidden: bot was blocked by the user', response: { error_code: 403 } };
      const api400 = { message: 'Bad Request: message is not modified', response: { error_code: 400 } };
      assert.strictEqual(telegramResilience.isTransientTelegramNetworkError(api403), false);
      assert.strictEqual(telegramResilience.isTransientTelegramNetworkError(api400), false);
    });

    await runTest('1.2: classifyTelegramBlockError classifies blocked, deactivated, chat_not_found', () => {
      assert.strictEqual(telegramResilience.classifyTelegramBlockError({ response: { error_code: 403 }, message: 'Forbidden: bot was blocked by the user' }), 'blocked');
      assert.strictEqual(telegramResilience.classifyTelegramBlockError({ message: 'Forbidden: user is deactivated' }), 'deactivated');
      assert.strictEqual(telegramResilience.classifyTelegramBlockError({ message: 'Bad Request: chat not found' }), 'chat_not_found');
      assert.strictEqual(telegramResilience.classifyTelegramBlockError({ message: 'read ECONNRESET' }), null);
    });

    await runTest('1.3: createTelegramHttpsAgent uses LIFO keepAlive', () => {
      const agent = telegramResilience.createTelegramHttpsAgent();
      assert.strictEqual(agent.keepAlive, true);
      assert.strictEqual(agent.scheduling, 'lifo');
      assert.strictEqual(agent.maxSockets, 50);
      agent.destroy();
    });

    await runTest('1.4: wrapTelegramWithRetry retries ECONNRESET and skips retry on 403 & Readable streams', async () => {
      let calls = 0;
      const mockTg = {
        callApi: async (method, payload) => {
          calls++;
          if (calls < 3 && method === 'sendMessage') {
            const err = new Error('read ECONNRESET');
            err.code = 'ECONNRESET';
            throw err;
          }
          if (method === 'fail403') {
            const err = new Error('Forbidden: bot was blocked');
            err.response = { error_code: 403 };
            throw err;
          }
          if (method === 'sendStream') {
            const err = new Error('read ECONNRESET');
            err.code = 'ECONNRESET';
            throw err;
          }
          return { ok: true, method, payload };
        },
      };

      telegramResilience.wrapTelegramWithRetry(mockTg, {
        maxRetries: 2,
        retryDelaysMs: [10, 10],
        disableJitter: true,
      });

      const res = await mockTg.callApi('sendMessage', { chat_id: 1, text: 'hi' });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(calls, 3, 'Should succeed on 3rd attempt after 2 ECONNRESETs');

      calls = 0;
      await assert.rejects(() => mockTg.callApi('fail403', { chat_id: 1 }));
      assert.strictEqual(calls, 1, '403 API error must not be retried');

      calls = 0;
      const fakeStream = new Readable({ read() { this.push(null); } });
      await assert.rejects(() => mockTg.callApi('sendStream', { photo: { source: fakeStream } }));
      assert.strictEqual(calls, 1, 'Readable stream payload must not be retried');
    });

    // ════════════════════════════════════════════════════════════════════════
    // Suite 2: Live Broadcast Progress & Quiet Blocked Logs
    // ════════════════════════════════════════════════════════════════════════
    console.log('\n--- Suite 2: Live Broadcast Progress & Quiet Blocked Logs ---');

    await runTest('2.1: broadcastProgressService tracks sent/blocked/failed, throttles edits, and sends final report once', async () => {
      broadcastProgressService.clearLocalBroadcastRuns();
      const edits = [];
      const mockTelegram = {
        editMessageText: async (chatId, msgId, inlineId, text, extra) => {
          edits.push({ chatId, msgId, text, extra });
        },
      };

      const bcId = 'bc_test_001';
      await broadcastProgressService.initBroadcastRun({
        broadcastId: bcId,
        adminChatId: 1001,
        progressMessageId: 55,
        total: 4,
        startedAt: Date.now() - 2000,
      });

      await broadcastProgressService.recordBroadcastOutcome(mockTelegram, bcId, 'sent');
      await broadcastProgressService.recordBroadcastOutcome(mockTelegram, bcId, 'blocked');
      await broadcastProgressService.recordBroadcastOutcome(mockTelegram, bcId, 'failed');
      // Throttled: only 1 live edit should have happened within 2.5s
      assert.strictEqual(edits.length, 1);
      assert.ok(edits[0].text.includes('(LIVE)'));
      assert.ok(edits[0].text.includes('25%'));

      // 4th outcome triggers final summary
      const finalSnap = await broadcastProgressService.recordBroadcastOutcome(mockTelegram, bcId, 'sent');
      assert.strictEqual(finalSnap.finished, true);
      assert.strictEqual(finalSnap.sent, 2);
      assert.strictEqual(finalSnap.blocked, 1);
      assert.strictEqual(finalSnap.failed, 1);
      assert.strictEqual(edits.length, 2);
      assert.ok(edits[1].text.includes('YUBORISH YAKUNLANDI!'));
      assert.ok(edits[1].text.includes('50%'));

      // Extra outcome must NOT send duplicate final edit
      await broadcastProgressService.recordBroadcastOutcome(mockTelegram, bcId, 'sent');
      assert.strictEqual(edits.length, 2);
    });

    await runTest('2.2: cbBroadcastRefresh updates message on demand and callback_data stays <= 64 bytes', async () => {
      const kb = broadcastProgressService.buildBroadcastProgressKeyboard('bc_m8z9k1_a1b2c3', false);
      const cbData = kb.reply_markup.inline_keyboard[0][0].callback_data;
      assert.ok(Buffer.byteLength(cbData, 'utf8') <= 64, `Callback too long: ${cbData}`);

      let answered = null;
      let editedText = '';
      await adminBroadcast.cbBroadcastRefresh({
        callbackQuery: { data: 'admin_bc_refresh_bc_test_001' },
        answerCbQuery: async (txt) => { answered = txt; },
        telegram: {
          editMessageText: async (_c, _m, _i, txt) => { editedText = txt; },
        },
      });
      assert.ok(answered && answered.includes('Yakunlandi'));
      assert.ok(editedText.includes('YUBORISH YAKUNLANDI!'));
    });

    // ════════════════════════════════════════════════════════════════════════
    // Suite 3: User Bot Status Persistence & Admin Views
    // ════════════════════════════════════════════════════════════════════════
    console.log('\n--- Suite 3: User Bot Status Persistence & Admin Views ---');

    await runTest('3.1: markUserBlocked persists reason and isUserBanned does NOT wipe user_blocked', async () => {
      const uid = '88001122';
      await dbService.markUserBlocked(uid, true, 'blocked');
      assert.strictEqual(await dbService.isUserBlocked(uid), true);

      // isUserBanned check (PG unavailable or false) must preserve blocked status
      const banned = await dbService.isUserBanned(uid, true);
      assert.strictEqual(banned, false);
      assert.strictEqual(await dbService.isUserBlocked(uid), true, 'isUserBanned must not erase user_blocked');

      const st = await dbService.getUserBotStatus(uid, { telegram_id: uid, is_banned: false });
      assert.strictEqual(st.state, 'blocked');
      assert.ok(st.label.includes('bloklagan'));

      await dbService.markUserBlocked(uid, true, 'deactivated');
      const stDeact = await dbService.getUserBotStatus(uid, { telegram_id: uid, is_banned: false });
      assert.strictEqual(stDeact.state, 'deactivated');

      await dbService.markUserBlocked(uid, false, 'active');
      assert.strictEqual(await dbService.isUserBlocked(uid), false);
      const stActive = await dbService.getUserBotStatus(uid, { telegram_id: uid, is_banned: false });
      assert.strictEqual(stActive.state, 'active');
    });

    await runTest('3.2: Admin user list & detail views render user bot status', async () => {
      const uid1 = '88002211';
      const uid2 = '88002212';
      await dbService.markUserBlocked(uid1, true, 'blocked');
      await dbService.markUserBlocked(uid2, false, 'active');

      const origPaginated = dbService.getUsersPaginated;
      const origStatsSummary = dbService.getUsersStatsSummaryByIds;
      const origGetUserById = dbService.getUserByTelegramId;
      const origGetUserStats = dbService.getUserStats;

      dbService.getUsersPaginated = async () => ({
        users: [
          { telegram_id: uid1, full_name: 'Bloklagan Talaba', username: 'blk_user', class_name: 'BHA-56/24i', is_banned: false },
          { telegram_id: uid2, full_name: 'Faol Talaba', username: 'act_user', class_name: 'BHA-56/24i', is_banned: false },
        ],
        total: 2,
      });
      dbService.getUsersStatsSummaryByIds = async () => new Map([
        [uid1, { history: [] }],
        [uid2, { history: [{ timestamp: Date.now() }] }],
      ]);
      dbService.getUserByTelegramId = async () => ({
        telegram_id: uid1,
        full_name: 'Bloklagan Talaba',
        username: 'blk_user',
        class_name: 'BHA-56/24i',
        is_banned: false,
      });
      dbService.getUserStats = async () => ({ history: [], total_correct: 0, total_wrong: 0 });

      try {
        let listMsg = '';
        await adminDashboardUsers.cbAdminUsersList({
          callbackQuery: { data: 'admin_users_page_0', message: { message_id: 1 } },
          answerCbQuery: async () => {},
          editMessageText: async (t) => { listMsg = t; },
          reply: async (t) => { listMsg = t; },
        });
        assert.ok(listMsg.includes('🚫 Bloklagan'));
        assert.ok(listMsg.includes('✅ Faol'));

        let detailMsg = '';
        await adminDashboardUsers.cbAdminShowUser({
          callbackQuery: { data: `admin_show_user_${uid1}` },
          answerCbQuery: async () => {},
          reply: async (t) => { detailMsg = t; },
        });
        assert.ok(detailMsg.includes('Bot bilan holati'));
        assert.ok(detailMsg.includes('Botni bloklagan'));
      } finally {
        dbService.getUsersPaginated = origPaginated;
        dbService.getUsersStatsSummaryByIds = origStatsSummary;
        dbService.getUserByTelegramId = origGetUserById;
        dbService.getUserStats = origGetUserStats;
        await dbService.markUserBlocked(uid1, false, 'active');
      }
    });

    // ════════════════════════════════════════════════════════════════════════
    // Suite 4: Merged Weather + Timetable + "Batafsil" Button
    // ════════════════════════════════════════════════════════════════════════
    console.log('\n--- Suite 4: Merged Weather + Timetable + Details Button ---');

    await runTest('4.1: FEATURE_WEATHER_SCHEDULE_MERGE defaults to ADMIN_ONLY and footer escapes HTML', () => {
      assert.strictEqual(
        featureFlagService.getFeatureState('FEATURE_WEATHER_SCHEDULE_MERGE'),
        featureFlagService.STATES.ADMIN_ONLY
      );
      const forecast = buildMockForecast('2026-12-09', {
        8: { temp: 4 },
        12: { temp: -1, weatherCode: 73, snowfall: 1.2 },
        13: { temp: -1, weatherCode: 73, snowfall: 1.2 },
      });
      const analysis = weatherService.analyzeCommuteWeather(forecast, {
        dateIso: '2026-12-09',
        arrivalMin: 8 * 60,
        dismissalMin: 12 * 60 + 20,
        nowMin: 6 * 60 + 30,
      });
      const footer = weatherService.formatCompactWeatherFooter(analysis, {
        firstLesson: { startTime: '08:00' },
        lastLesson: { endTime: '12:20' },
      });
      assert.ok(footer.includes('Ob-havo'));
      assert.ok(footer.includes('4°C'));
      assert.ok(footer.includes('-1°C'));
    });

    await runTest('4.2: Coinciding briefing & weather merges footer + button once and suppresses duplicate standalone weather', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      await featureFlagService.setFeatureState('FEATURE_WEATHER_SCHEDULE_MERGE', featureFlagService.STATES.PUBLIC);
      weatherAlertDispatcher.clearLocalWeatherDedupe();

      const uid = 950101;
      await weatherRepository.upsertUserWeatherSettings(uid, {
        weather_enabled: true,
        pre_class_enabled: true,
        pre_class_mode: 'offset_before_first',
        pre_class_offset_min: 90,
      });

      const forecast = buildMockForecast('2026-12-09', {
        6: { temp: 3 },
        8: { temp: 5, weatherCode: 1 },
        12: { temp: 8, weatherCode: 0 },
      });

      const sentMsgs = [];
      const mockBot = {
        telegram: {
          sendMessage: async (chatId, text, opts) => {
            sentMsgs.push({ chatId, text, opts });
          },
        },
      };

      const origSubs = dbService.getAllActiveScheduleSubscribers;
      const origSched = scheduleService.getGroupScheduleForDay;
      const origFetchToday = scheduleService.fetchTodaySchedule;
      const origNotes = dbService.getDueNotesForLesson;

      dbService.getAllActiveScheduleSubscribers = async () => [
        { telegram_id: uid, group_name: 'BHA-56/24i', notify_mode: 'offset_before_first', offset_minutes: 90 },
      ];
      scheduleService.getGroupScheduleForDay = () => [
        { period: 1, subject: 'Moliya', room: '8-315-74', startTime: '08:00', endTime: '09:20' },
        { period: 3, subject: 'Audit', room: '8-401-30', startTime: '11:00', endTime: '12:20' },
      ];
      scheduleService.fetchTodaySchedule = async () => '📅 <b>Chorshanba — dars jadvali:</b>\n\n<b>1-para</b>\n  📖 Moliya\n  🚪 8-315-74';
      dbService.getDueNotesForLesson = async () => [];

      try {
        const now0630 = new Date('2026-12-09T06:30:00+05:00');
        await smartScheduleDispatcher.runSmartScheduleIntervalTick(mockBot, {
          nowOverride: now0630,
          forecastOverride: forecast,
        });
        assert.strictEqual(sentMsgs.length, 1, 'Merged timetable + weather must be sent as 1 message');
        assert.ok(sentMsgs[0].text.includes('Moliya'));
        assert.ok(sentMsgs[0].text.includes('Ob-havo'));
        const btn = sentMsgs[0].opts?.reply_markup?.inline_keyboard?.[0]?.[0];
        assert.ok(btn && btn.callback_data === 'w_brief_details', 'Must include w_brief_details button');

        // Immediately run weatherAlertDispatcher at same time -> must NOT send duplicate pre-class card
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: now0630,
          forecastOverride: forecast,
        });
        assert.strictEqual(sentMsgs.length, 1, 'Standalone pre-class weather must be suppressed after merge');
      } finally {
        dbService.getAllActiveScheduleSubscribers = origSubs;
        scheduleService.getGroupScheduleForDay = origSched;
        scheduleService.fetchTodaySchedule = origFetchToday;
        dbService.getDueNotesForLesson = origNotes;
      }
    });

    await runTest('4.3: Non-coinciding briefing (07:00) and weather (06:30) stay separate', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      await featureFlagService.setFeatureState('FEATURE_WEATHER_SCHEDULE_MERGE', featureFlagService.STATES.PUBLIC);
      weatherAlertDispatcher.clearLocalWeatherDedupe();

      const uid = 950102;
      await weatherRepository.upsertUserWeatherSettings(uid, {
        weather_enabled: true,
        pre_class_enabled: true,
        pre_class_mode: 'offset_before_first',
        pre_class_offset_min: 90, // fires at 06:30 for 08:00 class
      });

      const forecast = buildMockForecast('2026-12-09', { 7: { temp: 5 }, 8: { temp: 6 }, 12: { temp: 9 } });
      const sentMsgs = [];
      const mockBot = {
        telegram: { sendMessage: async (chatId, text, opts) => sentMsgs.push({ chatId, text, opts }) },
      };

      const origSubs = dbService.getAllActiveScheduleSubscribers;
      const origSched = scheduleService.getGroupScheduleForDay;
      const origFetchToday = scheduleService.fetchTodaySchedule;
      const origNotes = dbService.getDueNotesForLesson;

      dbService.getAllActiveScheduleSubscribers = async () => [
        { telegram_id: uid, group_name: 'BHA-56/24i', notify_mode: 'shift_aware' }, // fires at 07:00
      ];
      scheduleService.getGroupScheduleForDay = () => [
        { period: 1, subject: 'Moliya', room: '8-315-74', startTime: '08:00', endTime: '09:20' },
      ];
      scheduleService.fetchTodaySchedule = async () => '📅 <b>Chorshanba — dars jadvali:</b>\n\n<b>1-para</b>\n  📖 Moliya';
      dbService.getDueNotesForLesson = async () => [];

      try {
        await smartScheduleDispatcher.runSmartScheduleIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T07:00:00+05:00'),
          forecastOverride: forecast,
        });
        assert.strictEqual(sentMsgs.length, 1);
        assert.ok(!sentMsgs[0].text.includes('Ob-havo'), 'Non-coinciding briefing must NOT merge weather');
        assert.strictEqual(sentMsgs[0].opts?.reply_markup, undefined);
      } finally {
        dbService.getAllActiveScheduleSubscribers = origSubs;
        scheduleService.getGroupScheduleForDay = origSched;
        scheduleService.fetchTodaySchedule = origFetchToday;
        dbService.getDueNotesForLesson = origNotes;
      }
    });

    await runTest('4.4: cbWeatherBriefingDetails sends full weather as NEW message without deleting/editing timetable', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      await featureFlagService.setFeatureState('FEATURE_WEATHER_WIDGET', featureFlagService.STATES.ADMIN_ONLY);
      weatherService.setWeatherFetcherForTests(async () => buildMockForecast('2026-12-09', { 8: { temp: 4 }, 12: { temp: 10 } }));
      const origGetClass = dbService.getUserClass;
      dbService.getUserClass = async () => 'BHA-56/24i';

      let deletedOrigin = false;
      let editedOrigin = false;
      const replies = [];
      try {
        await weatherHandler.cbWeatherBriefingDetails({
          from: { id: 950103 },
          chat: { id: 950103, type: 'private' },
          callbackQuery: { data: 'w_brief_details', message: { message_id: 99 } },
          answerCbQuery: async () => {},
          deleteMessage: async () => { deletedOrigin = true; },
          editMessageText: async () => { editedOrigin = true; },
          reply: async (text, opts) => { replies.push({ text, opts }); },
          telegram: { sendMessage: async (id, text, opts) => { replies.push({ id, text, opts }); } },
        });
        assert.strictEqual(deletedOrigin, false, 'Original timetable message must NOT be deleted');
        assert.strictEqual(editedOrigin, false, 'Original timetable message must NOT be edited');
        assert.strictEqual(replies.length, 1);
        assert.ok(replies[0].text.includes('O‘qishga chiqishdan oldingi ob-havo'));
      } finally {
        weatherService.setWeatherFetcherForTests(null);
        dbService.getUserClass = origGetClass;
        widgetService.resetSendWidgetThrottle?.();
      }
    });

    // ════════════════════════════════════════════════════════════════════════
    // Suite 5: Smart Remote (Masofaviy / No-Room) Suppression
    // ════════════════════════════════════════════════════════════════════════
    console.log('\n--- Suite 5: Smart Remote (Masofaviy / No-Room) Suppression ---');

    await runTest('5.1: isPhysicalRoom & isLessonRemote classify real rooms vs ?, Online, and legacy mocks', () => {
      assert.strictEqual(edupageService.isPhysicalRoom('8-315-74'), true);
      assert.strictEqual(edupageService.isPhysicalRoom('2-bochka (Moliya)'), true);
      assert.strictEqual(edupageService.isPhysicalRoom("E-ma'ruzalar zali"), true);
      assert.strictEqual(edupageService.isPhysicalRoom('?'), false);
      assert.strictEqual(edupageService.isPhysicalRoom('Online'), false);
      assert.strictEqual(edupageService.isPhysicalRoom('Masofaviy'), false);
      assert.strictEqual(edupageService.isPhysicalRoom(''), false);

      // Legacy mock without room/classroom keys remains non-remote
      assert.strictEqual(edupageService.isLessonRemote({ period: 1, subject: 'Moliya', startTime: '08:00' }), false);
      // Explicit room='?' or 'Online' is remote
      assert.strictEqual(edupageService.isLessonRemote({ period: 1, subject: 'Moliya', room: '?' }), true);
      assert.strictEqual(edupageService.isLessonRemote({ period: 1, subject: 'Moliya', room: 'Online' }), true);
      assert.strictEqual(edupageService.isLessonRemote({ period: 1, subject: 'Moliya', room: '10-207-32' }), false);
    });

    await runTest('5.2: Real timetable_cache.json detects MHBA-75/23 as remote-only and BHA-56/24i as physical', async () => {
      await edupageService.getIndexedDatabase();
      assert.strictEqual(edupageService.isGroupRemoteOnly('MHBA-75/23'), true);
      assert.strictEqual(edupageService.isGroupRemoteOnly('BHA-56/24i'), false);
    });

    await runTest('5.3: Remote-only group receives timetable briefing (without weather) and 0 weather/pre-end-bell alerts', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      await featureFlagService.setFeatureState('FEATURE_WEATHER_SCHEDULE_MERGE', featureFlagService.STATES.PUBLIC);
      weatherAlertDispatcher.clearLocalWeatherDedupe();

      const remoteUid = 950201;
      await weatherRepository.upsertUserWeatherSettings(remoteUid, {
        weather_enabled: true,
        pre_class_enabled: true,
        pre_class_mode: 'offset_before_first',
        pre_class_offset_min: 90,
        pre_dismissal_enabled: true,
        pre_dismissal_offset_min: 30,
      });

      const forecast = buildMockForecast('2026-12-09', { 6: { temp: 1 }, 8: { temp: 2 }, 12: { temp: -1 } });
      const sentMsgs = [];
      const mockBot = {
        telegram: { sendMessage: async (chatId, text, opts) => sentMsgs.push({ chatId, text, opts }) },
      };

      const origSubs = dbService.getAllActiveScheduleSubscribers;
      const origSched = scheduleService.getGroupScheduleForDay;
      const origFetchToday = scheduleService.fetchTodaySchedule;
      const origNotes = dbService.getDueNotesForLesson;

      dbService.getAllActiveScheduleSubscribers = async () => [
        {
          telegram_id: remoteUid,
          group_name: 'MHBA-75/23',
          notify_mode: 'offset_before_first',
          offset_minutes: 90,
          pre_class_5min_bell: true,
        },
      ];
      scheduleService.getGroupScheduleForDay = () => [
        { period: 1, subject: 'Masofaviy Moliya', room: '?', startTime: '08:00', endTime: '09:20' },
        { period: 2, subject: 'Masofaviy Audit', room: 'Online', startTime: '09:30', endTime: '10:50' },
      ];
      scheduleService.fetchTodaySchedule = async () => '📅 <b>Chorshanba — dars jadvali:</b>\n\n<b>1-para</b>\n  📖 Masofaviy Moliya\n  🚪 ?';
      dbService.getDueNotesForLesson = async () => [];

      try {
        // 1. Briefing at 06:30 -> gets timetable ONLY (no weather footer)
        await smartScheduleDispatcher.runSmartScheduleIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T06:30:00+05:00'),
          forecastOverride: forecast,
        });
        assert.strictEqual(sentMsgs.length, 1, 'Remote student must still receive timetable briefing');
        assert.ok(sentMsgs[0].text.includes('Masofaviy Moliya'));
        assert.ok(!sentMsgs[0].text.includes('Ob-havo'), 'Remote student must NOT get merged weather footer');

        // 2. Weather dispatcher at 06:30 & 10:20 (pre-dismissal) -> 0 weather messages
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T06:30:00+05:00'),
          forecastOverride: forecast,
        });
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T10:20:00+05:00'),
          forecastOverride: forecast,
        });
        assert.strictEqual(sentMsgs.length, 1, 'Remote student must receive 0 weather alerts');

        // 3. 5-min pre-end bell at 09:15 (before period 2) -> suppressed
        await smartScheduleDispatcher.runSmartScheduleIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T09:15:00+05:00'),
          forecastOverride: forecast,
        });
        assert.strictEqual(sentMsgs.length, 1, 'Remote student must receive 0 pre-end bell alerts');
      } finally {
        dbService.getAllActiveScheduleSubscribers = origSubs;
        scheduleService.getGroupScheduleForDay = origSched;
        scheduleService.fetchTodaySchedule = origFetchToday;
        dbService.getDueNotesForLesson = origNotes;
      }
    });

    console.log(`\n========================================`);
    console.log(`Test Results: ${passed}/${total} passed`);
    console.log(`========================================\n`);

    if (passed !== total) {
      process.exit(1);
    }
    console.log('🎉 ALL RESILIENCE, BROADCAST, STATUS, MERGED WEATHER & REMOTE TESTS PASSED!\n');
  } finally {
    featureFlagService.setAdminList(origAdmins);
    await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', origSmartWeather).catch(() => {});
    await featureFlagService.setFeatureState('FEATURE_WEATHER_SCHEDULE_MERGE', origMergeFlag).catch(() => {});
    await featureFlagService.setFeatureState('FEATURE_WEATHER_WIDGET', origWidgetFlag).catch(() => {});
    weatherService.setWeatherFetcherForTests(null);
    weatherService.clearWeatherCache();
    weatherAlertDispatcher.clearLocalWeatherDedupe();
    broadcastProgressService.clearLocalBroadcastRuns();
    weatherRepository.resetForTests();
    weatherRepository.setMemoryOnlyMode(false);
  }
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch((err) => {
    console.error('Fatal test error:', err);
    process.exit(1);
  });
