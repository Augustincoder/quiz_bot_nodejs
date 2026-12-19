'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

async function runTests() {
  console.log('=== Audit Phase 10: UI/UX, Accessibility, Validation & Widget Sync Tests ===\n');

  // 1. UX-01: Unified shelf folder validation
  {
    const {
      SHELF_FOLDER_MIN_LEN,
      SHELF_FOLDER_MAX_LEN,
      SHELF_FOLDER_MAX_BYTES,
      validateShelfFolderName,
    } = require('../src/validators/testValidators');
    const shelfSource = fs.readFileSync(path.join(__dirname, '../src/handlers/shelfHandlers.js'), 'utf8');
    assert.strictEqual(SHELF_FOLDER_MIN_LEN, 2);
    assert.strictEqual(SHELF_FOLDER_MAX_LEN, 25);
    assert.strictEqual(SHELF_FOLDER_MAX_BYTES, 40);

    assert.strictEqual(validateShelfFolderName('A').valid, false);
    assert.strictEqual(validateShelfFolderName('  Midterm 1  ').valid, true);
    assert.strictEqual(validateShelfFolderName('  Midterm 1  ').value, 'Midterm 1');
    assert.strictEqual(validateShelfFolderName('A'.repeat(26)).valid, false);
    assert.strictEqual(validateShelfFolderName('🔥'.repeat(12)).valid, false, 'Must reject > 40 UTF-8 bytes');

    assert.ok(shelfSource.includes('validateShelfFolderName'), 'shelfHandlers must use shared validator');
    assert.ok(shelfSource.includes('SHELF_FOLDER_MAX_LEN'), 'shelfHandlers prompt must use shared max constant');
    assert.ok(!shelfSource.includes('(2–30 belgi)'), 'Stale 2–30 prompt must be removed');
    console.log('✅ 1. UX-01 unified shelf folder validation passed');
  }

  // 2. UX-02: Flow-specific /cancel vs /stop
  {
    const startHandlerSource = fs.readFileSync(path.join(__dirname, '../src/handlers/startHandler.js'), 'utf8');
    assert.ok(startHandlerSource.includes("bot.command('stop', cmdStop)"), 'startHandler must register /stop separately');
    assert.ok(startHandlerSource.includes("bot.command('cancel', cmdCancel)"), 'startHandler must register /cancel separately');
    assert.ok(!startHandlerSource.includes("bot.command(['stop', 'cancel'], cmdStop)"), 'Legacy combined /stop + /cancel must be removed');

    const { cmdCancel } = require('../src/handlers/startHandler');
    const sessionService = require('../src/services/sessionService');
    const origGetActive = sessionService.getActiveTest;
    const origGetRoom = sessionService.getWaitingRoom;
    const replies = [];
    try {
      sessionService.getActiveTest = async () => ({ questionIndex: 0 });
      sessionService.getWaitingRoom = async () => null;
      await cmdCancel({
        chat: { id: 999111, type: 'private' },
        from: { id: 999111 },
        session: {},
        reply: async (text) => { replies.push(text); },
      });
      assert.strictEqual(replies.length, 1);
      assert.ok(replies[0].includes('/stop'), 'When only a quiz is active, /cancel must guide user to /stop instead of destroying quiz');
    } finally {
      sessionService.getActiveTest = origGetActive;
      sessionService.getWaitingRoom = origGetRoom;
    }
    console.log('✅ 2. UX-02 flow-specific /cancel vs /stop passed');
  }

  // 3. UX-07, UX-08, UX-09: Pagination support
  {
    const shelfSrc = fs.readFileSync(path.join(__dirname, '../src/handlers/shelfHandlers.js'), 'utf8');
    assert.ok(shelfSrc.includes('sh_page_'), 'shelfHandlers must paginate folders with sh_page_');
    assert.ok(shelfSrc.includes('sh_save_page_'), 'shelfHandlers must paginate save init folders');

    const noteSrc = fs.readFileSync(path.join(__dirname, '../src/handlers/noteHandler.js'), 'utf8');
    assert.ok(noteSrc.includes('NOTES_PAGE_SIZE'), 'noteHandler must define NOTES_PAGE_SIZE');
    assert.ok(noteSrc.includes('notes_page:'), 'noteHandler must emit notes_page: callbacks');
    assert.ok(!noteSrc.includes('activeNotes.slice(0, 8)'), 'Hardcoded slice(0, 8) must be removed');

    const indexSrc = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
    assert.ok(indexSrc.includes('notes_page:'), 'index.js must route notes_page: to handleNoteCallback');

    const holSrc = fs.readFileSync(path.join(__dirname, '../src/handlers/holidayAdminHandler.js'), 'utf8');
    assert.ok(holSrc.includes('CUSTOM_HOLIDAYS_PAGE_SIZE'), 'holidayAdminHandler must paginate custom holidays');
    assert.ok(holSrc.includes('adm_hol_custom_list_p_'), 'holidayAdminHandler must register page callback');
    assert.ok(!holSrc.includes('entries.slice(0, 15)'), 'Hardcoded slice(0, 15) must be removed');

    const quizGameSrc = fs.readFileSync(path.join(__dirname, '../src/handlers/quizGame.js'), 'utf8');
    assert.ok(quizGameSrc.includes('UGC_BLOCKS_PAGE_SIZE'), 'quizGame must paginate UGC blocks (UX-06)');
    const pRouteIdx = quizGameSrc.indexOf('bot.action(/^ugc_subj_p_');
    const baseRouteIdx = quizGameSrc.indexOf('bot.action(/^ugc_subj_/');
    assert.ok(pRouteIdx !== -1 && baseRouteIdx !== -1 && pRouteIdx < baseRouteIdx, 'ugc_subj_p_ route must be registered before ugc_subj_');
    console.log('✅ 3. UX-06/07/08/09 pagination for UGC blocks, shelf, notes, and custom holidays passed');
  }

  // 4. UX-11: 5-minute Blitz clean expiration summary
  {
    const cram = require('../src/handlers/cramReviewHandler');
    const deck = cram.initFlashcardDeck([
      { question: 'Q1', options: ['A', 'B'], correct_index: 0 },
      { question: 'Q2', options: ['C', 'D'], correct_index: 1 },
    ]);
    cram.processCardAction(deck, 'known', 0);
    const session = {
      userId: 123456,
      subjectKey: 'math',
      subjectName: 'Matematika',
      blockName: 'Blitz',
      testId: '1',
      deck,
      blitzMode: true,
      blitzExpiresAt: Date.now() - 1000,
    };
    let answerText = '';
    let editedText = '';
    const expired = await cram.handleBlitzExpiration({
      callbackQuery: { id: 'cb1', message: { message_id: 10 } },
      answerCbQuery: async (t) => { answerText = t; },
      editMessageText: async (t) => { editedText = t; },
      reply: async (t) => { editedText = t; },
    }, '123456', session);
    assert.strictEqual(expired, true, 'Expired blitz must return true');
    assert.strictEqual(session.blitzMode, false, 'blitzMode must be cleared after expiry');
    assert.ok(answerText.includes('Blitz'), 'Callback answer must announce blitz completion');
    assert.ok(editedText.includes('5-daqiqalik Blitz yakunlandi'), 'Must display blitz completion summary');
    console.log('✅ 4. UX-11 5-minute Blitz clean expiration summary passed');
  }

  // 5. UX-17 & UX-18: Flashcard deckId, revision, undo, restart & stale_deck protection
  {
    const cram = require('../src/handlers/cramReviewHandler');
    const widgetServer = require('../src/widgets/widgetServer');
    const deck = cram.initFlashcardDeck([
      { question: 'Q1', options: ['A', 'B'], correct_index: 0 },
      { question: 'Q2', options: ['C', 'D'], correct_index: 1 },
    ]);
    assert.ok(typeof deck.deckId === 'string' && deck.deckId.length >= 8, 'deck must have deckId');
    assert.strictEqual(deck.revision, 1);

    cram.processCardAction(deck, 'known', 0);
    assert.deepStrictEqual(deck.learned, [0]);
    assert.deepStrictEqual(deck.unlearned, [1]);
    assert.strictEqual(deck.revision, 2);

    cram.processCardAction(deck, 'undo');
    assert.deepStrictEqual(deck.learned, []);
    assert.deepStrictEqual(deck.unlearned, [0, 1]);
    assert.strictEqual(deck.revision, 3);

    cram.processCardAction(deck, 'repeat', 0);
    assert.deepStrictEqual(deck.unlearned, [1, 0]);
    cram.processCardAction(deck, 'undo');
    assert.deepStrictEqual(deck.unlearned, [0, 1]);

    cram.processCardAction(deck, 'known', 0);
    cram.processCardAction(deck, 'restart');
    assert.deepStrictEqual(deck.learned, []);
    assert.deepStrictEqual(deck.unlearned, [0, 1]);

    // Stale deckId protection via widgetServer.executeQueryAction
    const testUserKey = '888777666';
    cram.cramSessions.set(testUserKey, { userId: 888777666, deck });
    try {
      const staleRes = await widgetServer.executeQueryAction(
        { type: 'flashcard', userId: 888777666 },
        'card_action',
        { action: 'known', cardIdx: 0, deckId: 'old_stale_deck' }
      );
      assert.strictEqual(staleRes.status, 'stale_deck', 'Mismatched deckId must return stale_deck');
      assert.deepStrictEqual(deck.learned, [], 'Stale widget must not mutate active deck');

      const validRes = await widgetServer.executeQueryAction(
        { type: 'flashcard', userId: 888777666 },
        'card_action',
        { action: 'known', cardIdx: 0, deckId: deck.deckId }
      );
      assert.strictEqual(validRes.status, 'saved');
      assert.deepStrictEqual(deck.learned, [0]);
    } finally {
      cram.cramSessions.delete(testUserKey);
    }

    const fcHtml = fs.readFileSync(path.join(__dirname, '../src/widgets/views/flashcardWidget.html'), 'utf8');
    assert.ok(fcHtml.includes("action: 'undo'"), 'flashcardWidget must sync undo to server');
    assert.ok(fcHtml.includes("action: 'restart'"), 'flashcardWidget must sync restart to server');
    assert.ok(fcHtml.includes('deckId'), 'flashcardWidget must pass deckId');
    assert.ok(fcHtml.includes('touchcancel'), 'flashcardWidget must handle touchcancel');
    console.log('✅ 5. UX-17 & UX-18 flashcard undo/restart sync & deck versioning passed');
  }

  // 6. UX-16: Honest AI fallback labeling
  {
    const adaptiveSrc = fs.readFileSync(path.join(__dirname, '../src/handlers/adaptiveQuiz.js'), 'utf8');
    assert.ok(adaptiveSrc.includes('generationSource'), 'adaptiveQuiz must track generationSource');
    assert.ok(adaptiveSrc.includes('mistakes_fallback'), 'adaptiveQuiz must distinguish classic mistake fallback');
    assert.ok(adaptiveSrc.includes('Klassik'), 'Fallback label must clearly state Klassik');
    console.log('✅ 6. UX-16 honest AI fallback labeling passed');
  }

  // 7. UX-12 & UX-14: Accessibility across all 7 widget views + inline 4096B ceiling
  {
    const viewsDir = path.join(__dirname, '../src/widgets/views');
    const allViews = [
      'flashcardWidget.html',
      'docxHealerWidget.html',
      'weatherWidget.html',
      'podiumWidget.html',
      'inlineFlashcard.html',
      'inlineDocxHealer.html',
      'inlineWeather.html',
    ];
    for (const file of allViews) {
      const html = fs.readFileSync(path.join(viewsDir, file), 'utf8');
      assert.ok(!/user-scalable\s*=\s*no/i.test(html), `${file} must not disable zoom (user-scalable=no)`);
      assert.ok(!/maximum-scale\s*=\s*1(?:\.0)?/i.test(html), `${file} must not lock maximum-scale=1`);
    }

    const fullViews = [
      'flashcardWidget.html',
      'docxHealerWidget.html',
      'weatherWidget.html',
      'podiumWidget.html',
    ];
    for (const file of fullViews) {
      const html = fs.readFileSync(path.join(viewsDir, file), 'utf8');
      assert.ok(html.includes('prefers-reduced-motion'), `${file} must support prefers-reduced-motion`);
      assert.ok(!/font-size:\s*(?:9|10|11)(?:\.\d+)?px/i.test(html), `${file} must not use critical font sizes below 12px (UX-13)`);
    }

    const inlineViews = ['inlineFlashcard.html', 'inlineDocxHealer.html', 'inlineWeather.html'];
    for (const file of inlineViews) {
      const html = fs.readFileSync(path.join(viewsDir, file), 'utf8');
      const compressed = zlib.deflateSync(Buffer.from(html, 'utf8')).length;
      assert.ok(compressed <= 4096, `${file} compressed size ${compressed}B exceeds 4096B Telegram limit`);
      console.log(`   📦 ${file}: ${compressed}B compressed (<= 4096B)`);
    }
    console.log('✅ 7. UX-12 & UX-14 viewport zoom, reduced-motion, and inline 4096B limit passed');
  }

  console.log('\n🎉 ALL PHASE 10 UI/UX TESTS PASSED (7/7)!');
}

runTests().then(() => process.exit(0)).catch((err) => {
  console.error('❌ Phase 10 test failed:', err);
  process.exit(1);
});
