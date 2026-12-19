'use strict';

const fs = require('fs');
const path = require('path');
const { performance, monitorEventLoopDelay } = require('perf_hooks');

function toMiB(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function nsToMs(ns) {
  return Number((ns / 1e6).toFixed(2));
}

async function runBenchmark() {
  const results = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    measurements: {},
    slos: {},
  };

  if (typeof global.gc === 'function') global.gc();
  const startMem = process.memoryUsage();

  // 1. 300-question DOCX parse + fuzzy deduplication
  {
    const { parseAdaptiveQuestions } = require('../src/core/smartQuestionParser');
    const blocks = [];
    for (let i = 1; i <= 300; i++) {
      blocks.push(
        `#${i}. Toshkent Davlat Iqtisodiyot Universiteti bo'yicha ${i}-savol matni: iqtisodiy tahlil usullari?\n` +
        `+Ikkinchi variant to'g'ri javob ${i}\n` +
        `=Birinchi variant javob ${i}\n` +
        `=Uchinchi variant javob ${i}\n` +
        `=To'rtinchi variant javob ${i}`
      );
    }
    const rawText = blocks.join('\n\n');
    const t0 = performance.now();
    const parsed = parseAdaptiveQuestions(rawText, 'hash');
    const durationMs = Number((performance.now() - t0).toFixed(2));
    const memAfter = process.memoryUsage();
    const parsedCount = Array.isArray(parsed?.valid) ? parsed.valid.length : 0;
    results.measurements.docx300Parse = {
      inputQuestions: 300,
      parsedCount,
      invalidCount: Array.isArray(parsed?.invalid) ? parsed.invalid.length : 0,
      duplicateCount: Array.isArray(parsed?.duplicates) ? parsed.duplicates.length : 0,
      durationMs,
      rssMiB: toMiB(memAfter.rss),
      heapUsedMiB: toMiB(memAfter.heapUsed),
    };
  }

  // 2. 1,398-group Rust NAPI indexing
  {
    const rustBridge = require('../src/services/rustBridge');
    const timetablePath = path.join(__dirname, '../data/timetable_cache.json');
    if (fs.existsSync(timetablePath) && rustBridge.isAvailable && rustBridge.isAvailable()) {
      const memBefore = process.memoryUsage();
      const t0 = performance.now();
      const indexed = await rustBridge.indexTimetableFromFile(timetablePath, '94', { bypassFlag: true });
      const durationMs = Number((performance.now() - t0).toFixed(2));
      const memAfter = process.memoryUsage();
      const classesCount = indexed?.schedulesByClassId?.size || 0;
      const totalClasses = indexed?._classCount || indexed?.classesById?.size || 0;
      results.measurements.rustIndex1398 = {
        classesCount,
        totalClasses,
        durationMs,
        rssDeltaMiB: toMiB(memAfter.rss - memBefore.rss),
        rssAfterMiB: toMiB(memAfter.rss),
      };
    }
  }

  // 3. 50x Rust 2D Timetable PNG render
  {
    const rustBridge = require('../src/services/rustBridge');
    const fixturePath = path.join(__dirname, '../tests/fixtures/rust_parity_fixture.json');
    if (rustBridge.isAvailable && rustBridge.isAvailable() && fs.existsSync(fixturePath)) {
      const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
      const sampleGroup = fixture.groups[0];
      const durations = [];
      const memBefore = process.memoryUsage();
      for (let i = 0; i < 50; i++) {
        const t0 = performance.now();
        await rustBridge.renderSchedulePng({
          className: sampleGroup.className,
          schedule: sampleGroup.rawSchedule,
          themeName: 'dark',
          bypassFlag: true,
        });
        durations.push(performance.now() - t0);
      }
      const memAfter = process.memoryUsage();
      durations.sort((a, b) => a - b);
      const avg = durations.reduce((a, b) => a + b, 0) / durations.length;
      results.measurements.rustRender50x = {
        iterations: 50,
        avgMs: Number(avg.toFixed(2)),
        p95Ms: Number(durations[Math.floor(durations.length * 0.95)].toFixed(2)),
        maxMs: Number(durations[durations.length - 1].toFixed(2)),
        rssDeltaMiB: toMiB(memAfter.rss - memBefore.rss),
        rssAfterMiB: toMiB(memAfter.rss),
      };
    }
  }

  // 4. Event-loop delay & memory soak test under mixed workload
  {
    const { ByteBoundedCache } = require('../src/infrastructure/resource-budget/ByteBoundedCache');
    const {
      createQuizSessionFields,
      bumpRevision,
      pauseSessionTiming,
      resumeSessionTiming,
      computeActiveElapsedSeconds,
    } = require('../src/domain/quiz/QuizStateMachine');
    const roomManager = require('../src/socket/roomManager');

    const h = monitorEventLoopDelay({ resolution: 10 });
    h.enable();

    const cache = new ByteBoundedCache({ maxSizeBytes: 512 * 1024, maxEntries: 200 });
    const rssSamples = [];
    const iterations = 1000;

    if (typeof global.gc === 'function') global.gc();
    const soakStart = process.memoryUsage();

    for (let i = 0; i < iterations; i++) {
      // Bounded cache churn
      cache.set(`k:${i}`, Buffer.alloc(4096, i % 255));

      // Quiz state machine lifecycle
      const qState = createQuizSessionFields();
      bumpRevision(qState);
      pauseSessionTiming(qState, Date.now());
      resumeSessionTiming(qState, Date.now() + 500);
      computeActiveElapsedSeconds(qState, Date.now() + 1000);

      // Room lifecycle (create, add player, answer, delete)
      if (i % 20 === 0) {
        const code = `soak_${i}`;
        await roomManager.createRoom(code, `host_${i}`);
        await roomManager.addPlayer(code, `host_${i}`, 'Host', `sock_${i}`);
        await roomManager.deleteRoom(code);
      }

      if (i % 100 === 0) {
        await new Promise((r) => setImmediate(r));
        rssSamples.push(toMiB(process.memoryUsage().rss));
      }
    }

    h.disable();
    if (typeof global.gc === 'function') global.gc();
    const soakEnd = process.memoryUsage();
    const peakRssMiB = Math.max(...rssSamples, toMiB(soakEnd.rss));

    results.measurements.mixedSoak = {
      iterations,
      startRssMiB: toMiB(soakStart.rss),
      endRssMiB: toMiB(soakEnd.rss),
      peakRssMiB,
      rssGrowthMiB: Number((toMiB(soakEnd.rss) - toMiB(soakStart.rss)).toFixed(2)),
      startHeapUsedMiB: toMiB(soakStart.heapUsed),
      endHeapUsedMiB: toMiB(soakEnd.heapUsed),
      cacheEntriesAfter: cache.size,
      cacheBytesAfter: cache.byteSize,
      eventLoop: {
        p50Ms: nsToMs(h.percentile(50)),
        p95Ms: nsToMs(h.percentile(95)),
        p99Ms: nsToMs(h.percentile(99)),
        maxMs: nsToMs(h.max),
      },
    };

    results.slos = {
      docx300AllParsed: (results.measurements.docx300Parse?.parsedCount ?? 0) === 300,
      rust1398AllIndexed: (results.measurements.rustIndex1398?.classesCount ?? 0) === 1398,
      normalRssBelow330MiB: toMiB(soakEnd.rss) < 330,
      peakRssBelow420MiB: peakRssMiB < 420,
      eventLoopP95Below50Ms: nsToMs(h.percentile(95)) < 50,
      eventLoopP99Below150Ms: nsToMs(h.percentile(99)) < 150,
      cacheBounded: cache.byteSize <= 512 * 1024,
    };
  }

  results.startRssMiB = toMiB(startMem.rss);
  console.log(JSON.stringify(results, null, 2));

  const allSlosPass = Object.values(results.slos).every(Boolean);
  if (!allSlosPass) {
    process.exitCode = 1;
  }
}

runBenchmark().then(() => {
  process.exit(process.exitCode || 0);
}).catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
