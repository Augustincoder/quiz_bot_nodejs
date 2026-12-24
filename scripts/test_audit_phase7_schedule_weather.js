'use strict';

/**
 * Audit Phase 7 Behavioral Regression Suite
 * Covers: BUG-010, BUG-011, SCH-001..SCH-010, WTH-01..WTH-05
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function run() {
  console.log('🧪 Running Audit Phase 7 Schedule & Weather Regression Suite...\n');
  let passed = 0;

  async function test(name, fn) {
    await fn();
    passed++;
    console.log(`  ✅ [PASS] ${name}`);
  }

  // 1. BUG-010: No forced span=2 for Jismoniy madaniyat / weight > 1 in JS & Rust renderers
  await test('BUG-010: JS imageService & Rust renderer do not force span=2 by subject name or weight', async () => {
    const imgSrc = fs.readFileSync(path.join(__dirname, '../src/services/imageService.js'), 'utf8');
    const rustSrc = fs.readFileSync(path.join(__dirname, '../rust-core/src/renderer/mod.rs'), 'utf8');

    assert.strictEqual(imgSrc.includes("jismoniy madaniyat"), false, 'imageService must not hardcode jismoniy madaniyat span=2');
    assert.strictEqual(imgSrc.includes('(lesson.weight > 1) ? lesson.weight : 1'), false, 'imageService must not overwrite span with weight');
    assert.strictEqual(rustSrc.includes('jismoniy madaniyat'), false, 'Rust renderer must not hardcode jismoniy madaniyat span=2');
    assert.strictEqual(rustSrc.includes('if lesson.weight > 1'), false, 'Rust renderer must not overwrite span with weight');
  });

  // 2. BUG-011: weatherService clears _inFlightFetch in outer finally (including Redis hit)
  await test('BUG-011: weatherService clears _inFlightFetch even on Redis cache hit', async () => {
    const weatherSrc = fs.readFileSync(path.join(__dirname, '../src/services/weatherService.js'), 'utf8');
    assert.ok(weatherSrc.includes('// BUG-011: Always clear _inFlightFetch'), 'BUG-011 outer finally comment/guard present');

    const weatherService = require('../src/services/weatherService');
    weatherService.clearWeatherCache();
    let calls = 0;
    weatherService.setWeatherFetcherForTests(async () => {
      calls++;
      return {
        hourly: {
          time: ['2026-12-19T08:00', '2026-12-19T09:00'],
          temperature_2m: [5, 7],
          apparent_temperature: [4, 6],
          relative_humidity_2m: [60, 55],
          precipitation_probability: [10, 10],
          precipitation: [0, 0],
          rain: [0, 0],
          snowfall: [0, 0],
          weather_code: [1, 1],
          wind_speed_10m: [12, 14],
          wind_gusts_10m: [20, 22],
          visibility: [10000, 10000],
        },
        daily: { temperature_2m_min: [2], temperature_2m_max: [10], sunrise: ['07:40'], sunset: ['17:00'] },
      };
    });

    try {
      const f1 = await weatherService.getTashkentForecast(true);
      assert.ok(f1._meta && f1._meta.source === 'live' && f1._meta.fetchedAt > 0);
      const fresh = weatherService.getWeatherFreshness();
      assert.strictEqual(fresh.source, 'live');
      assert.strictEqual(fresh.isStale, false);

      const f2 = await weatherService.getTashkentForecast(true);
      assert.strictEqual(calls, 2, 'Subsequent forceRefresh must fetch fresh data (_inFlightFetch not stuck)');
      assert.ok(f2._meta.fetchedAt >= f1._meta.fetchedAt);
    } finally {
      weatherService.setWeatherFetcherForTests(null);
      weatherService.clearWeatherCache();
    }
  });

  // 3. SCH-002, SCH-007, SCH-008: AcademicCalendar
  await test('SCH-002, SCH-007, SCH-008: AcademicCalendar week parity filtering & Sunday workday override', async () => {
    const {
      getAcademicWeekParity,
      filterLessonsByWeekParity,
      evaluateAcademicDayStatus,
    } = require('../src/domain/schedule/AcademicCalendar');

    assert.strictEqual(getAcademicWeekParity('2026-09-01', '2026-09-01'), 'toq');
    assert.strictEqual(getAcademicWeekParity('2026-09-08', '2026-09-01'), 'juft');
    assert.strictEqual(getAcademicWeekParity('2026-09-15', '2026-09-01'), 'toq');

    const lessons = [
      { subject: 'Toq fan', weekParity: 'toq' },
      { subject: 'Juft fan', weekParity: 'juft' },
      { subject: 'Har hafta', weekParity: 'all' },
    ];
    assert.strictEqual(filterLessonsByWeekParity(lessons, 'toq').length, 2);
    assert.strictEqual(filterLessonsByWeekParity(lessons, 'juft').length, 2);
    assert.ok(filterLessonsByWeekParity(lessons, 'toq').some((l) => l.subject === 'Toq fan'));
    assert.ok(filterLessonsByWeekParity(lessons, 'juft').some((l) => l.subject === 'Juft fan'));

    // Sunday with workday override MUST be a study day
    const sunOverride = evaluateAcademicDayStatus('2026-12-20', { isWorkdayOverride: true, isDayOff: false });
    assert.strictEqual(sunOverride.isSunday, true);
    assert.strictEqual(sunOverride.isStudyDay, true);
    assert.strictEqual(sunOverride.isDayOff, false);
  });

  // 4. SCH-003, SCH-005, SCH-006, SCH-009
  await test('SCH-003/005/006/009: subgroup/parity diff, 09:30 priority, 12:40 break, manual override', async () => {
    const { diffGroupSchedules } = require('../src/services/scheduleDiffService');
    const oldSched = { 0: { 1: [{ subject: 'Math', teacher: 'Ali', room: '101', subgroup: '1', weekParity: 'toq' }] } };
    const newSched = { 0: { 1: [{ subject: 'Math', teacher: 'Ali', room: '101', subgroup: '2', weekParity: 'juft' }] } };
    const diffs = diffGroupSchedules(oldSched, newSched);
    assert.strictEqual(diffs.length, 1);
    const kinds = diffs[0].changes.map((c) => c.kind);
    assert.ok(kinds.includes('SUBGROUP_CHANGED'));
    assert.ok(kinds.includes('WEEK_PARITY_CHANGED'));

    // SCH-005: At 09:30 (570 min), period 2 (09:30-10:50 ACTIVE) beats period 1 (08:00-09:20 JUST_FINISHED)
    const { detectCurrentActiveLesson } = require('../src/services/edupage/smartScheduleHelper');
    const today = {
      1: [{ subject: 'Fizika', startTime: '08:00', endTime: '09:20' }],
      2: [{ subject: 'Matematika', startTime: '09:30', endTime: '10:50' }],
    };
    const active = detectCurrentActiveLesson(today, 9 * 60 + 30);
    assert.strictEqual(active.period, 2);
    assert.strictEqual(active.subject, 'Matematika');
    assert.strictEqual(active.state, 'IN_PROGRESS');
    assert.strictEqual(active.subState, 'ACTIVE');

    // SCH-006: 12:40 (760 min) on Monday (dayOfWeek=0) is explicit BREAK before period 4
    const { getPeriodNowAndNext } = require('../src/handlers/scheduleHandler');
    const lunch = getPeriodNowAndNext(12 * 60 + 40, 0);
    assert.strictEqual(lunch.state, 'BREAK');
    assert.strictEqual(lunch.isBreak, true);
    assert.strictEqual(lunch.next.periodNum, 4);

    // SCH-009: Manual upload override window
    const indexer = require('../src/services/edupage/timetableIndexer');
    indexer.setManualUploadOverride(5000);
    assert.strictEqual(indexer.isManualUploadOverrideActive(), true);
    indexer.setManualUploadOverride(0);
    assert.strictEqual(indexer.isManualUploadOverrideActive(), false);
  });

  // 5. WTH-01, WTH-02, WTH-05
  await test('WTH-01/02/05: km/soat units, 22:58 snap rejection, tri-state room classification', async () => {
    const weatherSrc = fs.readFileSync(path.join(__dirname, '../src/services/weatherService.js'), 'utf8');
    assert.strictEqual(weatherSrc.includes('km/s`'), false);
    assert.strictEqual(/windSpeed\}?\s*km\/s(?!oat)/i.test(weatherSrc), false, 'Wind speed must use km/soat, never km/s');

    const weatherService = require('../src/services/weatherService');
    assert.strictEqual(weatherService.snapTo5MinuteInterval('22:58'), null, '22:58 must NOT wrap back to 22:00');
    assert.strictEqual(weatherService.snapTo5MinuteInterval('04:58'), null, '04:58 must return null');
    assert.strictEqual(weatherService.snapTo5MinuteInterval('06:43').snappedTime, '06:45');

    const { classifyRoomLocationType, classifyLessonAttendance } = require('../src/services/edupage/smartScheduleHelper');
    assert.strictEqual(classifyRoomLocationType('8-315-74'), 'PHYSICAL');
    assert.strictEqual(classifyRoomLocationType('Online'), 'REMOTE');
    assert.strictEqual(classifyRoomLocationType('Zoom'), 'REMOTE');
    assert.strictEqual(classifyRoomLocationType('?'), 'UNKNOWN');
    assert.strictEqual(classifyRoomLocationType(''), 'UNKNOWN');
    assert.strictEqual(classifyLessonAttendance({ subject: 'Moliya', room: '?' }), 'UNKNOWN');
    assert.strictEqual(classifyLessonAttendance({ subject: 'Moliya (Online)', room: '?' }), 'REMOTE');
    assert.strictEqual(classifyLessonAttendance({ subject: 'Moliya', room: '10-207' }), 'PHYSICAL');
  });

  // 6. SCH-008: Observance on Sunday remains a day off via AcademicCalendar
  await test('SCH-008: holidayService keeps observance on Sunday as day off', async () => {
    const holidayService = require('../src/services/holidayService');
    // 2026-12-20 is a Sunday
    const status = holidayService.evaluateDateStatus('2026-12-20', [
      { id: 999, type: 'observance', title: 'Test Sunday Observance', emoji: '🎉', start_date: '2026-12-20', end_date: '2026-12-20', is_active: true },
    ]);
    assert.strictEqual(status.isSunday, true);
    assert.strictEqual(status.isObservance, true);
    assert.strictEqual(status.isDayOff, true, 'Sunday observance must remain isDayOff=true');
    const nextStudy = holidayService.getNextStudyDay('2026-12-19', [
      { id: 999, type: 'observance', title: 'Test Sunday Observance', emoji: '🎉', start_date: '2026-12-20', end_date: '2026-12-20', is_active: true },
    ]);
    assert.strictEqual(nextStudy.dateIso, '2026-12-21', 'Next study day after Saturday must skip Sunday observance to Monday');
  });

  // 7. SCH-002/004/007/010 wiring verification
  await test('SCH-002/004/007/010: AcademicCalendar wired into runtime + String room IDs + removed group reconciliation', async () => {
    const schedSrc = fs.readFileSync(path.join(__dirname, '../src/services/scheduleService.js'), 'utf8');
    assert.ok(schedSrc.includes('filterLessonsByWeekParity'), 'scheduleService must filter by week parity');
    assert.ok(schedSrc.includes('getAcademicWeekParity'), 'scheduleService must compute academic week parity');

    const dispSrc = fs.readFileSync(path.join(__dirname, '../src/services/smartScheduleDispatcher.js'), 'utf8');
    assert.ok(dispSrc.includes('evaluateAcademicDayStatus'), 'smartScheduleDispatcher must honor AcademicCalendar');

    const idxSrc = fs.readFileSync(path.join(__dirname, '../src/services/edupage/timetableIndexer.js'), 'utf8');
    assert.ok(idxSrc.includes('set.add(String(rid))'), 'timetableIndexer must normalize room IDs to String');
    assert.ok(idxSrc.includes('occupied.has(String(id))'), 'timetableIndexer must compare room IDs as String');

    const diffSrc = fs.readFileSync(path.join(__dirname, '../src/services/scheduleDiffService.js'), 'utf8');
    assert.ok(diffSrc.includes("reason: 'schedule_removed'"), 'scheduleDiffService must reconcile disappeared group schedules');

    // Regression: ensure nextSnapshots is declared BEFORE its first usage (no TDZ ReferenceError)
    const declIdx = diffSrc.indexOf('const nextSnapshots = new Map()');
    const firstUseIdx = diffSrc.indexOf('nextSnapshots.');
    assert.ok(declIdx !== -1 && firstUseIdx > declIdx, 'nextSnapshots must be declared before first access');
  });

  // 8. Open-Meteo HTTP 503 resilience: stale fallback, cooldown backoff, throttled alerts
  await test('WTH-503: stale fallback suppresses errorReporter spam, cold-start errors are throttled without tripping circuit breaker', async () => {
    const weatherService = require('../src/services/weatherService');
    const errorReporter = require('../src/services/errorReporterService');

    const reports = [];
    const origReport = errorReporter.report;
    errorReporter.report = async (err, ctx) => {
      reports.push({ message: err?.message, ctx });
      return true;
    };

    const sampleForecast = {
      hourly: {
        time: ['2026-12-24T21:00'],
        temperature_2m: [3],
        apparent_temperature: [0],
        relative_humidity_2m: [70],
        precipitation_probability: [15],
        precipitation: [0],
        rain: [0],
        snowfall: [0],
        weather_code: [3],
        wind_speed_10m: [10],
        wind_gusts_10m: [16],
        visibility: [10000],
      },
      daily: { temperature_2m_min: [0], temperature_2m_max: [6], sunrise: ['07:45'], sunset: ['17:02'] },
    };

    try {
      weatherService.clearWeatherCache();

      // A. Warm L1 cache, then simulate 503 — must serve stale and send ZERO error reports
      let shouldFail = false;
      let fetchCalls = 0;
      weatherService.setWeatherFetcherForTests(async () => {
        fetchCalls++;
        if (shouldFail) {
          const e = new Error('Open-Meteo HTTP 503');
          e.httpStatus = 503;
          e.isUpstreamWeatherError = true;
          throw e;
        }
        return JSON.parse(JSON.stringify(sampleForecast));
      });

      const warm = await weatherService.getTashkentForecast(true);
      assert.strictEqual(warm._meta.source, 'live');
      assert.strictEqual(fetchCalls, 1);

      shouldFail = true;
      const stale = await weatherService.getTashkentForecast(true);
      assert.ok(stale && stale.hourly, 'Should return stale L1 forecast on 503');
      assert.strictEqual(weatherService.getWeatherFreshness().source, 'l1_stale');
      assert.strictEqual(reports.length, 0, 'Stale fallback must NOT trigger errorReporter');

      // Immediate non-forced call must respect cooldown and NOT re-hit Open-Meteo
      const staleCached = await weatherService.getTashkentForecast(false);
      assert.ok(staleCached && staleCached.hourly);
      assert.strictEqual(fetchCalls, 2, 'Subsequent call during stale cooldown must not hammer Open-Meteo');

      // B. Cold start (no cache) + repeated 503s:
      //    - 1st failure: suppressed (transient)
      //    - 2nd failure: reported once WITHOUT featureKey (no circuit breaker kill)
      //    - 3rd failure: suppressed by 30m cooldown
      weatherService.clearWeatherCache();
      await assert.rejects(() => weatherService.getTashkentForecast(true), /Open-Meteo HTTP 503/);
      assert.strictEqual(reports.length, 0, 'First transient cold-start 503 must not alert admin');

      await assert.rejects(() => weatherService.getTashkentForecast(true), /Open-Meteo HTTP 503/);
      assert.strictEqual(reports.length, 1, 'Second consecutive cold-start 503 must report once');
      assert.strictEqual(reports[0].ctx.source, 'weatherService.fetch');
      assert.strictEqual(reports[0].ctx.featureKey, undefined, 'Transient upstream 503 must NOT pass featureKey to circuit breaker');

      await assert.rejects(() => weatherService.getTashkentForecast(true), /Open-Meteo HTTP 503/);
      assert.strictEqual(reports.length, 1, 'Third 503 within cooldown must be suppressed');

      // Non-forced call while in failure backoff must fail fast without calling fetcher
      const beforeBackoffCalls = fetchCalls;
      await assert.rejects(() => weatherService.getTashkentForecast(false), /Open-Meteo HTTP 503/);
      assert.strictEqual(fetchCalls, beforeBackoffCalls, 'Failure backoff must skip redundant fetcher calls');

      assert.strictEqual(
        weatherService.isUpstreamWeatherError(new Error('Open-Meteo HTTP 503')),
        true,
        'isUpstreamWeatherError must recognize Open-Meteo HTTP 503'
      );
      assert.strictEqual(
        weatherService.isUpstreamWeatherError(new Error('TypeError: Cannot read properties of undefined')),
        false,
        'isUpstreamWeatherError must not swallow real bugs'
      );
    } finally {
      errorReporter.report = origReport;
      weatherService.setWeatherFetcherForTests(null);
      weatherService.clearWeatherCache();
    }
  });

  console.log(`\n🎉 ALL PHASE 7 SCHEDULE & WEATHER TESTS PASSED (${passed} suites)!`);
}

run().catch((err) => {
  console.error('\n❌ Phase 7 test failed:', err);
  process.exit(1);
});
