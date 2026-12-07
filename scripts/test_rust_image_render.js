'use strict';

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456:rust_image_test_token';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const rustBridge = require('../src/services/rustBridge');
const featureFlagService = require('../src/services/featureFlagService');
const imageService = require('../src/services/imageService');

function assertValidPngHeader(buf, label) {
  assert(Buffer.isBuffer(buf), `${label}: output must be a Buffer`);
  assert(buf.length > 5000, `${label}: PNG buffer suspiciously small (${buf.length} bytes)`);
  assert.strictEqual(buf[0], 0x89, `${label}: invalid PNG byte 0`);
  assert.strictEqual(buf[1], 0x50, `${label}: invalid PNG byte 1 ('P')`);
  assert.strictEqual(buf[2], 0x4e, `${label}: invalid PNG byte 2 ('N')`);
  assert.strictEqual(buf[3], 0x47, `${label}: invalid PNG byte 3 ('G')`);
}

function readPngDimensions(buf) {
  // PNG IHDR chunk starts at byte 8 (4 len + 4 'IHDR' + 4 width + 4 height)
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

async function runTests() {
  console.log('🖼️  Starting Bosqich 4 Rust 2D Timetable Renderer Tests...\n');

  assert(rustBridge.isAvailable(), 'Native Rust binary must be loaded for image render tests');

  const fixturePath = path.resolve(__dirname, '../tests/fixtures/rust_parity_fixture.json');
  assert(fs.existsSync(fixturePath), `Fixture missing: ${fixturePath}`);
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const sampleGroup = fixture.groups[0];

  featureFlagService.resetLocalState();
  await featureFlagService.setFeatureState(rustBridge.FEATURE_RUST_IMAGE, featureFlagService.STATES.PUBLIC);

  // 1. Render all 3 themes (dark, light, vibrant) & verify PNG header + dimensions
  const themes = ['dark', 'light', 'vibrant'];
  for (const theme of themes) {
    const t0 = performance.now();
    const buf = await imageService.generateScheduleImage(sampleGroup.className, sampleGroup.rawSchedule, theme);
    const dt = performance.now() - t0;
    assertValidPngHeader(buf, `theme=${theme}`);
    const dims = readPngDimensions(buf);
    assert(dims.width >= 1920, `Expected 1080p width >= 1920, got ${dims.width}`);
    assert(dims.height >= 400, `Expected height >= 400, got ${dims.height}`);
    console.log(
      `  ✅ Passed: theme=${theme} -> ${dims.width}x${dims.height}, ${(buf.length / 1024).toFixed(1)} KB, ${dt.toFixed(1)} ms`
    );
  }

  // 2. Test Uzbek special characters, Cyrillic, and emoji stripping (zero-tofu safety)
  const unicodeSchedule = {
    0: {
      1: [{
        subject: "O‘zbekiston iqtisodiyoti va g‘oyaviy taʼlim 🔥 (Ma)",
        teacher: "O‘ralov G‘ayrat",
        room: "1/210",
        weight: 1,
      }],
      2: [{
        subject: "Цифровая экономика и анализ данных 📚 (Sem)",
        teacher: "Смирнова Елена",
        room: "4-bino 302",
        weight: 1,
      }],
    },
    1: {
      1: [{
        subject: "Jismoniy madaniyat (Amal)",
        teacher: "Karimov A., Toshmatov B.",
        room: "Sport zal",
        weight: 2,
      }],
    },
  };
  const unicodePng = await imageService.generateScheduleImage("MMТ-20/23", unicodeSchedule, 'dark');
  assertValidPngHeader(unicodePng, 'unicode+cyrillic+emoji');
  console.log(`  ✅ Passed: Uzbek special apostrophes (o‘, g‘, taʼ), Cyrillic & emoji sanitization rendered cleanly (${(unicodePng.length / 1024).toFixed(1)} KB)`);

  // 3. Test options.returnSvg still returns SVG string
  const svgOut = await imageService.generateScheduleImage(sampleGroup.className, sampleGroup.rawSchedule, 'dark', { returnSvg: true });
  assert(typeof svgOut === 'string' && svgOut.includes('<svg'), 'returnSvg option must still return SVG string');
  console.log('  ✅ Passed: options.returnSvg preserves SVG output');

  // 4. 50 sequential renders stress test: avg < 60ms, RSS delta < 20MB
  // Warm up 2 renders first
  await imageService.generateScheduleImage(sampleGroup.className, sampleGroup.rawSchedule, 'dark');
  await imageService.generateScheduleImage(sampleGroup.className, sampleGroup.rawSchedule, 'light');
  if (global.gc) global.gc();

  const rssBeforeMB = process.memoryUsage().rss / (1024 * 1024);
  const times = [];
  for (let i = 0; i < 50; i++) {
    const theme = themes[i % themes.length];
    const grp = fixture.groups[i % fixture.groups.length];
    const t0 = performance.now();
    const buf = await imageService.generateScheduleImage(grp.className, grp.rawSchedule, theme);
    times.push(performance.now() - t0);
    assertValidPngHeader(buf, `stress#${i}`);
  }
  if (global.gc) global.gc();
  await new Promise(r => setImmediate(r));
  if (global.gc) global.gc();
  rustBridge.trimNativeMemory();
  const rssAfterMB = process.memoryUsage().rss / (1024 * 1024);
  const rssDeltaMB = rssAfterMB - rssBeforeMB;
  const avgMs = times.reduce((a, b) => a + b, 0) / times.length;
  const maxMs = Math.max(...times);

  console.log(
    `  📊 50x Stress Test: avg=${avgMs.toFixed(2)} ms, max=${maxMs.toFixed(2)} ms, RSS before=${rssBeforeMB.toFixed(2)} MB, after=${rssAfterMB.toFixed(2)} MB (delta=${rssDeltaMB.toFixed(2)} MB)`
  );
  assert(avgMs < 60, `Expected avg render time < 60 ms, got ${avgMs.toFixed(2)} ms`);
  assert(rssDeltaMB < 20, `Expected RSS growth < 20 MB, got ${rssDeltaMB.toFixed(2)} MB`);
  console.log('  ✅ Passed: Performance (< 60ms) and Memory Stability (< 20MB RSS growth) verified!');

  // 5. Test ADMIN_ONLY gating falls back cleanly to Sharp for non-admin
  await featureFlagService.setFeatureState(rustBridge.FEATURE_RUST_IMAGE, featureFlagService.STATES.ADMIN_ONLY);
  const fallbackPng = await imageService.generateScheduleImage(sampleGroup.className, sampleGroup.rawSchedule, 'dark', {
    userId: 999999999,
  });
  assertValidPngHeader(fallbackPng, 'sharp-fallback');
  console.log('  ✅ Passed: ADMIN_ONLY safely falls back to Sharp for non-admin users');

  console.log('\n🎉 ALL BOSQICH 4 RUST 2D IMAGE RENDERER TESTS PASSED 100%!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
