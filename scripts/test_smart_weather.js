'use strict';

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456:dummy_test_token';

const assert = require('assert');
const weatherService = require('../src/services/weatherService');
const weatherRepository = require('../src/repositories/weatherRepository');
const weatherAlertDispatcher = require('../src/services/weatherAlertDispatcher');
const weatherHandler = require('../src/handlers/weatherHandler');
const holidayService = require('../src/services/holidayService');
const featureFlagService = require('../src/services/featureFlagService');
const errorReporter = require('../src/services/errorReporterService');
const dbService = require('../src/services/dbService');
const scheduleService = require('../src/services/scheduleService');
const keyboards = require('../src/keyboards/keyboards');
const config = require('../src/config/config');

console.log('🧪 Starting Smart Student Weather Alert Architecture Test Suite...\n');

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
  holidayService.setMemoryOnlyMode(true);
  holidayService.resetForTests();
  weatherService.clearWeatherCache();
  weatherAlertDispatcher.clearLocalWeatherDedupe();

  const origAdmins = featureFlagService.getAdminList();
  const origConfigAdminIds = Array.isArray(config.ADMIN_IDS) ? [...config.ADMIN_IDS] : [];
  const origFlagState = featureFlagService.getFeatureState('FEATURE_SMART_WEATHER') || featureFlagService.STATES.ADMIN_ONLY;
  const ADMIN_UID = 910001;
  const STUDENT_UID = 910002;

  try {
    featureFlagService.setAdminList([ADMIN_UID]);
    if (Array.isArray(config.ADMIN_IDS) && !config.ADMIN_IDS.includes(ADMIN_UID)) {
      config.ADMIN_IDS.push(ADMIN_UID);
    }
    await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.ADMIN_ONLY);

    // =======================================================================
    // Suite 1: WMO Code Interpretation & Hazard Detection
    // =======================================================================
    console.log('--- Suite 1: WMO Code Interpretation & Hazard Detection ---');

    await runTest('1.1: WMO codes map rain, snow, freezing rain, fog, storm, and clear sky', () => {
      assert.strictEqual(weatherService.interpretWmoCode(0).emoji, '☀️');
      assert.strictEqual(weatherService.interpretWmoCode(45).isFog, true);
      assert.strictEqual(weatherService.interpretWmoCode(63).isRain, true);
      assert.strictEqual(weatherService.interpretWmoCode(66).isFreezing, true);
      assert.strictEqual(weatherService.interpretWmoCode(73).isSnow, true);
      assert.strictEqual(weatherService.interpretWmoCode(95).isStorm, true);
    });

    await runTest('1.2: detectHazards flags snow, fog, rain, strong wind, and extreme cold', () => {
      const hazards = weatherService.detectHazards({
        temp: -7,
        feelsLike: -12,
        precipProb: 80,
        precipitation: 2.5,
        rain: 0,
        snowfall: 1.8,
        windSpeed: 32,
        windGusts: 48,
        visibility: 450,
        weatherCode: 73,
        condition: weatherService.interpretWmoCode(73),
      });
      const codes = hazards.map((h) => h.code);
      assert.ok(codes.includes('SNOW'));
      assert.ok(codes.includes('FOG'));
      assert.ok(codes.includes('STRONG_WIND'));
      assert.ok(codes.includes('EXTREME_COLD'));
    });

    // =======================================================================
    // Suite 2: Sudden Temperature Drop & Shift Commute Analysis
    // =======================================================================
    console.log('\n--- Suite 2: Sudden Temperature Drop & Shift Commute Analysis ---');

    await runTest('2.1: +8C arrival -> +2C dismissal triggers SUDDEN_DROP (6C >= 5C)', () => {
      const forecast = buildMockForecast('2026-12-09', {
        8: { temp: 8, feelsLike: 6, weatherCode: 1 },
        12: { temp: 2, feelsLike: -1, weatherCode: 3 },
      });
      const analysis = weatherService.analyzeCommuteWeather(forecast, {
        dateIso: '2026-12-09',
        arrivalMin: 8 * 60,
        dismissalMin: 12 * 60 + 20,
        nowMin: 11 * 60 + 50,
        tempDropThresholdC: 5,
      });
      assert.strictEqual(analysis.dropAnalysis.isSuddenDrop, true);
      assert.ok(analysis.hazards.some((h) => h.code === 'SUDDEN_DROP'));
    });

    await runTest('2.2: Crossing freezing point (+2C -> -1C) triggers SUDDEN_DROP', () => {
      const forecast = buildMockForecast('2026-12-09', {
        8: { temp: 2, feelsLike: 0 },
        12: { temp: -1, feelsLike: -4 },
      });
      const analysis = weatherService.analyzeCommuteWeather(forecast, {
        dateIso: '2026-12-09',
        arrivalMin: 8 * 60,
        dismissalMin: 12 * 60,
        nowMin: 11 * 60 + 30,
        tempDropThresholdC: 5,
      });
      assert.strictEqual(analysis.dropAnalysis.crossedFreezing, true);
      assert.strictEqual(analysis.dropAnalysis.isSuddenDrop, true);
    });

    await runTest('2.3: Mild change (+10C -> +8C) does NOT trigger SUDDEN_DROP', () => {
      const forecast = buildMockForecast('2026-12-09', {
        8: { temp: 10, feelsLike: 9 },
        12: { temp: 8, feelsLike: 7 },
      });
      const analysis = weatherService.analyzeCommuteWeather(forecast, {
        dateIso: '2026-12-09',
        arrivalMin: 8 * 60,
        dismissalMin: 12 * 60,
        nowMin: 11 * 60 + 30,
        tempDropThresholdC: 5,
      });
      assert.strictEqual(analysis.dropAnalysis.isSuddenDrop, false);
      assert.strictEqual(analysis.hasAlertCondition, false);
    });

    await runTest('2.4: Clothing & umbrella advice includes winter, rain, and cooling tips', () => {
      const advice = weatherService.getSmartClothingAdvice(
        { temp: -1, feelsLike: -4 },
        -3,
        [{ code: 'RAIN' }, { code: 'SNOW' }],
        6
      );
      assert.ok(advice.includes('kurtka'));
      assert.ok(advice.includes('Soyabon'));
      assert.ok(advice.includes('6°C'));
    });

    // =======================================================================
    // Suite 3: Weather Repository & Time Snapping
    // =======================================================================
    console.log('\n--- Suite 3: Weather Settings Repository & Time Snapping ---');

    await runTest('3.1: Defaults are 90m pre-class, 30m pre-dismissal, 5C drop, always mode', async () => {
      const prefs = await weatherRepository.getUserWeatherSettings(777001);
      assert.strictEqual(prefs.weather_enabled, true);
      assert.strictEqual(prefs.pre_class_offset_min, 90);
      assert.strictEqual(prefs.pre_dismissal_offset_min, 30);
      assert.strictEqual(prefs.temp_drop_threshold_c, 5);
      assert.strictEqual(prefs.pre_dismissal_mode, 'always');
    });

    await runTest('3.2: Upsert updates custom times & offsets and invalidates cache', async () => {
      await weatherRepository.upsertUserWeatherSettings(777001, {
        pre_class_mode: 'custom_time',
        custom_morning_time: '06:15',
        custom_afternoon_time: '11:10',
        pre_dismissal_mode: 'alerts_only',
        temp_drop_threshold_c: 3,
      });
      const prefs = await weatherRepository.getUserWeatherSettings(777001);
      assert.strictEqual(prefs.pre_class_mode, 'custom_time');
      assert.strictEqual(prefs.custom_morning_time, '06:15');
      assert.strictEqual(prefs.custom_afternoon_time, '11:10');
      assert.strictEqual(prefs.pre_dismissal_mode, 'alerts_only');
      assert.strictEqual(prefs.temp_drop_threshold_c, 3);
    });

    await runTest('3.3: snapTo5MinuteInterval validates 05:00-22:00 and snaps to 5m', () => {
      const s1 = weatherService.snapTo5MinuteInterval('06:43');
      assert.strictEqual(s1.isExact5, false);
      assert.strictEqual(s1.snappedTime, '06:45');
      const s2 = weatherService.snapTo5MinuteInterval('11:20');
      assert.strictEqual(s2.isExact5, true);
      assert.strictEqual(s2.snappedTime, '11:20');
      assert.strictEqual(weatherService.snapTo5MinuteInterval('03:00'), null);
      assert.strictEqual(weatherService.snapTo5MinuteInterval('invalid'), null);
    });

    // =======================================================================
    // Suite 4: Feature Flag Governance & Circuit Breaker
    // =======================================================================
    console.log('\n--- Suite 4: Feature Flag Governance & Circuit Breaker ---');

    await runTest('4.1: FEATURE_SMART_WEATHER defaults to ADMIN_ONLY and gates properly', async () => {
      assert.strictEqual(featureFlagService.getFeatureState('FEATURE_SMART_WEATHER'), featureFlagService.STATES.ADMIN_ONLY);
      assert.strictEqual(await featureFlagService.isFeatureEnabled('FEATURE_SMART_WEATHER', ADMIN_UID), true);
      assert.strictEqual(await featureFlagService.isFeatureEnabled('FEATURE_SMART_WEATHER', STUDENT_UID), false);
    });

    await runTest('4.2: Circuit breaker auto-downgrades FEATURE_SMART_WEATHER on 3 errors', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      for (let i = 0; i < 3; i++) {
        await errorReporter.report(new Error(`Weather err ${i}`), {
          source: 'test_smart_weather',
          featureKey: 'FEATURE_SMART_WEATHER',
        });
      }
      assert.strictEqual(featureFlagService.getFeatureState('FEATURE_SMART_WEATHER'), featureFlagService.STATES.ADMIN_ONLY);
      featureFlagService.resetFeatureBreaker('FEATURE_SMART_WEATHER', featureFlagService.STATES.ADMIN_ONLY);
    });

    // =======================================================================
    // Suite 5: Smart Weather Dispatcher Integration
    // =======================================================================
    console.log('\n--- Suite 5: Smart Weather Dispatcher Integration ---');

    await runTest('5.1: 1st shift fires at 06:30 (90m before 08:00) once & 11:50 (30m before 12:20) with snow+drop', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      weatherAlertDispatcher.clearLocalWeatherDedupe();
      const uid = 920001;
      await weatherRepository.upsertUserWeatherSettings(uid, {
        weather_enabled: true,
        pre_class_mode: 'offset_before_first',
        pre_class_offset_min: 90,
        pre_dismissal_offset_min: 30,
        pre_dismissal_mode: 'always',
        temp_drop_threshold_c: 5,
      });

      const forecast = buildMockForecast('2026-12-09', {
        6: { temp: 4, feelsLike: 1, weatherCode: 1 },
        8: { temp: 6, feelsLike: 4, weatherCode: 1 },
        11: { temp: -1, feelsLike: -5, weatherCode: 73, snowfall: 1.5, visibility: 600 },
        12: { temp: -2, feelsLike: -6, weatherCode: 73, snowfall: 2.0, visibility: 500 },
      });

      const sent = [];
      const mockBot = { telegram: { sendMessage: async (id, text) => sent.push({ id, text }) } };
      const origSubs = dbService.getAllActiveScheduleSubscribers;
      const origSched = scheduleService.getGroupScheduleForDay;

      dbService.getAllActiveScheduleSubscribers = async () => [{ telegram_id: uid, group_name: 'BHA-56/24i' }];
      scheduleService.getGroupScheduleForDay = () => [
        { period: 1, subject: 'Moliya', startTime: '08:00', endTime: '09:20' },
        { period: 3, subject: 'Audit', startTime: '11:00', endTime: '12:20' },
      ];

      try {
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T06:30:00+05:00'),
          forecastOverride: forecast,
        });
        assert.strictEqual(sent.length, 1);
        assert.ok(sent[0].text.includes('O‘qishga chiqishdan oldingi ob-havo'));

        // Duplicate tick at 06:35 must be deduped
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T06:35:00+05:00'),
          forecastOverride: forecast,
        });
        assert.strictEqual(sent.length, 1);

        // Pre-dismissal at 11:50 (30 min before 12:20)
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T11:50:00+05:00'),
          forecastOverride: forecast,
        });
        assert.strictEqual(sent.length, 2);
        assert.ok(sent[1].text.includes('Dars tugashiga 30 daqiqa qoldi'));
        assert.ok(sent[1].text.includes('Qor'));
        assert.ok(sent[1].text.includes('keskin tushib ketdi'));
      } finally {
        dbService.getAllActiveScheduleSubscribers = origSubs;
        scheduleService.getGroupScheduleForDay = origSched;
      }
    });

    await runTest('5.2: 2nd shift fires at 11:30 (90m before 13:00) & 16:50 (30m before 17:20)', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      weatherAlertDispatcher.clearLocalWeatherDedupe();
      const uid = 920002;
      await weatherRepository.upsertUserWeatherSettings(uid, { weather_enabled: true });

      const forecast = buildMockForecast('2026-12-09', {
        11: { temp: 7, weatherCode: 2 },
        13: { temp: 8, weatherCode: 2 },
        16: { temp: 1, weatherCode: 61, rain: 1.5, precipProb: 80 },
        17: { temp: 0, weatherCode: 61, rain: 1.5, precipProb: 80 },
      });

      const sent = [];
      const mockBot = { telegram: { sendMessage: async (id, text) => sent.push({ id, text }) } };
      const origSubs = dbService.getAllActiveScheduleSubscribers;
      const origSched = scheduleService.getGroupScheduleForDay;

      dbService.getAllActiveScheduleSubscribers = async () => [{ telegram_id: uid, group_name: 'BHA-20' }];
      scheduleService.getGroupScheduleForDay = () => [
        { period: 4, subject: 'Iqtisod', startTime: '13:00', endTime: '14:20' },
        { period: 6, subject: 'Statistika', startTime: '16:00', endTime: '17:20' },
      ];

      try {
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T11:30:00+05:00'),
          forecastOverride: forecast,
        });
        assert.strictEqual(sent.length, 1);
        assert.ok(sent[0].text.includes('2-smena'));

        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T16:50:00+05:00'),
          forecastOverride: forecast,
        });
        assert.strictEqual(sent.length, 2);
        assert.ok(sent[1].text.includes('30 daqiqa qoldi'));
      } finally {
        dbService.getAllActiveScheduleSubscribers = origSubs;
        scheduleService.getGroupScheduleForDay = origSched;
      }
    });

    await runTest('5.3: alerts_only mode skips calm dismissal and fires on rain/drop', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      weatherAlertDispatcher.clearLocalWeatherDedupe();
      const uid = 920003;
      await weatherRepository.upsertUserWeatherSettings(uid, {
        pre_class_enabled: false,
        pre_dismissal_enabled: true,
        pre_dismissal_mode: 'alerts_only',
      });

      const calmForecast = buildMockForecast('2026-12-09', { 8: { temp: 10 }, 12: { temp: 9 } });
      const sent = [];
      const mockBot = { telegram: { sendMessage: async (id, text) => sent.push({ id, text }) } };
      const origSubs = dbService.getAllActiveScheduleSubscribers;
      const origSched = scheduleService.getGroupScheduleForDay;
      dbService.getAllActiveScheduleSubscribers = async () => [{ telegram_id: uid, group_name: 'BHA-56/24i' }];
      scheduleService.getGroupScheduleForDay = () => [
        { period: 1, subject: 'Moliya', startTime: '08:00', endTime: '09:20' },
        { period: 3, subject: 'Audit', startTime: '11:00', endTime: '12:20' },
      ];

      try {
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T11:50:00+05:00'),
          forecastOverride: calmForecast,
        });
        assert.strictEqual(sent.length, 0, 'Calm day in alerts_only mode must not send');

        const stormForecast = buildMockForecast('2026-12-09', {
          8: { temp: 10 },
          11: { temp: 2, weatherCode: 63, rain: 3, precipProb: 90 },
          12: { temp: 1, weatherCode: 63, rain: 3, precipProb: 90 },
        });
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T11:50:00+05:00'),
          forecastOverride: stormForecast,
        });
        assert.strictEqual(sent.length, 1, 'Rainy/drop day in alerts_only mode must alert');
      } finally {
        dbService.getAllActiveScheduleSubscribers = origSubs;
        scheduleService.getGroupScheduleForDay = origSched;
      }
    });

    await runTest('5.4: Holiday (2026-12-08) & Sunday suppress weather alerts and ADMIN_ONLY makes 0 API calls', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_HOLIDAYS', featureFlagService.STATES.PUBLIC);
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      weatherAlertDispatcher.clearLocalWeatherDedupe();

      let fetchCalls = 0;
      weatherService.setWeatherFetcherForTests(async () => {
        fetchCalls++;
        return buildMockForecast('2026-12-08');
      });

      const sent = [];
      const mockBot = { telegram: { sendMessage: async (id, text) => sent.push({ id, text }) } };
      const origSubs = dbService.getAllActiveScheduleSubscribers;
      const origSched = scheduleService.getGroupScheduleForDay;
      dbService.getAllActiveScheduleSubscribers = async () => [{ telegram_id: STUDENT_UID, group_name: 'BHA-56/24i' }];
      scheduleService.getGroupScheduleForDay = () => [{ period: 1, subject: 'Moliya', startTime: '08:00', endTime: '09:20' }];

      try {
        // Constitution Day (2026-12-08) -> skipped
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-08T06:30:00+05:00'),
        });
        assert.strictEqual(sent.length, 0);

        // Sunday (2026-12-13) -> skipped with 0 API calls
        const beforeSun = fetchCalls;
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-13T06:30:00+05:00'),
        });
        assert.strictEqual(fetchCalls, beforeSun);

        // ADMIN_ONLY with non-admin student -> 0 API calls
        await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.ADMIN_ONLY);
        const beforeAdminOnly = fetchCalls;
        await weatherAlertDispatcher.runWeatherIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-09T06:30:00+05:00'),
        });
        assert.strictEqual(fetchCalls, beforeAdminOnly);
      } finally {
        weatherService.setWeatherFetcherForTests(null);
        dbService.getAllActiveScheduleSubscribers = origSubs;
        scheduleService.getGroupScheduleForDay = origSched;
      }
    });

    // =======================================================================
    // Suite 6: Interactive Handler & Keyboard Tests
    // =======================================================================
    console.log('\n--- Suite 6: Interactive Handler & Keyboard Tests ---');

    await runTest('6.1: /obhavo renders live weather card and getTimetableInlineKeyboard gates button', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.ADMIN_ONLY);
      const kbOff = keyboards.getTimetableInlineKeyboard('BHA-56/24i', STUDENT_UID);
      assert.ok(!kbOff.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'weather_live'));

      await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', featureFlagService.STATES.PUBLIC);
      const kbOn = keyboards.getTimetableInlineKeyboard('BHA-56/24i', STUDENT_UID);
      assert.ok(kbOn.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'weather_live'));

      weatherService.clearWeatherCache();
      weatherService.setWeatherFetcherForTests(async () => buildMockForecast('2026-12-09', { 9: { temp: 5 } }));
      const origGetClass = dbService.getUserClass;
      dbService.getUserClass = async () => 'BHA-56/24i';
      let replyText = '';
      try {
        await weatherHandler.cmdWeatherLive({
          from: { id: STUDENT_UID },
          chat: { id: STUDENT_UID, type: 'private' },
          reply: async (t) => { replyText = t; },
        });
        assert.ok(replyText.includes('Aqlli Ob-havo Monitoringi'));
      } finally {
        weatherService.setWeatherFetcherForTests(null);
        dbService.getUserClass = origGetClass;
      }
    });

    await runTest('6.2: Custom weather time input handler snaps & persists time', async () => {
      let msg = '';
      await weatherHandler.onCustomWeatherTimeInput(
        {
          from: { id: 930001 },
          message: { text: '06:43' },
          session: {},
          reply: async (t) => { msg = t; },
        },
        'morning'
      );
      assert.ok(msg.includes('06:45'));
      const saved = await weatherRepository.getUserWeatherSettings(930001);
      assert.strictEqual(saved.custom_morning_time, '06:45');
      assert.strictEqual(saved.pre_class_mode, 'custom_time');
    });

    console.log(`\n========================================`);
    console.log(`Test Results: ${passedTests}/${totalTests} passed`);
    console.log(`========================================\n`);

    if (passedTests !== totalTests) {
      process.exit(1);
    }
    console.log('🎉 ALL SMART WEATHER TESTS PASSED CLEANLY!\n');
  } finally {
    featureFlagService.setAdminList(origAdmins);
    if (Array.isArray(config.ADMIN_IDS)) {
      config.ADMIN_IDS.length = 0;
      config.ADMIN_IDS.push(...origConfigAdminIds);
    }
    await featureFlagService.setFeatureState('FEATURE_SMART_WEATHER', origFlagState).catch(() => {});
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
