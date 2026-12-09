'use strict';

process.env.NODE_ENV = 'test';
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456789:TEST_BOT_TOKEN_FOR_WEATHER_WIDGET';

const assert = require('assert');
const http = require('http');
const express = require('express');
const fs = require('fs');
const path = require('path');

const weatherService = require('../src/services/weatherService');
const weatherRepository = require('../src/repositories/weatherRepository');
const weatherAlertDispatcher = require('../src/services/weatherAlertDispatcher');
const weatherHandler = require('../src/handlers/weatherHandler');
const widgetService = require('../src/services/widgetService');
const widgetServer = require('../src/widgets/widgetServer');
const holidayService = require('../src/services/holidayService');
const featureFlagService = require('../src/services/featureFlagService');
const errorReporter = require('../src/services/errorReporterService');
const dbService = require('../src/services/dbService');
const scheduleService = require('../src/services/scheduleService');
const config = require('../src/config/config');

console.log('🧪 Starting Telegram 10.4 Interactive Weather Widget Test Suite...\n');

let totalTests = 0;
let passedTests = 0;

async function runTest(name, fn) {
  totalTests++;
  try {
    await fn();
    passedTests++;
    console.log(`  ✅ [PASS] ${name}`);
  } catch (err) {
    console.error(`  ❌ [FAIL] ${name}:`, err.stack || err.message);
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
    temps.push(ov.temp ?? 8);
    feels.push(ov.feelsLike ?? (ov.temp ?? 8) - 2);
    hum.push(ov.humidity ?? 60);
    prob.push(ov.precipProb ?? 15);
    precip.push(ov.precipitation ?? 0);
    rain.push(ov.rain ?? 0);
    snow.push(ov.snowfall ?? 0);
    wind.push(ov.windSpeed ?? 10);
    gusts.push(ov.windGusts ?? 16);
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
  holidayService.setMemoryOnlyMode(true);
  holidayService.resetForTests();
  weatherService.clearWeatherCache();
  weatherAlertDispatcher.clearLocalWeatherDedupe();

  const origAdmins = featureFlagService.getAdminList();
  const origConfigAdminIds = Array.isArray(config.ADMIN_IDS) ? [...config.ADMIN_IDS] : [];
  const origSmartWeatherState = featureFlagService.getFeatureState('FEATURE_SMART_WEATHER') || featureFlagService.STATES.ADMIN_ONLY;
  const origWeatherWidgetState = featureFlagService.getFeatureState('FEATURE_WEATHER_WIDGET') || featureFlagService.STATES.ADMIN_ONLY;
  const origWidgetEngineState = featureFlagService.getFeatureState('FEATURE_WIDGET_ENGINE') || featureFlagService.STATES.ADMIN_ONLY;

  const ADMIN_UID = 980001;
  const STUDENT_UID = 980002;

  try {
    featureFlagService.setAdminList([ADMIN_UID]);
    if (Array.isArray(config.ADMIN_IDS) && !config.ADMIN_IDS.includes(ADMIN_UID)) {
      config.ADMIN_IDS.push(ADMIN_UID);
    }

    // ─── Suite 1: Feature Flag Governance & Circuit Breaker ───────────────
    console.log('--- Suite 1: Feature Flag Governance & Circuit Breaker ---');

    await runTest('1.1: FEATURE_WEATHER_WIDGET defaults to ADMIN_ONLY and gates non-admins to classic text', async () => {
      assert.strictEqual(
        featureFlagService.getFeatureState('FEATURE_WEATHER_WIDGET'),
        featureFlagService.STATES.ADMIN_ONLY
      );
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      await featureFlagService.setFeatureState('FEATURE_WIDGET_ENGINE', featureFlagService.STATES.PUBLIC);
      await featureFlagService.setFeatureState('FEATURE_WEATHER_WIDGET', featureFlagService.STATES.ADMIN_ONLY);

      const forecast = buildMockForecast('2026-12-09', { 8: { temp: 10 }, 12: { temp: 12 } });
      const analysis = weatherService.analyzeCommuteWeather(forecast, { dateIso: '2026-12-09', arrivalMin: 480, dismissalMin: 740, nowMin: 540 });
      const payload = weatherService.buildWeatherWidgetPayload(forecast, analysis, { mode: 'live' });

      const sentText = [];
      const sentWidgets = [];
      const mockTelegram = {
        callApi: async (method, body) => { sentWidgets.push({ method, body }); return { message_id: 1 }; },
        sendMessage: async (id, text, opts) => { sentText.push({ id, text, opts }); },
      };

      const rStudent = await weatherHandler.sendWeatherWidgetOrFallback(
        mockTelegram, STUDENT_UID, STUDENT_UID, payload, 'Classic text', null, { isPrivate: true }
      );
      assert.strictEqual(rStudent.mode, 'classic_text');
      assert.strictEqual(sentWidgets.length, 0);
      assert.strictEqual(sentText.length, 1);

      const rAdmin = await weatherHandler.sendWeatherWidgetOrFallback(
        mockTelegram, ADMIN_UID, ADMIN_UID, payload, 'Classic text', null, { isPrivate: true }
      );
      assert.strictEqual(rAdmin.mode, 'native_widget');
      assert.strictEqual(sentWidgets.length, 1);
    });

    await runTest('1.2: Circuit breaker auto-downgrades FEATURE_WEATHER_WIDGET on 3 errors', async () => {
      await featureFlagService.setFeatureState('FEATURE_WEATHER_WIDGET', featureFlagService.STATES.PUBLIC);
      for (let i = 0; i < 3; i++) {
        await errorReporter.report(new Error(`Simulated widget crash ${i}`), {
          source: 'test_weather_widget',
          featureKey: 'FEATURE_WEATHER_WIDGET',
        });
      }
      assert.strictEqual(
        featureFlagService.getFeatureState('FEATURE_WEATHER_WIDGET'),
        featureFlagService.STATES.ADMIN_ONLY
      );
      featureFlagService.resetFeatureBreaker('FEATURE_WEATHER_WIDGET');
      await featureFlagService.setFeatureState('FEATURE_WEATHER_WIDGET', featureFlagService.STATES.PUBLIC);
    });

    // ─── Suite 2: Payload & Public Data Limits ────────────────────────────
    console.log('\n--- Suite 2: Payload & Public Data Limits ---');

    await runTest('2.1: buildWeatherWidgetPayload produces accurate live/pre/end view-models', () => {
      const forecast = buildMockForecast('2026-12-09', {
        8: { temp: 9, weatherCode: 1 },
        12: { temp: 1, weatherCode: 73, snowfall: 2, precipProb: 85 },
      });
      const analysis = weatherService.analyzeCommuteWeather(forecast, {
        dateIso: '2026-12-09',
        arrivalMin: 8 * 60,
        dismissalMin: 12 * 60 + 20,
        nowMin: 11 * 60 + 50,
        tempDropThresholdC: 5,
      });

      const pre = weatherService.buildWeatherWidgetPayload(forecast, analysis, {
        mode: 'pre',
        groupName: 'BHA-56/24i',
        shiftLabel: '1-smena',
      });
      assert.strictEqual(pre.mode, 'pre');
      assert.strictEqual(pre.groupName, 'BHA-56/24i');
      assert.strictEqual(pre.commute.drop.isSudden, true);
      assert.ok(pre.hourly.length > 0 && pre.hourly.length <= 8);
      assert.ok(pre.hazards.some(h => h.code === 'SNOW'));
      assert.ok(pre.advice.length > 0);
    });

    await runTest('2.2: makeSafeWeatherWidgetPublicData strictly stays <= 1024 UTF-8 bytes', () => {
      const hugePayload = {
        mode: 'pre',
        city: 'A'.repeat(200),
        updatedAt: '12:34:56',
        groupName: 'GROUP-LONG-NAME-1234567890',
        current: { temp: -12.5, feelsLike: -18.2, humidity: 99, precipProb: 100, windSpeed: 45, code: 95, label: 'Kuchli momaqaldiroq va dol yogishi '.repeat(5) },
        day: { min: -15, max: 2 },
        commute: { startTime: '08:00', endTime: '12:20', arrival: { temp: 5 }, dismissal: { temp: -12 }, drop: { isSudden: true, diff: 17 } },
        hazards: [
          { title: 'Juda xavfli ob-havo sharoiti '.repeat(5) },
          { title: 'Kuchli shamol va muzlama '.repeat(5) },
        ],
        advice: ['Qalin qishki kurtka va issiq oyoq kiyim kiying '.repeat(6)],
        hourly: Array.from({ length: 8 }, (_, i) => ({ h: `${String(i + 8).padStart(2, '0')}:00`, t: 10 - i, p: 80, c: 63 })),
      };
      const jsonStr = weatherService.makeSafeWeatherWidgetPublicData(hugePayload);
      const byteLen = Buffer.byteLength(jsonStr, 'utf8');
      assert.ok(byteLen <= 1024, `Public data must be <= 1024 bytes, got ${byteLen}`);
      const parsed = JSON.parse(jsonStr);
      assert.strictEqual(parsed.t, 'w');
    });

    // ─── Suite 3: Inline HTML Compression & XSS Safety ────────────────────
    console.log('\n--- Suite 3: Inline HTML Compression & XSS Safety ---');

    await runTest('3.1: buildInlineWeatherWidgetHtml stays <= 4096 bytes compressed and escapes XSS', () => {
      const forecast = buildMockForecast('2026-12-09', { 8: { temp: 10 }, 12: { temp: 14 } });
      const analysis = weatherService.analyzeCommuteWeather(forecast, { dateIso: '2026-12-09', arrivalMin: 480, dismissalMin: 740, nowMin: 540 });
      const payload = weatherService.buildWeatherWidgetPayload(forecast, analysis, {
        mode: 'live',
        groupName: '<script>alert("xss")</script>',
      });
      const inlineHtml = widgetService.buildInlineWeatherWidgetHtml(payload);
      const comp = widgetService.compressWidgetHtml(inlineHtml);
      console.log(`     [Metrics] inlineWeather.html raw=${comp.rawBytes}B, zlib-compressed=${comp.compressedBytes}B`);
      assert.strictEqual(comp.valid, true, `Compressed HTML (${comp.compressedBytes}B) must be <= 4096B`);
      assert.ok(!inlineHtml.includes('<script>alert'), 'Must escape script tags in embedded JSON');
      const rawTemplate = fs.readFileSync(path.join(__dirname, '../src/widgets/views/inlineWeather.html'), 'utf8');
      assert.ok(!rawTemplate.includes('.innerHTML'), 'inlineWeather.html must never use innerHTML');
    });

    // ─── Suite 4: Full WebApp Rendering & Express Server Security ─────────
    console.log('\n--- Suite 4: Full WebApp Rendering & Express Server Security ---');

    await runTest('4.1: renderWidgetHtml("weather") + GET /widget/:token + POST /widget/query ACL & Zod', async () => {
      const origGetClass = dbService.getUserClass;
      weatherService.setWeatherFetcherForTests(async () => buildMockForecast('2026-12-09', { 9: { temp: 11 } }));
      dbService.getUserClass = async () => 'BHA-56/24i';

      const app = express();
      app.use(express.json());
      app.use('/widget', widgetServer);
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, resolve));
      const baseUrl = `http://127.0.0.1:${server.address().port}/widget`;

      try {
        const { widgetPayload } = await weatherHandler.buildUserWeatherContextAndPayload(STUDENT_UID, 'live');
        const weatherToken = widgetService.createWidgetToken(STUDENT_UID, 'weather', widgetPayload);
        const podiumToken = widgetService.createWidgetToken(STUDENT_UID, 'podium', { top3: [] });

        // GET /widget/:token
        const getRes = await fetch(`${baseUrl}/${weatherToken}`);
        assert.strictEqual(getRes.status, 200);
        const html = await getRes.text();
        assert.ok(html.includes('telegram-web-app.js'));
        assert.ok(html.includes('Smena Bo\'yicha Yo\'l Prognozi'));

        // POST weather_refresh
        const refRes = await fetch(`${baseUrl}/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: weatherToken, action: 'weather_refresh', data: { mode: 'live' } }),
        });
        assert.strictEqual(refRes.status, 200);
        const refJson = await refRes.json();
        assert.strictEqual(refJson.ok, true);
        assert.strictEqual(refJson.data.widgetData.mode, 'live');

        // POST weather_switch_mode
        const modeRes = await fetch(`${baseUrl}/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: weatherToken, action: 'weather_switch_mode', data: { mode: 'pre' } }),
        });
        assert.strictEqual(modeRes.status, 200);
        const modeJson = await modeRes.json();
        assert.strictEqual(modeJson.data.widgetData.mode, 'pre');

        // POST weather_toggle_pref
        const prefRes = await fetch(`${baseUrl}/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: weatherToken, action: 'weather_toggle_pref', data: { key: 'clothing_tips_enabled', mode: 'live' } }),
        });
        assert.strictEqual(prefRes.status, 200);
        const prefJson = await prefRes.json();
        assert.strictEqual(prefJson.data.prefs.clothing_tips_enabled, false);

        // Zod invalid mode -> 400
        const badRes = await fetch(`${baseUrl}/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: weatherToken, action: 'weather_switch_mode', data: { mode: 'invalid_mode' } }),
        });
        assert.strictEqual(badRes.status, 400);

        // Cross-widget ACL -> 403
        const acl1 = await fetch(`${baseUrl}/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: weatherToken, action: 'save_docx', data: {} }),
        });
        assert.strictEqual(acl1.status, 403);

        const acl2 = await fetch(`${baseUrl}/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: podiumToken, action: 'weather_refresh', data: {} }),
        });
        assert.strictEqual(acl2.status, 403);
      } finally {
        server.close();
        weatherService.setWeatherFetcherForTests(null);
        dbService.getUserClass = origGetClass;
      }
    });

    // ─── Suite 5: Native sendWidget Negative Cache & WebApp Fallback ──────
    console.log('\n--- Suite 5: Native sendWidget Negative Cache & WebApp Fallback ---');

    await runTest('5.1: INPUT_MEDIA_WIDGET_NOT_ALLOWED triggers negative cache & WebApp fallback without tripping breaker', async () => {
      await featureFlagService.setFeatureState('FEATURE_WEATHER_WIDGET', featureFlagService.STATES.PUBLIC);
      await featureFlagService.setFeatureState('FEATURE_WIDGET_ENGINE', featureFlagService.STATES.PUBLIC);
      widgetService.markSendWidgetNotAllowed(0);

      const forecast = buildMockForecast('2026-12-09', { 8: { temp: 10 } });
      const analysis = weatherService.analyzeCommuteWeather(forecast, { dateIso: '2026-12-09', arrivalMin: 480, dismissalMin: 740, nowMin: 540 });
      const payload = weatherService.buildWeatherWidgetPayload(forecast, analysis, { mode: 'live' });

      let apiCalls = 0;
      const fallbackMsgs = [];
      const mockTelegram = {
        callApi: async () => {
          apiCalls++;
          throw new Error('400: Bad Request: INPUT_MEDIA_WIDGET_NOT_ALLOWED');
        },
        sendMessage: async (id, text, opts) => { fallbackMsgs.push({ id, text, opts }); },
      };

      try {
        const res1 = await weatherHandler.sendWeatherWidgetOrFallback(
          mockTelegram, STUDENT_UID, STUDENT_UID, payload, 'Fallback', null,
          { isPrivate: true, baseUrl: 'https://quizbot.example.com' }
        );
        assert.strictEqual(res1.mode, 'webapp_fallback');
        assert.strictEqual(apiCalls, 1);
        assert.strictEqual(fallbackMsgs.length, 1);
        assert.ok(fallbackMsgs[0].opts.reply_markup.inline_keyboard.flat().some(b => b.web_app && b.web_app.url.includes('/widget/')));

        // Second call skips callApi due to negative cache
        const res2 = await weatherHandler.sendWeatherWidgetOrFallback(
          mockTelegram, STUDENT_UID, STUDENT_UID, payload, 'Fallback', null,
          { isPrivate: true, baseUrl: 'https://quizbot.example.com' }
        );
        assert.strictEqual(res2.mode, 'webapp_fallback');
        assert.strictEqual(apiCalls, 1, 'Negative cache must prevent repeated failing callApi');
        assert.strictEqual(featureFlagService.getFeatureState('FEATURE_WEATHER_WIDGET'), featureFlagService.STATES.PUBLIC);
      } finally {
        widgetService.markSendWidgetNotAllowed(0);
      }
    });

    // ─── Suite 6: Native widget_query & shared_widget_query ───────────────
    console.log('\n--- Suite 6: Native widget_query & shared_widget_query ---');

    await runTest('6.1: handleWeatherWidgetQuery & handleWeatherSharedWidgetQuery update data cleanly', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      await featureFlagService.setFeatureState('FEATURE_WEATHER_WIDGET', featureFlagService.STATES.PUBLIC);
      const origGetClass = dbService.getUserClass;
      dbService.getUserClass = async () => 'BHA-56/24i';
      weatherService.setWeatherFetcherForTests(async () => buildMockForecast('2026-12-09', { 8: { temp: 12 }, 12: { temp: 4 } }));

      const apiCalls = [];
      const mockTelegram = {
        callApi: async (method, body) => { apiCalls.push({ method, body }); return true; },
      };

      try {
        await weatherHandler.handleWeatherWidgetQuery(
          { telegram: mockTelegram, chat: { id: STUDENT_UID } },
          { id: 'wq_1', from: { id: STUDENT_UID }, data: 'w:mode:pre', message: { chat: { id: STUDENT_UID }, message_id: 55 } }
        );
        assert.strictEqual(apiCalls[0].method, 'editMessageWidgetData');
        assert.strictEqual(apiCalls[1].method, 'answerWidgetQuery');
        const parsedAns = JSON.parse(apiCalls[1].body.data);
        assert.strictEqual(parsedAns.m, 'pre');

        await weatherHandler.handleWeatherSharedWidgetQuery(
          { telegram: mockTelegram },
          { id: 'swq_1', from: { id: STUDENT_UID }, widget_id: 'shared_w_1', data: 'w:refresh' }
        );
        assert.strictEqual(apiCalls[2].method, 'editSharedWidgetData');
        assert.strictEqual(apiCalls[3].method, 'answerWidgetQuery');
      } finally {
        weatherService.setWeatherFetcherForTests(null);
        dbService.getUserClass = origGetClass;
      }
    });

    // ─── Suite 7: Scheduled Alert Dispatcher Integration ──────────────────
    console.log('\n--- Suite 7: Scheduled Alert Dispatcher Integration ---');

    await runTest('7.1: weatherAlertDispatcher sends native widget when FEATURE_WEATHER_WIDGET is enabled', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      await featureFlagService.setFeatureState('FEATURE_WEATHER_WIDGET', featureFlagService.STATES.PUBLIC);
      await featureFlagService.setFeatureState('FEATURE_WIDGET_ENGINE', featureFlagService.STATES.PUBLIC);
      widgetService.markSendWidgetNotAllowed(0);
      weatherAlertDispatcher.clearLocalWeatherDedupe();

      const forecast = buildMockForecast('2026-12-09', { 6: { temp: 5 }, 8: { temp: 6 }, 12: { temp: 10 } });
      const sentWidgets = [];
      const mockBot = {
        telegram: {
          callApi: async (method, body) => { sentWidgets.push({ method, body }); return { message_id: 77 }; },
          sendMessage: async () => {},
        },
      };

      const origSubs = dbService.getAllActiveScheduleSubscribers;
      const origSched = scheduleService.getGroupScheduleForDay;
      dbService.getAllActiveScheduleSubscribers = async () => [{ telegram_id: STUDENT_UID, group_name: 'BHA-56/24i' }];
      scheduleService.getGroupScheduleForDay = () => [
        { period: 1, subject: 'Moliya', startTime: '08:00', endTime: '09:20' },
        { period: 3, subject: 'Audit', startTime: '11:00', endTime: '12:20' },
      ];

      try {
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T06:30:00+05:00'),
          forecastOverride: forecast,
        });
        assert.strictEqual(sentWidgets.length, 1);
        assert.strictEqual(sentWidgets[0].method, 'sendWidget');
      } finally {
        dbService.getAllActiveScheduleSubscribers = origSubs;
        scheduleService.getGroupScheduleForDay = origSched;
        widgetService.markSendWidgetNotAllowed(0);
      }
    });

    // ─── Suite 8: Global Widget System Fixes (Old & New) ─────────────────
    console.log('\n--- Suite 8: Global Widget System Fixes (Old & New) ---');

    await runTest('8.1: Double-flag trap resolved & global OFF kill switch enforced', async () => {
      await featureFlagService.setFeatureState('FEATURE_WEATHER_WIDGET', featureFlagService.STATES.BETA_USERS);
      await featureFlagService.setFeatureState('FEATURE_WIDGET_ENGINE', featureFlagService.STATES.ADMIN_ONLY);
      await featureFlagService.addBetaUser(STUDENT_UID);

      const forecast = buildMockForecast('2026-12-09', { 8: { temp: 10 } });
      const analysis = weatherService.analyzeCommuteWeather(forecast, { dateIso: '2026-12-09', arrivalMin: 480, dismissalMin: 740, nowMin: 540 });
      const payload = weatherService.buildWeatherWidgetPayload(forecast, analysis, { mode: 'live' });

      const sentMsgs = [];
      const mockTg = {
        sendMessage: async (id, text, opts) => { sentMsgs.push({ id, text, opts }); },
      };

      try {
        const resBeta = await weatherHandler.sendWeatherWidgetOrFallback(
          mockTg, STUDENT_UID, STUDENT_UID, payload, 'Fallback', null,
          { isPrivate: true, baseUrl: 'https://quizbot.example.com' }
        );
        assert.strictEqual(resBeta.mode, 'webapp_fallback', 'Beta user MUST receive widget even if FEATURE_WIDGET_ENGINE is ADMIN_ONLY');

        await featureFlagService.setFeatureState('FEATURE_WIDGET_ENGINE', featureFlagService.STATES.OFF);
        const resOff = await weatherHandler.sendWeatherWidgetOrFallback(
          mockTg, STUDENT_UID, STUDENT_UID, payload, 'Fallback', null,
          { isPrivate: true, baseUrl: 'https://quizbot.example.com' }
        );
        assert.strictEqual(resOff.mode, 'classic_text', 'FEATURE_WIDGET_ENGINE=OFF MUST act as global kill switch');
      } finally {
        await featureFlagService.removeBetaUser(STUDENT_UID).catch(() => {});
      }
    });

    await runTest('8.2: All 3 inline widget builders enforce <= 4096B zlib limit & QuickJS compliance', () => {
      const longFc = widgetService.buildInlineFlashcardWidgetHtml({
        question: 'Buxgalteriya hisobida asosiy vositalarning eskirishini hisoblashning qanday usullari mavjud? '.repeat(6),
        answer: 'To‘g‘ri chiziqli, ishlab chiqarish hajmiga mutanosib va kamayib boruvchi qoldiq usullari. '.repeat(5),
        subjectName: 'Moliyaviy Hisob va Audit',
        blockName: '3-blok',
        total: 25, learnedCount: 12, cardIdx: 12,
      });
      assert.strictEqual(widgetService.compressWidgetHtml(longFc).valid, true, 'Long flashcard must stay <= 4096B');

      const longDh = widgetService.buildInlineDocxHealerWidgetHtml({
        fileName: 'korporativ_boshqaruv_2026.docx',
        questions: Array.from({ length: 10 }, (_, i) => ({
          id: i + 1,
          questionText: `Savol #${i + 1}: Korporativ boshqaruv kodeksida kuzatuv kengashi vakolatlari qanday taqsimlanadi?`,
          options: [
            { text: 'A) Aksiyadorlar umumiy yig‘ilishi qarori bilan belgilanadi', isCorrect: false },
            { text: 'B) Kuzatuv kengashi mustaqil ravishda hal qiladi', isCorrect: false },
            { text: 'C) Ichki audit xizmati tomonidan tasdiqlanadi', isCorrect: false },
            { text: 'D) Barcha javoblar to‘g‘ri hisoblanadi', isCorrect: false },
          ],
          error: 'To‘g‘ri javob kaliti belgilanmagan',
        })),
      });
      assert.strictEqual(widgetService.compressWidgetHtml(longDh).valid, true, '10-question DocxHealer must stay <= 4096B');

      for (const tplName of ['inlineFlashcard.html', 'inlineDocxHealer.html', 'inlineWeather.html']) {
        const src = fs.readFileSync(path.join(__dirname, `../src/widgets/views/${tplName}`), 'utf8');
        assert.ok(src.includes('watchPublicData'), `${tplName} must call watchPublicData()`);
        assert.ok(src.includes('chatDataChanged'), `${tplName} must listen to chatDataChanged`);
        assert.ok(src.includes('publicDataChanged'), `${tplName} must listen to publicDataChanged`);
        assert.ok(!src.includes('.innerHTML'), `${tplName} must never use .innerHTML`);
      }
    });

    await runTest('8.3: Flashcard launchFlashcardReview attaches WebApp button on INPUT_MEDIA_WIDGET_NOT_ALLOWED', async () => {
      const origBlitzState = featureFlagService.getFeatureState('FEATURE_BLITZ_FLASHCARD') || featureFlagService.STATES.ADMIN_ONLY;
      await featureFlagService.setFeatureState('FEATURE_BLITZ_FLASHCARD', featureFlagService.STATES.PUBLIC);
      await featureFlagService.setFeatureState('FEATURE_WIDGET_ENGINE', featureFlagService.STATES.PUBLIC);
      widgetService.markSendWidgetNotAllowed(0);
      const cramReviewHandler = require('../src/handlers/cramReviewHandler');
      const origWebAppUrl = process.env.WEBAPP_URL;
      process.env.WEBAPP_URL = 'https://quizbot.example.com';

      let editedOpts = null;
      const mockCtx = {
        chat: { id: STUDENT_UID, type: 'private' },
        from: { id: STUDENT_UID },
        callbackQuery: { id: 'cb_1', data: 'cram_start_ugc_1', message: { message_id: 10 } },
        telegram: {
          callApi: async () => { throw new Error('400: Bad Request: INPUT_MEDIA_WIDGET_NOT_ALLOWED'); },
        },
        answerCbQuery: async () => true,
        editMessageText: async (_txt, opts) => { editedOpts = opts; return true; },
      };

      try {
        await cramReviewHandler.launchFlashcardReview(mockCtx, 'ugc', '1', [
          { question: 'Q1?', answer: 'A1', options: ['A1', 'B1'] },
        ], { subjectName: 'Test', blockName: 'B1' });
        const flatBtns = (editedOpts?.reply_markup?.inline_keyboard || []).flat();
        assert.ok(flatBtns.some(b => b.web_app && b.web_app.url.includes('/widget/')), 'Flashcard fallback MUST include WebApp button');
      } finally {
        if (origWebAppUrl === undefined) delete process.env.WEBAPP_URL;
        else process.env.WEBAPP_URL = origWebAppUrl;
        await featureFlagService.setFeatureState('FEATURE_BLITZ_FLASHCARD', origBlitzState).catch(() => {});
        widgetService.markSendWidgetNotAllowed(0);
      }
    });

    await runTest('8.4: Production CORS bypass on /widget & index.js polling allowedUpdates', async () => {
      const cors = require('cors');
      const app = express();
      const globalCors = cors({ origin: false });
      app.use((req, res, next) => (req.path.startsWith('/widget') ? next() : globalCors(req, res, next)));
      app.use('/widget', widgetServer);
      const srv = http.createServer(app);
      await new Promise(resolve => srv.listen(0, resolve));
      try {
        const res = await fetch(`http://127.0.0.1:${srv.address().port}/widget/query`, {
          method: 'OPTIONS',
          headers: { Origin: 'https://web.telegram.org' },
        });
        assert.strictEqual(res.status, 204);
        assert.strictEqual(res.headers.get('access-control-allow-origin'), 'https://web.telegram.org');
      } finally {
        srv.close();
      }

      const indexSrc = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
      assert.ok(indexSrc.includes('bot.launch({ dropPendingUpdates: false, allowedUpdates: ALLOWED_UPDATES })'), 'Polling mode must pass allowedUpdates with widget_query');
    });

    console.log(`\n========================================`);
    console.log(`Test Results: ${passedTests}/${totalTests} passed`);
    console.log(`========================================\n`);

    if (passedTests !== totalTests) {
      process.exit(1);
    }
    console.log('🎉 ALL WEATHER WIDGET TESTS PASSED CLEANLY!\n');
  } finally {
    featureFlagService.setAdminList(origAdmins);
    if (Array.isArray(config.ADMIN_IDS)) {
      config.ADMIN_IDS.length = 0;
      config.ADMIN_IDS.push(...origConfigAdminIds);
    }
    await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', origSmartWeatherState).catch(() => {});
    await featureFlagService.setFeatureState('FEATURE_WEATHER_WIDGET', origWeatherWidgetState).catch(() => {});
    await featureFlagService.setFeatureState('FEATURE_WIDGET_ENGINE', origWidgetEngineState).catch(() => {});
    weatherService.setWeatherFetcherForTests(null);
    weatherService.clearWeatherCache();
    weatherAlertDispatcher.clearLocalWeatherDedupe();
    weatherRepository.resetForTests();
    weatherRepository.setMemoryOnlyMode(false);
    holidayService.resetForTests();
    holidayService.setMemoryOnlyMode(false);
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
