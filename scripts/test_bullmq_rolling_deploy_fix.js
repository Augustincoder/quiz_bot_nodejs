'use strict';

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456:test_rolling_deploy_token';
process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

console.log('🧪 Running BullMQ Rolling Deploy & Dispatcher Resilience Regression Suite...\n');

let total = 0;
let passed = 0;

async function runTest(name, fn) {
  total++;
  try {
    await fn();
    passed++;
    console.log(`  ✅ [PASS] ${name}`);
  } catch (err) {
    console.error(`  ❌ [FAIL] ${name}:`, err);
    process.exitCode = 1;
  }
}

async function main() {
  await runTest('1. gracefulShutdown does NOT globally pause BullMQ queues in Redis', () => {
    const indexSrc = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
    const shutdownStart = indexSrc.indexOf('async function gracefulShutdown(');
    const shutdownEnd = indexSrc.indexOf('process.once("SIGINT"', shutdownStart);
    assert(shutdownStart !== -1 && shutdownEnd !== -1, 'gracefulShutdown function must exist');
    const shutdownBody = indexSrc.slice(shutdownStart, shutdownEnd);

    assert(!shutdownBody.includes('broadcastQueue.pause('), 'gracefulShutdown must NOT call broadcastQueue.pause()');
    assert(!shutdownBody.includes('quizTimerQueue.pause('), 'gracefulShutdown must NOT call quizTimerQueue.pause()');
    assert(shutdownBody.includes('broadcastWorker?.close()'), 'gracefulShutdown must close local broadcastWorker');
    assert(shutdownBody.includes('quizTimerWorker?.close()'), 'gracefulShutdown must close local quizTimerWorker');
    assert(indexSrc.includes('ensureQueueResumed(broadcastQueue'), 'index.js must auto-resume broadcastQueue after boot');
    assert(indexSrc.includes('"*/5 5-23 * * *"'), 'intervalCron must cover 05:00-23:55 Tashkent');
  });

  await runTest('2. ensureQueueResumed resumes paused real queues and ignores active/dummy queues', async () => {
    const { ensureQueueResumed } = require('../src/jobs/queues');
    let resumeCalls = 0;

    const pausedQueue = {
      isDummy: false,
      isPaused: async () => true,
      resume: async () => { resumeCalls++; },
    };
    const resumed = await ensureQueueResumed(pausedQueue, 'testQueue');
    assert.strictEqual(resumed, true);
    assert.strictEqual(resumeCalls, 1);

    const activeQueue = {
      isDummy: false,
      isPaused: async () => false,
      resume: async () => { resumeCalls++; },
    };
    assert.strictEqual(await ensureQueueResumed(activeQueue, 'testQueue'), false);
    assert.strictEqual(resumeCalls, 1);

    const dummyQueue = { isDummy: true, isPaused: async () => true, resume: async () => { resumeCalls++; } };
    assert.strictEqual(await ensureQueueResumed(dummyQueue, 'dummy'), false);
    assert.strictEqual(resumeCalls, 1);
  });

  await runTest('3. initWorkers.isJobStale drops stale scheduled jobs and keeps fresh jobs', () => {
    const initWorkers = require('../src/jobs/workers');
    const { isJobStale, JOB_MAX_AGE_MS } = initWorkers;
    assert(typeof isJobStale === 'function', 'isJobStale must be exported');
    assert(JOB_MAX_AGE_MS['pre-end-bell'] === 15 * 60 * 1000);
    assert(JOB_MAX_AGE_MS['weather-alert'] === 2 * 60 * 60 * 1000);
    assert(JOB_MAX_AGE_MS['smart-briefing'] === 4 * 60 * 60 * 1000);

    const now = 1_800_000_000_000;
    assert.strictEqual(isJobStale({ timestamp: now - 16 * 60 * 1000 }, JOB_MAX_AGE_MS['pre-end-bell'], now), true);
    assert.strictEqual(isJobStale({ timestamp: now - 5 * 60 * 1000 }, JOB_MAX_AGE_MS['pre-end-bell'], now), false);
    assert.strictEqual(isJobStale({ timestamp: now - 3 * 60 * 60 * 1000 }, JOB_MAX_AGE_MS['weather-alert'], now), true);
    assert.strictEqual(isJobStale({ timestamp: now - 30 * 60 * 1000 }, JOB_MAX_AGE_MS['weather-alert'], now), false);
    assert.strictEqual(isJobStale({ timestamp: now - 5 * 60 * 60 * 1000 }, JOB_MAX_AGE_MS['smart-briefing'], now), true);
    assert.strictEqual(isJobStale({ timestamp: now - 60 * 60 * 1000 }, JOB_MAX_AGE_MS['smart-briefing'], now), false);
  });

  await runTest('4. scheduleRepository.getAllActiveScheduleSubscribers uses short 15s backoff (not 3m poisoning) when PG is offline', async () => {
    const pg = require('../src/lib/postgres');
    const origIsAvail = pg.isPostgresAvailable;
    const scheduleRepo = require('../src/repositories/scheduleRepository');

    scheduleRepo.invalidateSubscribersCache();
    pg.isPostgresAvailable = () => false;
    try {
      const first = await scheduleRepo.getAllActiveScheduleSubscribers();
      assert.deepStrictEqual(first, []);
      // Within 15s backoff, returns same cached [] reference for L1 efficiency
      const cached = await scheduleRepo.getAllActiveScheduleSubscribers();
      assert.strictEqual(first, cached);

      // Once invalidated/expired and PG recovers, retries PG immediately
      scheduleRepo.invalidateSubscribersCache();
      let queryCalled = false;
      pg.isPostgresAvailable = () => true;
      const origQuery = pg.query;
      pg.query = async () => {
        queryCalled = true;
        return {
          rows: [{ telegram_id: '12345', class_name: 'MI-15', is_banned: false, notify_mode: 'shift_aware' }],
        };
      };
      try {
        const second = await scheduleRepo.getAllActiveScheduleSubscribers();
        assert.strictEqual(queryCalled, true, 'Must retry PG instead of serving stale cached []');
        assert.strictEqual(second.length, 1);
      } finally {
        pg.query = origQuery;
      }
    } finally {
      pg.isPostgresAvailable = origIsAvail;
      scheduleRepo.invalidateSubscribersCache();
    }
  });

  await runTest('5. normalizePublicUrl prepends https:// for bare Northflank hostnames without altering http:// or t.me checks', () => {
    const { normalizePublicUrl } = require('../src/config/config');
    const { buildWidgetMessage, isValidWebAppUrl } = require('../src/services/widgetService');

    assert.strictEqual(
      normalizePublicUrl('p02--quiz-bot-nodejs-copy--hqhlj8nqhyp9.code.run/'),
      'https://p02--quiz-bot-nodejs-copy--hqhlj8nqhyp9.code.run'
    );
    assert.strictEqual(normalizePublicUrl('http://insecure.com'), 'http://insecure.com');
    assert.strictEqual(isValidWebAppUrl('http://insecure.com'), false);
    assert.strictEqual(isValidWebAppUrl('https://t.me/bot'), false);

    const built = buildWidgetMessage(
      'weather',
      { title: 'Toshkent' },
      'Ob-havo',
      null,
      {
        userId: 2014973670,
        featureEnabled: true,
        baseUrl: 'p02--quiz-bot-nodejs-copy--hqhlj8nqhyp9.code.run',
      }
    );
    assert(built.url.startsWith('https://p02--quiz-bot-nodejs-copy--hqhlj8nqhyp9.code.run/widget/'));
    assert(built.reply_markup.inline_keyboard[0][0].web_app.url.startsWith('https://'));
  });

  await runTest('6. weatherHandler computes todayIso without +5h double-shift at 20:00 Tashkent under TZ=UTC', async () => {
    const origTz = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      const weatherHandler = require('../src/handlers/weatherHandler');
      const result = await weatherHandler.buildUserWeatherContextAndPayload(2014973670, 'live', {
        nowOverride: new Date('2026-12-09T15:00:00.000Z'), // 20:00 Tashkent (Dec 9)
        groupName: 'MI-15',
        forecastOverride: {
          current: { temperature_2m: 5, apparent_temperature: 3, relative_humidity_2m: 60, weather_code: 0, wind_speed_10m: 5 },
          hourly: {
            time: ['2026-12-09T20:00'],
            temperature_2m: [5],
            apparent_temperature: [3],
            relative_humidity_2m: [60],
            precipitation_probability: [0],
            precipitation: [0],
            rain: [0],
            snowfall: [0],
            weather_code: [0],
            wind_speed_10m: [5],
            wind_gusts_10m: [8],
            visibility: [10000],
          },
          daily: {
            time: ['2026-12-09'],
            temperature_2m_max: [9],
            temperature_2m_min: [1],
            sunrise: ['2026-12-09T07:38'],
            sunset: ['2026-12-09T17:02'],
            precipitation_probability_max: [0],
          },
        },
      });
      assert.strictEqual(result.analysis.dateIso, '2026-12-09');
    } finally {
      if (origTz === undefined) delete process.env.TZ;
      else process.env.TZ = origTz;
    }
  });

  console.log(`\n📊 Summary: ${passed}/${total} tests passed.`);
  if (passed !== total) process.exit(1);
}

main();
