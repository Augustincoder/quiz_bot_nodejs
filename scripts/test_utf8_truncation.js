'use strict';

const assert = require('assert');
const { truncateText, splitMessage, sanitizeUtf8 } = require('../src/core/utils');
const { formatChangeAlert } = require('../src/services/scheduleDiffService');

console.log('🧪 Running UTF-8 surrogate-safe truncation & alert formatting tests...');

// 1. sanitizeUtf8 handles lone high/low surrogates while preserving valid pairs
assert.strictEqual(sanitizeUtf8('Hello 🔄 World'), 'Hello 🔄 World');
assert.strictEqual(sanitizeUtf8('Bad\uD83D'), 'Bad\uFFFD');
assert.strictEqual(sanitizeUtf8('\uDD04Bad'), '\uFFFDBad');
assert.strictEqual(sanitizeUtf8('A\uD83DB\uDC00C'), 'A\uFFFDB\uFFFDC');
assert.strictEqual(sanitizeUtf8('').isWellFormed(), true);
console.log('  ✅ sanitizeUtf8 handles lone surrogates and preserves valid surrogate pairs');

// 2. truncateText never splits a UTF-16 surrogate pair
for (let prefixLen = 40; prefixLen <= 60; prefixLen++) {
  const prefix = 'a'.repeat(prefixLen);
  const str = `${prefix}🔄📖🚪👨‍🏫${'b'.repeat(100)}`;
  const truncated = truncateText(str, 100);
  assert.strictEqual(
    truncated.isWellFormed(),
    true,
    `truncateText produced ill-formed UTF-16 at prefixLen=${prefixLen}`
  );
  assert.ok(truncated.includes('matn qisqartirildi'));
}
console.log('  ✅ truncateText never splits surrogate pairs across boundary offsets');

// 3. splitMessage never splits a UTF-16 surrogate pair
const emojiLine = '🔄'.repeat(30); // 60 UTF-16 code units, 0 newlines
const chunks = splitMessage(emojiLine, 15); // odd maxLength!
for (let i = 0; i < chunks.length; i++) {
  assert.strictEqual(
    chunks[i].isWellFormed(),
    true,
    `splitMessage chunk ${i} is not well-formed UTF-16`
  );
}
assert.strictEqual(chunks.join(''), emojiLine);
console.log('  ✅ splitMessage never splits surrogate pairs on odd maxLength');

// 4. formatChangeAlert with 27+ diffs (exact log scenario) produces valid UTF-8
for (let pad = 0; pad < 4; pad++) {
  const diffs = [];
  for (let i = 0; i < 27; i++) {
    diffs.push({
      type: 'MODIFIED',
      dayIdx: i % 6,
      period: (i % 6) + 1,
      changes: [
        {
          kind: 'ROOM_AND_TEACHER',
          subject: `Matematika va Fizika fani ${'x'.repeat(pad)} #${i}`,
          fromRoom: `10${i}`,
          toRoom: `20${i}`,
          fromTeacher: 'Aliyev Vali',
          toTeacher: 'Valiyev Ali',
        },
      ],
    });
  }
  const alert = formatChangeAlert('RST-50/24i', diffs);
  assert.strictEqual(
    alert.isWellFormed(),
    true,
    `formatChangeAlert produced ill-formed UTF-16 for pad=${pad}`
  );
  assert.ok(alert.length <= 4096, `Alert too long: ${alert.length}`);
}
console.log('  ✅ formatChangeAlert with 27 diffs produces valid UTF-8 within Telegram limits');

console.log('🎉 All UTF-8 truncation tests passed!');
