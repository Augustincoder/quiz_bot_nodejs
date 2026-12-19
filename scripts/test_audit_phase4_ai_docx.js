'use strict';

/**
 * Audit Phase 4 Behavioral Regression Suite
 * Covers: BUG-004, BUG-005, BUG-006, AI-01..AI-10, DOC-01..DOC-10
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

async function run() {
  console.log('🧪 Running Audit Phase 4 AI & Document Processing Regression Suite...\n');
  let passed = 0;

  async function test(name, fn) {
    await fn();
    passed++;
    console.log(`  ✅ [PASS] ${name}`);
  }

  // 1. BUG-004 & AI-01: Strict sanitizeQuizQuestions + no fabricated option[0] in widgets
  await test('BUG-004 & AI-01: sanitizeQuizQuestions rejects missing/NaN/out-of-range correct_index', async () => {
    const {
      sanitizeQuizQuestions,
      sanitizeQuizQuestionsWithReport,
      QUESTION_STATUS,
    } = require('../src/validators/testValidators');

    const bad = [
      { sourceId: 'q1', question: 'Missing key?', options: ['A', 'B'] },
      { sourceId: 'q2', question: 'NaN key?', options: ['A', 'B'], correct_index: 'abc' },
      { sourceId: 'q3', question: 'Negative key?', options: ['A', 'B'], correct_index: -1 },
      { sourceId: 'q4', question: 'Out of range?', options: ['A', 'B'], correct_index: 5 },
      { sourceId: 'q5', question: 'Float key?', options: ['A', 'B'], correct_index: 1.5 },
      { sourceId: 'q6', question: 'Valid 1-based?', options: ['A', 'B', 'C'], correct_index: 3 },
      { sourceId: 'q7', question: 'Valid 0-based?', options: ['X', 'Y'], correct_index: 1 },
    ];

    const report = sanitizeQuizQuestionsWithReport(bad);
    assert.strictEqual(report.valid.length, 2, 'Only 2 valid questions should pass');
    assert.strictEqual(report.needsReview.length, 5, '5 invalid items must go to needsReview');
    assert.ok(report.needsReview.every((r) => r.status === QUESTION_STATUS.NEEDS_REVIEW));
    assert.strictEqual(report.valid[0].sourceId, 'q6');
    assert.strictEqual(report.valid[0].correct_index, 2);
    assert.strictEqual(report.valid[1].sourceId, 'q7');
    assert.strictEqual(report.valid[1].correct_index, 1);

    const direct = sanitizeQuizQuestions(bad);
    assert.strictEqual(direct.length, 2);

    // Check widget templates have no silent option[0].isCorrect = true fabrication
    const webHtml = fs.readFileSync(path.join(__dirname, '../src/widgets/views/docxHealerWidget.html'), 'utf8');
    const inlineHtml = fs.readFileSync(path.join(__dirname, '../src/widgets/views/inlineDocxHealer.html'), 'utf8');
    assert.strictEqual(webHtml.includes('q.options[0].isCorrect = true'), false, 'docxHealerWidget must not fabricate option[0]');
    assert.strictEqual(inlineHtml.includes('function hh('), false, 'inlineDocxHealer must remove hh() fabrication');
    assert.strictEqual(inlineHtml.includes('q.opts[0].ok=true'), false, 'inlineDocxHealer must not fabricate opts[0]');
  });

  // 2. BUG-005: Promise-based postWidgetQuery & backend save_docx throws 503 on Redis failure
  await test('BUG-005: WebApp verifies completed status and backend fails honestly on Redis error', async () => {
    const webHtml = fs.readFileSync(path.join(__dirname, '../src/widgets/views/docxHealerWidget.html'), 'utf8');
    assert.ok(webHtml.includes('function postWidgetQuery('), 'docxHealerWidget must define postWidgetQuery');
    assert.ok(webHtml.includes("result.data.status !== 'completed'"), 'saveAndComplete must verify status === completed');
    assert.ok(webHtml.includes('O‘zgarishlar savatga saqlandi'), 'Must clearly distinguish draft save');
    assert.ok(webHtml.includes('Saqlanmadi. Oynani yopmasdan qayta urinib ko‘ring.'), 'Must keep window open on failure');

    const widgetServer = require('../src/widgets/widgetServer');
    const widgetService = require('../src/services/widgetService');
    const SessionRepository = require('../src/infrastructure/redis/SessionRepository');
    const origMutate = SessionRepository.mutate;
    try {
      SessionRepository.mutate = async () => { throw new Error('Redis unavailable'); };
      const token = widgetService.createWidgetToken(777001, 'docxHealer', {});
      const verified = widgetService.verifyWidgetToken(token);
      let threw503 = false;
      try {
        await widgetServer.executeQueryAction(verified, 'save_docx', {
          questions: [
            {
              questionText: 'Save fail test?',
              options: [
                { text: 'A', isCorrect: true },
                { text: 'B', isCorrect: false },
              ],
            },
          ],
        });
      } catch (err) {
        threw503 = err.status === 503;
      }
      assert.strictEqual(threw503, true, 'save_docx must throw HTTP 503 when Redis session write fails');
    } finally {
      SessionRepository.mutate = origMutate;
    }
  });

  // 3. BUG-006 & AI-02: sourceId reconciliation in batchAutoHeal preserves all questions
  await test('BUG-006 & AI-02: Partial AI response never drops unreturned questions (invariant holds)', async () => {
    const aiDocxHealer = require('../src/services/aiDocxHealer');
    const aiService = require('../src/services/aiService');
    const origCheckLimit = aiService.checkAIServiceLimit;
    aiService.checkAIServiceLimit = async () => ({ allowed: true });

    try {
      const invalidInputs = Array.from({ length: 15 }, (_, i) => ({
        sourceId: `src-${String(i + 1).padStart(2, '0')}`,
        raw: `Buzilgan savol ${i + 1} variantlarsiz`,
      }));

      // AI returns only 8 valid + 1 invalid (out-of-range correct_index)
      const mockedRes = [
        ...Array.from({ length: 8 }, (_, i) => ({
          sourceId: `src-${String(i + 1).padStart(2, '0')}`,
          question: `Tuzatilgan savol ${i + 1}?`,
          options: ['To\'g\'ri', 'Xato 1', 'Xato 2'],
          correct_index: 0,
        })),
        {
          sourceId: 'src-09',
          question: 'Yaroqsiz javobli savol 9?',
          options: ['A', 'B'],
          correct_index: 99,
        },
      ];

      const res = await aiDocxHealer.batchAutoHeal(invalidInputs, 'mock-key', {
        generateContentFn: async () => ({
          response: { text: () => JSON.stringify(mockedRes) },
        }),
      });

      assert.strictEqual(res.healed.length, 8, '8 valid reconciled questions should be healed');
      assert.strictEqual(res.remainingInvalid.length, 7, '7 unreconciled/invalid questions MUST remain');
      assert.strictEqual(
        res.stats.inputCount,
        res.healed.length + res.remainingInvalid.length + res.stats.explicitlyDeletedCount,
        'Invariant inputCount = healed + remainingInvalid + explicitlyDeleted must hold'
      );
      assert.ok(res.remainingInvalid.some((r) => r.sourceId === 'src-09'), 'src-09 with invalid index must remain');
      assert.ok(res.remainingInvalid.some((r) => r.sourceId === 'src-15'), 'src-15 omitted by AI must remain');
    } finally {
      aiService.checkAIServiceLimit = origCheckLimit;
    }
  });

  // 4. AI-03 & AI-04: AbortController cancellation & outer finally cleanup
  await test('AI-03 & AI-04: withAiTimeout aborts signal and image upload cleans up on throw', async () => {
    const aiService = require('../src/services/aiService');
    let aborted = false;
    let timeoutRejected = false;

    try {
      await aiService.withAiTimeout((signal) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      }), 30);
    } catch (err) {
      timeoutRejected = err.code === 'AI_TIMEOUT' || /timed out/i.test(err.message);
    }
    assert.strictEqual(aborted, true, 'AbortController signal must be aborted on timeout');
    assert.strictEqual(timeoutRejected, true, 'withAiTimeout must reject on timeout');

    // Verify outer finally cleanup in generateQuizFromImage even when generateContent throws
    const os = require('os');
    const tmpFile = path.join(os.tmpdir(), `phase4_big_${Date.now()}.bin`);
    fs.writeFileSync(tmpFile, Buffer.alloc(4 * 1024 * 1024 + 16)); // > 4MB to trigger upload path
    const origUpload = aiService._fileManager.uploadFile;
    const origDelete = aiService._fileManager.deleteFile;
    const origGen = aiService._model.generateContent;
    let deletedFileName = null;

    try {
      aiService._fileManager.uploadFile = async () => ({
        file: { name: 'files/mock-123', mimeType: 'image/jpeg', uri: 'https://example.invalid/mock-123' },
      });
      aiService._fileManager.deleteFile = async (name) => { deletedFileName = name; };
      aiService._model.generateContent = async () => { throw new Error('Simulated Gemini crash'); };

      const out = await aiService.generateQuizFromImage(tmpFile, 'image/jpeg', 5);
      assert.strictEqual(out, null);
      assert.strictEqual(deletedFileName, 'files/mock-123', 'Uploaded Gemini file MUST be deleted in outer finally');
    } finally {
      aiService._fileManager.uploadFile = origUpload;
      aiService._fileManager.deleteFile = origDelete;
      aiService._model.generateContent = origGen;
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  // 5. AI-05 & AI-06: Tashkent calendar buckets & atomic reservation/refund
  await test('AI-05 & AI-06: Tashkent UTC+5 calendar buckets and atomic quota reserve/refund', async () => {
    const aiRateLimiter = require('../src/services/aiRateLimiter');

    // 2026-12-31T20:00:00Z is 2027-01-01T01:00:00+05:00 in Tashkent
    const nyeUtc = Date.UTC(2026, 11, 31, 20, 0, 0);
    assert.strictEqual(aiRateLimiter.getTashkentDateKey(nyeUtc), '2027-01-01');
    assert.strictEqual(aiRateLimiter.getTashkentMonthKey(nyeUtc), '2027-01');
    assert.strictEqual(aiRateLimiter.getTashkentHourKey(nyeUtc), '2027-01-01T01');

    // Atomic L1/service reserve under concurrency cap
    const maxFn = 3;
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        aiRateLimiter.reserveAIServiceQuota('explainMistakes', { maxDaily: 1000, maxMonthly: 1000, maxFunctionDaily: maxFn })
      )
    );
    const allowed = results.filter((r) => r.allowed);
    const denied = results.filter((r) => !r.allowed);
    assert.strictEqual(allowed.length, 3, 'Only 3 concurrent reservations may succeed');
    assert.strictEqual(denied.length, 3, 'Remaining 3 must be rejected atomically');

    // Refund restores one slot
    await aiRateLimiter.refundAIServiceQuota(allowed[0].reservation);
    const afterRefund = await aiRateLimiter.reserveAIServiceQuota('explainMistakes', {
      maxDaily: 1000,
      maxMonthly: 1000,
      maxFunctionDaily: maxFn,
    });
    assert.strictEqual(afterRefund.allowed, true, 'Refunding must restore quota slot');
    // Cleanup test reservations
    for (const r of [...allowed.slice(1), afterRefund]) {
      await aiRateLimiter.refundAIServiceQuota(r.reservation);
    }
  });

  // 6. AI-07, AI-08, AI-09, AI-10
  await test('AI-07..AI-10: truncation notice, strict count schema, typed result, configurable model', async () => {
    const aiService = require('../src/services/aiService');
    const { validateAiRequest } = require('../src/handlers/testCreation/aiGenerationFlow');
    const config = require('../src/config/config');

    // AI-07
    const longText = 'A'.repeat(aiService.MAX_AI_INPUT_CHARS + 500);
    const prepared = aiService.prepareStudentText(longText);
    assert.strictEqual(prepared.truncated, true);
    assert.strictEqual(prepared.keptLength, aiService.MAX_AI_INPUT_CHARS);

    // AI-08
    assert.strictEqual(validateAiRequest('one two three', 'abc').valid, false);
    assert.strictEqual(validateAiRequest('one two three', 0).valid, false);
    assert.strictEqual(validateAiRequest('one two three', -5).valid, false);
    assert.strictEqual(validateAiRequest('one two three', 999).valid, false);
    assert.strictEqual(validateAiRequest('one two three', '12.5').valid, false);
    assert.strictEqual(validateAiRequest('one two three', 'auto').valid, true);

    // AI-09
    const origGen = aiService._model.generateContent;
    try {
      aiService._model.generateContent = async () => ({ response: { text: () => '<b>Ajoyib</b>' } });
      const resOk = await aiService.analyzeEssay('Bu juda yaxshi va uzunroq sinov insho matnidir.');
      assert.strictEqual(resOk.ok, true);
      assert.strictEqual(resOk.status, aiService.AI_STATUS.OK);
      assert.ok(resOk.text.includes('Ajoyib'));

      aiService._model.generateContent = async () => { throw new Error('boom'); };
      const resErr = await aiService.analyzeEssay('Bu juda yaxshi va uzunroq sinov insho matnidir.');
      assert.strictEqual(resErr.ok, false);
      assert.strictEqual(resErr.status, aiService.AI_STATUS.PROVIDER_ERROR);
    } finally {
      aiService._model.generateContent = origGen;
    }

    // AI-10
    assert.strictEqual(typeof config.GEMINI_MODEL, 'string');
    assert.ok(config.GEMINI_MODEL.length > 0);
  });

  // 7. DOC-01..DOC-05: Smart parser fixes
  await test('DOC-01..DOC-05: stem preservation, ambiguous markers, C++/C#, decimals, math norm', async () => {
    const {
      expandInlineOptions,
      parseAdaptiveQuestions,
      normalizeQuestionText,
    } = require('../src/core/smartQuestionParser');

    // DOC-01
    const expanded = expandInlineOptions(['Poytaxt qaysi? A) Toshkent B) Samarqand C) Buxoro']);
    assert.strictEqual(expanded[0], 'Poytaxt qaysi?', 'Stem must be preserved before inline options');
    assert.strictEqual(expanded.length, 4);

    // DOC-02: multiple correct markers -> invalid (ambiguous)
    const ambig = parseAdaptiveQuestions(
      'Savol?\n#A) 1\n#B) 2\nC) 3\nD) 4',
      'hash'
    );
    assert.strictEqual(ambig.valid.length, 0, 'Multiple # markers must not silently pick last');
    assert.strictEqual(ambig.invalid.length, 1);
    assert.strictEqual(ambig.stats.ambiguousCount, 1);

    // DOC-03: C++ and C# not treated as correct markers
    const langTest = parseAdaptiveQuestions(
      'Qaysi til?\nA) C++\nB) C#\nC) Java\nD) Python',
      'hash'
    );
    assert.strictEqual(langTest.valid.length, 0, 'C++ and C# must NOT trigger correct answer marker');
    assert.strictEqual(langTest.invalid.length, 1);

    // DOC-04: 1.5 decimal preserved
    const decRes = normalizeQuestionText('1.5 kg olma narxi qancha?');
    assert.ok(decRes.startsWith('1.5'), `Expected decimal 1.5 to remain intact, got: ${decRes}`);

    // DOC-05: math operators kept distinct
    const plusNorm = normalizeQuestionText('2 + 2 = 4');
    const minusNorm = normalizeQuestionText('2 - 2 = 4');
    assert.notStrictEqual(plusNorm, minusNorm, '2 + 2 = 4 and 2 - 2 = 4 must not normalize identically');
  });

  // 8. DOC-06..DOC-09: central 300 limit, no duplicated chunks, .DOCX uppercase & missing file_name
  await test('DOC-06..DOC-09: 300-question limit, on-demand chunks, case-insensitive DOCX & optional file_name', async () => {
    const { MAX_DOCX_QUESTIONS, enforceQuestionLimit } = require('../src/validators/testValidators');
    const limited = enforceQuestionLimit(Array.from({ length: 340 }, (_, i) => ({ q: i })), MAX_DOCX_QUESTIONS);
    assert.strictEqual(limited.questions.length, 300);
    assert.strictEqual(limited.truncated, true);
    assert.strictEqual(limited.droppedCount, 40);

    const docxFlow = require('../src/handlers/testCreation/docxImportFlow');
    const chunks = docxFlow.computeAutoDocxChunks(Array.from({ length: 52 }, (_, i) => ({ q: i })), 25);
    assert.strictEqual(chunks.length, 3);
    assert.strictEqual(chunks[0].length, 25);
    assert.strictEqual(chunks[2].length, 2);

    // DOC-08 & DOC-09: missing file_name with invalid mime must reply cleanly without throwing TypeError
    const replies = [];
    const ctxNoName = {
      from: { id: 999888 },
      chat: { id: 999888 },
      session: { state: null, data: {} },
      message: { document: { file_id: 'f1', file_size: 100, mime_type: 'text/plain' } },
      reply: async (txt) => { replies.push(txt); },
    };
    await docxFlow.onDocxFile(ctxNoName);
    assert.strictEqual(replies.length, 1);
    assert.ok(replies[0].includes('.docx'));
  });

  // 9. DOC-10: detectFormattedKey rejects ambiguous bold/underline and detects single bold option
  await test('DOC-10: detectFormattedKey recovers single bold option and flags ambiguous multi-bold', async () => {
    const aiDocxHealer = require('../src/services/aiDocxHealer');
    const singleBold = aiDocxHealer.detectFormattedKey('<p>Savol?</p><p>A) Bir</p><p><b>B) Ikki</b></p><p>C) Uch</p>');
    assert.strictEqual(singleBold.correctIndex, 1);
    assert.strictEqual(Boolean(singleBold.ambiguous), false);

    const multiBold = aiDocxHealer.detectFormattedKey('<p>Savol?</p><p><b>A) Bir</b></p><p><b>B) Ikki</b></p><p>C) Uch</p>');
    assert.strictEqual(multiBold.correctIndex, -1);
    assert.strictEqual(multiBold.ambiguous, true);
  });

  console.log(`\n🎉 ALL PHASE 4 AI & DOCX TESTS PASSED (${passed} suites)!`);
}

run().catch((err) => {
  console.error('\n❌ Phase 4 test failed:', err);
  process.exit(1);
});
