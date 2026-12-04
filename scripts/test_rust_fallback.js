'use strict';

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456:rust_fallback_test_token';

const assert = require('assert');
const rustBridge = require('../src/services/rustBridge');
const featureFlagService = require('../src/services/featureFlagService');
const imageService = require('../src/services/imageService');
const timetableIndexer = require('../src/services/edupage/timetableIndexer');

async function runTests() {
  console.log('🛡️  Starting Rust Bridge Fallback & Circuit Breaker Governance Tests...\n');

  // 1. Default feature flag states must be ADMIN_ONLY
  featureFlagService.resetLocalState();
  const states = featureFlagService.getFeatureStates();
  assert.strictEqual(states.FEATURE_RUST_INDEXER?.state, featureFlagService.STATES.ADMIN_ONLY, 'FEATURE_RUST_INDEXER must default to ADMIN_ONLY');
  assert.strictEqual(states.FEATURE_RUST_IMAGE?.state, featureFlagService.STATES.ADMIN_ONLY, 'FEATURE_RUST_IMAGE must default to ADMIN_ONLY');
  console.log('  ✅ Passed: FEATURE_RUST_INDEXER & FEATURE_RUST_IMAGE default strictly to ADMIN_ONLY');

  // 2. Non-admin users get safe fallback without throwing
  const sampleSchedule = {
    0: {
      1: [{ subject: 'Iqtisodiyot nazariyasi (Ma)', teacher: 'Prof. Aliyev', room: '101', weight: 1 }],
    },
  };
  const pngBuf = await imageService.generateScheduleImage('BHA-56/24i', sampleSchedule, 'dark', { userId: 123456789 });
  assert(Buffer.isBuffer(pngBuf) && pngBuf[0] === 0x89 && pngBuf[1] === 0x50, 'Non-admin image generation must succeed via fallback');
  console.log('  ✅ Passed: Non-admin image generation succeeds safely under ADMIN_ONLY');

  // 3. OFF state disables Rust even for admins
  await featureFlagService.setFeatureState(rustBridge.FEATURE_RUST_IMAGE, featureFlagService.STATES.OFF);
  const offRes = await rustBridge.renderSchedulePng({
    className: 'BHA-56/24i',
    schedule: sampleSchedule,
    themeName: 'dark',
    isAdmin: true,
    fallback: () => Buffer.from('fallback-ok'),
  });
  assert.strictEqual(offRes.toString(), 'fallback-ok', 'OFF state must invoke fallback even for admins');
  console.log('  ✅ Passed: OFF state safely invokes fallback even for admins');

  // 3b. Background calls (userId == null && !isAdmin) must NOT enable under PERCENT_*; only under PUBLIC
  if (rustBridge.isAvailable()) {
    await featureFlagService.setFeatureState(rustBridge.FEATURE_RUST_INDEXER, featureFlagService.STATES.PERCENT_50);
    assert.strictEqual(rustBridge.isFlagEnabled(rustBridge.FEATURE_RUST_INDEXER, {}), false, 'Background call must be false under PERCENT_50');
    assert.strictEqual(rustBridge.isFlagEnabled(rustBridge.FEATURE_RUST_INDEXER, { isAdmin: true }), true, 'Admin override must be true under PERCENT_50');
    await featureFlagService.setFeatureState(rustBridge.FEATURE_RUST_INDEXER, featureFlagService.STATES.PUBLIC);
    assert.strictEqual(rustBridge.isFlagEnabled(rustBridge.FEATURE_RUST_INDEXER, {}), true, 'Background call must be true under PUBLIC');
    console.log('  ✅ Passed: Background calls stay disabled under PERCENT_* and enable only under PUBLIC');
  }

  // 4. Circuit breaker auto-downgrades on 3 consecutive errors
  await featureFlagService.setFeatureState(rustBridge.FEATURE_RUST_INDEXER, featureFlagService.STATES.PUBLIC);
  for (let i = 0; i < 3; i++) {
    featureFlagService.recordFeatureError(rustBridge.FEATURE_RUST_INDEXER, new Error(`Simulated Rust error #${i + 1}`));
  }
  const health = featureFlagService.getFeatureHealth(rustBridge.FEATURE_RUST_INDEXER);
  assert.strictEqual(health.autoKillTriggered, true, 'Circuit breaker must trip after 3 errors');
  assert.strictEqual(health.state, featureFlagService.STATES.ADMIN_ONLY, 'Circuit breaker must downgrade to ADMIN_ONLY');
  console.log('  ✅ Passed: Circuit breaker auto-downgrades FEATURE_RUST_INDEXER to ADMIN_ONLY on 3 errors');

  // 5. Async indexer fallback works cleanly even when Rust is downgraded/disabled
  const diskPath = timetableIndexer.resolveDiskCachePath();
  const db = await timetableIndexer.buildIndexedDatabaseAsync(diskPath, '94', { userId: 123456789 });
  assert(db && db.schedulesByClassId.size > 50, 'buildIndexedDatabaseAsync must succeed via worker_threads fallback');
  console.log('  ✅ Passed: buildIndexedDatabaseAsync seamlessly falls back to worker_threads');

  console.log('\n🎉 ALL RUST BRIDGE FALLBACK & CIRCUIT BREAKER TESTS PASSED 100%!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
