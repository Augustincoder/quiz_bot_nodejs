'use strict';

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456:dummy_test_token';
process.env.ADMIN_ID = '777123456';
process.env.ADMIN_IDS = '777123456';

const assert = require('assert');

async function runTests() {
  console.log('🧪 Starting Feature Flags Admin Handler & Dashboard Tests...\n');

  // Attempt to require the handler
  let handler;
  try {
    handler = require('../src/handlers/featureFlagAdminHandler');
  } catch (err) {
    console.error('❌ Failed to load featureFlagAdminHandler:', err.message);
    process.exit(1);
  }

  const featureFlagService = require('../src/services/featureFlagService');
  const { STATES, resetLocalState, setFeatureState, setAdminList, addBetaUser, getBetaUsers } = featureFlagService;

  const {
    cycleState,
    renderFlagsDashboardText,
    buildFlagsKeyboard,
    parseBetaUserArg,
    cbFlagsDashboard,
    cbToggleFlag,
    cbResetBreaker,
    cmdBetaAdd,
    cmdBetaRemove,
    cmdBetaList,
    register,
  } = handler;

  assert(typeof cycleState === 'function', 'cycleState must be exported');
  assert(typeof renderFlagsDashboardText === 'function', 'renderFlagsDashboardText must be exported');
  assert(typeof buildFlagsKeyboard === 'function', 'buildFlagsKeyboard must be exported');
  assert(typeof parseBetaUserArg === 'function', 'parseBetaUserArg must be exported');
  assert(typeof cbFlagsDashboard === 'function', 'cbFlagsDashboard must be exported');
  assert(typeof cbToggleFlag === 'function', 'cbToggleFlag must be exported');
  assert(typeof cbResetBreaker === 'function', 'cbResetBreaker must be exported');
  assert(typeof cmdBetaAdd === 'function', 'cmdBetaAdd must be exported');
  assert(typeof cmdBetaRemove === 'function', 'cmdBetaRemove must be exported');
  assert(typeof cmdBetaList === 'function', 'cmdBetaList must be exported');
  assert(typeof register === 'function', 'register must be exported');

  resetLocalState();
  const ADMIN_ID = 777123456;
  const REGULAR_ID = 111222333;
  setAdminList([ADMIN_ID]);

  // ─────────────────────────────────────────────────────────────
  // 1. STATE CYCLING SEQUENCE
  // ─────────────────────────────────────────────────────────────
  console.log('1. Testing State Cycling Sequence:');
  {
    assert.strictEqual(cycleState('OFF'), 'ADMIN_ONLY');
    assert.strictEqual(cycleState('ADMIN_ONLY'), 'BETA_USERS');
    assert.strictEqual(cycleState('BETA_USERS'), 'PERCENT_20');
    assert.strictEqual(cycleState('PERCENT_20'), 'PERCENT_50');
    assert.strictEqual(cycleState('PERCENT_50'), 'PUBLIC');
    assert.strictEqual(cycleState('PUBLIC'), 'OFF');

    // Full 6-step loop
    let state = 'OFF';
    const expected = ['ADMIN_ONLY', 'BETA_USERS', 'PERCENT_20', 'PERCENT_50', 'PUBLIC', 'OFF'];
    for (const exp of expected) {
      state = cycleState(state);
      assert.strictEqual(state, exp);
    }

    // Fallbacks for unknown or intermediate states
    assert.strictEqual(cycleState('PERCENT_10'), 'PERCENT_20');
    assert.strictEqual(cycleState('PERCENT_25'), 'PERCENT_50');
    assert.strictEqual(cycleState('UNKNOWN_XYZ'), 'ADMIN_ONLY');
    assert.strictEqual(cycleState(null), 'ADMIN_ONLY');
    assert.strictEqual(cycleState(undefined), 'ADMIN_ONLY');

    console.log('  ✅ cycleState correctly cycles OFF -> ADMIN_ONLY -> BETA_USERS -> PERCENT_20 -> PERCENT_50 -> PUBLIC -> OFF');
  }

  // ─────────────────────────────────────────────────────────────
  // 2. DASHBOARD TEXT FORMATTING
  // ─────────────────────────────────────────────────────────────
  console.log('\n2. Testing Dashboard Text Formatting:');
  {
    // Empty flags map
    const emptyText = renderFlagsDashboardText({});
    assert(typeof emptyText === 'string', 'Should return string');
    assert(emptyText.includes('Feature Flags') || emptyText.includes('FEATURE FLAGS'), 'Should include title');

    // Populated flags map with all states
    const flagsMap = {
      FEAT_A: { key: 'FEAT_A', state: 'OFF', autoKillTriggered: false, errorCount: 0 },
      FEAT_B: { key: 'FEAT_B', state: 'ADMIN_ONLY', autoKillTriggered: false, errorCount: 0 },
      FEAT_C: { key: 'FEAT_C', state: 'BETA_USERS', autoKillTriggered: false, errorCount: 0 },
      FEAT_D: { key: 'FEAT_D', state: 'PERCENT_20', autoKillTriggered: false, errorCount: 0 },
      FEAT_E: { key: 'FEAT_E', state: 'PERCENT_50', autoKillTriggered: false, errorCount: 0 },
      FEAT_F: { key: 'FEAT_F', state: 'PUBLIC', autoKillTriggered: false, errorCount: 0 },
    };

    const text = renderFlagsDashboardText(flagsMap);
    assert(text.includes('[OFF]'), 'Text must include [OFF]');
    assert(text.includes('[ADMIN]'), 'Text must include [ADMIN]');
    assert(text.includes('[BETA]'), 'Text must include [BETA]');
    assert(text.includes('[20%]'), 'Text must include [20%]');
    assert(text.includes('[50%]'), 'Text must include [50%]');
    assert(text.includes('[PUBLIC]'), 'Text must include [PUBLIC]');
    assert(text.includes('FEAT_A'), 'Text must include feature key FEAT_A');
    assert(text.includes('FEAT_F'), 'Text must include feature key FEAT_F');

    // Auto-kill warning test
    const trippedMap = {
      FEAT_TRIPPED: {
        key: 'FEAT_TRIPPED',
        state: 'ADMIN_ONLY',
        autoKillTriggered: true,
        trippedReason: 'Simulated high latency spike',
        errorCount: 4,
      },
    };
    const trippedText = renderFlagsDashboardText(trippedMap);
    assert(trippedText.includes('FEAT_TRIPPED'), 'Must include tripped feature key');
    assert(
      trippedText.includes('AUTO-KILL') || trippedText.includes('Auto-Kill') || trippedText.includes('CIRCUIT BREAKER'),
      'Must contain auto-kill warning header'
    );
    assert(trippedText.includes('Simulated high latency spike'), 'Must mention tripped reason');

    console.log('  ✅ renderFlagsDashboardText produces valid, styled HTML with badges and kill warnings');
  }

  // ─────────────────────────────────────────────────────────────
  // 3. KEYBOARD BUILDER
  // ─────────────────────────────────────────────────────────────
  console.log('\n3. Testing Keyboard Builder:');
  {
    const flagsMap = {
      FEAT_A: { key: 'FEAT_A', state: 'ADMIN_ONLY', autoKillTriggered: false },
      FEAT_B: { key: 'FEAT_B', state: 'PERCENT_50', autoKillTriggered: true },
    };

    const kb = buildFlagsKeyboard(flagsMap);
    assert(kb && kb.reply_markup && Array.isArray(kb.reply_markup.inline_keyboard), 'Must return valid Telegraf inline keyboard');

    const flatButtons = kb.reply_markup.inline_keyboard.flat();
    
    // Toggle button for FEAT_A
    const toggleA = flatButtons.find(b => b.callback_data === 'flag_toggle_FEAT_A');
    assert(toggleA, 'Must have toggle button for FEAT_A (flag_toggle_FEAT_A)');

    // Toggle button for FEAT_B
    const toggleB = flatButtons.find(b => b.callback_data === 'flag_toggle_FEAT_B');
    assert(toggleB, 'Must have toggle button for FEAT_B (flag_toggle_FEAT_B)');

    // Reset breaker button for tripped FEAT_B
    const resetB = flatButtons.find(b => b.callback_data === 'flag_reset_FEAT_B');
    assert(resetB, 'Must have reset button for tripped FEAT_B (flag_reset_FEAT_B)');

    // FEAT_A is not tripped, so should NOT have reset button
    const resetA = flatButtons.find(b => b.callback_data === 'flag_reset_FEAT_A');
    assert(!resetA, 'Must NOT have reset button for untripped FEAT_A');

    // Refresh and return buttons
    const refreshBtn = flatButtons.find(b => b.callback_data === 'flags_refresh');
    assert(refreshBtn, 'Must have flags_refresh button');
    const backBtn = flatButtons.find(b => b.callback_data === 'admin_panel_main');
    assert(backBtn, 'Must have admin_panel_main button');

    // Verify all callback_data are <= 64 bytes
    flatButtons.forEach(btn => {
      assert(Buffer.byteLength(btn.callback_data, 'utf8') <= 64, `Callback data exceeds 64 bytes: ${btn.callback_data}`);
    });

    console.log('  ✅ buildFlagsKeyboard constructs correct 1-tap toggles, conditional resets, and navigation');
  }

  // ─────────────────────────────────────────────────────────────
  // 4. BETA USER ARGUMENT PARSER
  // ─────────────────────────────────────────────────────────────
  console.log('\n4. Testing Beta User Command Parsing:');
  {
    assert.strictEqual(parseBetaUserArg('/beta_add 123456789'), '123456789');
    assert.strictEqual(parseBetaUserArg('/beta_add   987654321  '), '987654321');
    assert.strictEqual(parseBetaUserArg('/beta_add @student_hero'), 'student_hero');
    assert.strictEqual(parseBetaUserArg('/beta_add student_hero'), 'student_hero');
    assert.strictEqual(parseBetaUserArg('/beta_remove @alice'), 'alice');
    assert.strictEqual(parseBetaUserArg('/beta_remove 555444333'), '555444333');
    assert.strictEqual(parseBetaUserArg('12345'), '12345');
    assert.strictEqual(parseBetaUserArg('@bob'), 'bob');

    assert.strictEqual(parseBetaUserArg('/beta_add'), null);
    assert.strictEqual(parseBetaUserArg('/beta_add   '), null);
    assert.strictEqual(parseBetaUserArg(''), null);
    assert.strictEqual(parseBetaUserArg(null), null);
    assert.strictEqual(parseBetaUserArg(undefined), null);

    console.log('  ✅ parseBetaUserArg cleanly parses user IDs, usernames, and handles empty inputs');
  }

  // ─────────────────────────────────────────────────────────────
  // 5. ACTION HANDLERS & SIMULATED TELEGRAM CONTEXTS
  // ─────────────────────────────────────────────────────────────
  console.log('\n5. Testing Action Handlers (Dashboard, Toggle, Reset, Beta):');
  {
    // Setup initial feature
    const testFeat = 'FEAT_ADMIN_TEST';
    await setFeatureState(testFeat, 'OFF');

    // Mock Context Generator
    function createMockCtx(userId, textOrData, isCallback = false) {
      const messages = [];
      const answers = [];
      const edits = [];

      const ctx = {
        from: { id: userId, username: 'tester_admin' },
        chat: { id: userId, type: 'private' },
        message: !isCallback ? { text: textOrData } : undefined,
        callbackQuery: isCallback ? { data: textOrData } : undefined,
        match: isCallback && textOrData.includes('_') ? [textOrData, textOrData.replace(/^(flag_toggle_|flag_reset_)/, '')] : null,
        reply: async (txt, opts) => {
          messages.push({ txt, opts });
          return { message_id: 101, text: txt };
        },
        editMessageText: async (txt, opts) => {
          edits.push({ txt, opts });
          return true;
        },
        answerCbQuery: async (txt, opts) => {
          answers.push({ txt, opts });
          return true;
        },
        _getSentMessages: () => messages,
        _getEdits: () => edits,
        _getAnswers: () => answers,
      };
      return ctx;
    }

    // 5a. /flags command (Admin)
    const ctxFlags = createMockCtx(ADMIN_ID, '/flags');
    await cbFlagsDashboard(ctxFlags);
    assert(ctxFlags._getSentMessages().length > 0, 'Admin /flags should reply with dashboard');
    assert(ctxFlags._getSentMessages()[0].txt.includes('FEAT_ADMIN_TEST'), 'Dashboard should contain FEAT_ADMIN_TEST');

    // 5b. /flags command (Non-Admin Rejected)
    const ctxNonAdmin = createMockCtx(REGULAR_ID, '/flags');
    await cbFlagsDashboard(ctxNonAdmin);
    assert(ctxNonAdmin._getSentMessages()[0].txt.includes('taqiqlangan') || ctxNonAdmin._getSentMessages()[0].txt.includes('admin'), 'Non-admin should be denied access');

    // 5c. 1-tap State Toggle
    const ctxToggle = createMockCtx(ADMIN_ID, `flag_toggle_${testFeat}`, true);
    await cbToggleFlag(ctxToggle);
    assert.strictEqual(featureFlagService.getFeatureState(testFeat), 'ADMIN_ONLY', 'State should cycle from OFF to ADMIN_ONLY');
    assert(ctxToggle._getAnswers().length > 0, 'Should answer callback query');

    // Second toggle
    await cbToggleFlag(ctxToggle);
    assert.strictEqual(featureFlagService.getFeatureState(testFeat), 'BETA_USERS', 'State should cycle from ADMIN_ONLY to BETA_USERS');

    // 5d. Circuit Breaker Reset
    featureFlagService.recordFeatureError(testFeat, new Error('Test err 1'), { errorThreshold: 2 });
    featureFlagService.recordFeatureError(testFeat, new Error('Test err 2'), { errorThreshold: 2 });
    assert.strictEqual(featureFlagService.getFeatureHealth(testFeat).autoKillTriggered, true, 'Feature should be tripped');

    const ctxReset = createMockCtx(ADMIN_ID, `flag_reset_${testFeat}`, true);
    await cbResetBreaker(ctxReset);
    assert.strictEqual(featureFlagService.getFeatureHealth(testFeat).autoKillTriggered, false, 'Breaker should be reset');

    // 5e. Beta Cohort Commands
    const ctxBetaAdd = createMockCtx(ADMIN_ID, '/beta_add 444555666');
    await cmdBetaAdd(ctxBetaAdd);
    assert(getBetaUsers().includes('444555666'), 'User 444555666 should be added to beta');
    assert(ctxBetaAdd._getSentMessages()[0].txt.includes('444555666'), 'Reply should confirm addition');

    const ctxBetaList = createMockCtx(ADMIN_ID, '/beta_list');
    await cmdBetaList(ctxBetaList);
    assert(ctxBetaList._getSentMessages()[0].txt.includes('444555666'), 'Beta list should display user 444555666');

    const ctxBetaRemove = createMockCtx(ADMIN_ID, '/beta_remove 444555666');
    await cmdBetaRemove(ctxBetaRemove);
    assert(!getBetaUsers().includes('444555666'), 'User 444555666 should be removed from beta');

    console.log('  ✅ Action handlers handle toggle, reset, and beta management successfully');
  }

  // ─────────────────────────────────────────────────────────────
  // 6. BOT ROUTE REGISTRATION VERIFICATION
  // ─────────────────────────────────────────────────────────────
  console.log('\n6. Testing Route Registration:');
  {
    const registeredCommands = [];
    const registeredActions = [];

    const mockBot = {
      command: (cmd, fn) => registeredCommands.push(cmd),
      action: (act, fn) => registeredActions.push(act),
    };

    register(mockBot);

    assert(registeredCommands.includes('flags'), 'Must register /flags');
    assert(registeredCommands.includes('beta_add'), 'Must register /beta_add');
    assert(registeredCommands.includes('beta_remove'), 'Must register /beta_remove');
    assert(registeredCommands.includes('beta_list'), 'Must register /beta_list');

    assert(registeredActions.includes('flags_dash'), 'Must register flags_dash action');
    assert(registeredActions.includes('flags_refresh'), 'Must register flags_refresh action');

    // Actions with regex matching
    const hasToggleAction = registeredActions.some(a => a instanceof RegExp && a.test('flag_toggle_TEST'));
    const hasResetAction = registeredActions.some(a => a instanceof RegExp && a.test('flag_reset_TEST'));
    assert(hasToggleAction, 'Must register regex action for flag_toggle_');
    assert(hasResetAction, 'Must register regex action for flag_reset_');
    assert(registeredActions.includes('beta_manage'), 'Must register beta_manage action');
    assert(registeredActions.includes('beta_add_prompt'), 'Must register beta_add_prompt action');
    assert(registeredActions.includes('beta_add_cancel'), 'Must register beta_add_cancel action');
    assert(registeredActions.some(a => a instanceof RegExp && a.test('beta_pick_users_0')), 'Must register beta_pick_users_ regex');
    assert(registeredActions.some(a => a instanceof RegExp && a.test('beta_pick_tg_123_0')), 'Must register beta_pick_tg_ regex');
    assert(registeredActions.some(a => a instanceof RegExp && a.test('beta_pick_add_123')), 'Must register beta_pick_add_ regex');
    assert(registeredActions.some(a => a instanceof RegExp && a.test('beta_rm_123')), 'Must register beta_rm_ regex');

    console.log('  ✅ register(bot) binds all commands and interactive actions');
  }

  // ─────────────────────────────────────────────────────────────
  // 7. INTERACTIVE BETA USER PICKER, SEARCH & PROFILE TOGGLE
  // ─────────────────────────────────────────────────────────────
  console.log('\n7. Testing Interactive Beta Management & User Picker:');
  {
    const {
      parseMultipleBetaTargets,
      normalizeBetaTarget,
      cbBetaManage,
      cbBetaAddPrompt,
      cbBetaAddCancel,
      onBetaAddInput,
      cbBetaPickUsers,
      cbBetaPickToggle,
      cbBetaPickAdd,
      cbBetaRemoveOne,
    } = handler;
    const { States } = require('../src/core/utils');
    const dbService = require('../src/services/dbService');

    assert.strictEqual(normalizeBetaTarget('https://t.me/test_student'), 'test_student');
    assert.strictEqual(normalizeBetaTarget('t.me/test_student?start=1'), 'test_student');
    assert.deepStrictEqual(parseMultipleBetaTargets('@ali, @vali, 123456'), ['ali', 'vali', '123456']);
    assert.deepStrictEqual(parseMultipleBetaTargets('Alisher Navoiy'), ['Alisher Navoiy']);

    // Stub dbService methods for isolated DB-free testing
    const origSearchUsers = dbService.searchUsers;
    const origGetUser = dbService.getUserByTelegramId;
    const origGetPaginated = dbService.getUsersPaginated;
    const origGetStats = dbService.getUserStats;

    const fakeUsers = [
      { telegram_id: 901001, username: 'ali_uz', full_name: 'Ali Karimov', class_name: '10-A' },
      { telegram_id: 901002, username: 'alisher_dev', full_name: 'Alisher Valiyev', class_name: '11-B' },
      { telegram_id: 901003, username: 'madina_s', full_name: 'Madina Sobirova', class_name: '9-A' },
    ];

    dbService.searchUsers = async (q) => {
      const lq = String(q).toLowerCase();
      return fakeUsers.filter(
        u => String(u.telegram_id) === lq ||
          (u.username || '').toLowerCase().includes(lq) ||
          (u.full_name || '').toLowerCase().includes(lq)
      );
    };
    dbService.getUserByTelegramId = async (id) => fakeUsers.find(u => String(u.telegram_id) === String(id)) || null;
    dbService.getUsersPaginated = async (page = 0, limit = 8) => ({
      users: fakeUsers.slice(page * limit, (page + 1) * limit),
      total: fakeUsers.length,
    });
    dbService.getUserStats = async () => ({ history: [], total_correct: 0, total_wrong: 0 });

    try {
      resetLocalState();
      setAdminList([ADMIN_ID]);

      function createInteractiveCtx(textOrData, isCb = false, match = null, extraMsg = {}) {
        const messages = [];
        const edits = [];
        const answers = [];
        const ctx = {
          from: { id: ADMIN_ID, username: 'tester_admin' },
          chat: { id: ADMIN_ID, type: 'private' },
          session: { state: null, data: {} },
          message: !isCb ? { text: textOrData, ...extraMsg } : undefined,
          callbackQuery: isCb ? { data: textOrData } : undefined,
          match,
          reply: async (txt, opts) => { messages.push({ txt, opts }); return { message_id: 201 }; },
          editMessageText: async (txt, opts) => { edits.push({ txt, opts }); return true; },
          answerCbQuery: async (txt, opts) => { answers.push({ txt, opts }); return true; },
          _messages: messages,
          _edits: edits,
          _answers: answers,
        };
        return ctx;
      }

      // 7a. Prompt sets States.ADMIN_BETA_ADD and cancel clears it
      const promptCtx = createInteractiveCtx('beta_add_prompt', true);
      await cbBetaAddPrompt(promptCtx);
      assert.strictEqual(promptCtx.session.state, States.ADMIN_BETA_ADD, 'Prompt must set ADMIN_BETA_ADD state');
      assert(promptCtx._edits[0].txt.includes('BETA TESTER'), 'Prompt should display instructions');

      const cancelCtx = createInteractiveCtx('beta_add_cancel', true);
      cancelCtx.session.state = States.ADMIN_BETA_ADD;
      await cbBetaAddCancel(cancelCtx);
      assert.strictEqual(cancelCtx.session.state, null, 'Cancel must clear ADMIN_BETA_ADD state');

      // 7b. Exact username input adds user & clears state
      const usernameCtx = createInteractiveCtx('@ali_uz');
      usernameCtx.session.state = States.ADMIN_BETA_ADD;
      await onBetaAddInput(usernameCtx);
      assert.strictEqual(usernameCtx.session.state, null, 'Exact match should clear state');
      assert(getBetaUsers().includes('901001'), 'Exact username @ali_uz should resolve to 901001 and add to beta');
      assert(usernameCtx._messages[0].txt.includes('Ali Karimov'), 'Confirmation should show full name');

      // 7c. Multi-target batch input adds multiple users
      const batchCtx = createInteractiveCtx('@madina_s, 777888999');
      batchCtx.session.state = States.ADMIN_BETA_ADD;
      await onBetaAddInput(batchCtx);
      assert(getBetaUsers().includes('901003'), 'Batch input should add @madina_s (901003)');
      assert(getBetaUsers().includes('777888999'), 'Batch input should add numeric ID 777888999');

      // 7d. Ambiguous query ("ali") returns clickable candidate buttons
      const ambigCtx = createInteractiveCtx('ali');
      ambigCtx.session.state = States.ADMIN_BETA_ADD;
      await onBetaAddInput(ambigCtx);
      const candBtns = ambigCtx._messages[0].opts.reply_markup.inline_keyboard.flat();
      assert(candBtns.some(b => b.callback_data === 'beta_pick_add_901002'), 'Ambiguous query should offer candidate button for Alisher');

      // Clicking candidate adds user
      const pickAddCtx = createInteractiveCtx('beta_pick_add_901002', true, ['beta_pick_add_901002', '901002']);
      await cbBetaPickAdd(pickAddCtx);
      assert(getBetaUsers().includes('901002'), 'Candidate button must add 901002 to beta');

      // 7e. Forwarded message adds user directly
      const fwdCtx = createInteractiveCtx('', false, null, {
        text: undefined,
        forward_from: { id: 555666777, first_name: 'Forwarded', last_name: 'Tester', username: 'fwd_user' },
      });
      fwdCtx.session.state = States.ADMIN_BETA_ADD;
      await onBetaAddInput(fwdCtx);
      assert(getBetaUsers().includes('555666777'), 'Forwarded message must add sender to beta');

      // 7f. Paginated user picker & 1-tap toggle
      const pickListCtx = createInteractiveCtx('beta_pick_users_0', true, ['beta_pick_users_0', '0']);
      await cbBetaPickUsers(pickListCtx);
      const pickBtns = pickListCtx._edits[0].opts.reply_markup.inline_keyboard.flat();
      assert(pickBtns.some(b => b.callback_data === 'beta_pick_tg_901001_0'), 'Picker must list user toggle buttons');

      const togglePickCtx = createInteractiveCtx('beta_pick_tg_901001_0', true, ['beta_pick_tg_901001_0', '901001', '0']);
      await cbBetaPickToggle(togglePickCtx);
      assert(!getBetaUsers().includes('901001'), '1-tap toggle should remove already-beta user 901001');

      await cbBetaPickToggle(togglePickCtx);
      assert(getBetaUsers().includes('901001'), '2nd tap should re-add user 901001');

      // 7g. cbBetaManage & 1-tap remove button
      const manageCtx = createInteractiveCtx('beta_manage', true);
      await cbBetaManage(manageCtx);
      assert(manageCtx._edits[0].txt.includes('Ali Karimov'), 'Beta manage panel should enrich user names');

      const rmCtx = createInteractiveCtx('beta_rm_901001', true, ['beta_rm_901001', '901001']);
      await cbBetaRemoveOne(rmCtx);
      assert(!getBetaUsers().includes('901001'), '1-tap remove must remove 901001');

      // 7h. Admin User Profile 1-tap Beta toggle
      const dashboardUsers = require('../src/handlers/admin/adminDashboardUsers');
      const profileToggleCtx = createInteractiveCtx('admin_beta_toggle_901001', true);
      await dashboardUsers.cbAdminToggleBetaUser(profileToggleCtx);
      assert(getBetaUsers().includes('901001'), 'User profile toggle should add 901001 to beta');
      assert(profileToggleCtx._edits[0].txt.includes('Beta tester: <b>✅ Ha</b>'), 'Updated profile should show beta active');

      await dashboardUsers.cbAdminToggleBetaUser(profileToggleCtx);
      assert(!getBetaUsers().includes('901001'), '2nd profile toggle should remove 901001 from beta');
      assert(profileToggleCtx._edits[1].txt.includes('Beta tester: <b>❌ Yo\'q</b>'), 'Updated profile should show beta inactive');

      console.log('  ✅ Interactive beta search, picker, forward, batch add, and profile toggle verified');
    } finally {
      dbService.searchUsers = origSearchUsers;
      dbService.getUserByTelegramId = origGetUser;
      dbService.getUsersPaginated = origGetPaginated;
      dbService.getUserStats = origGetStats;
    }
  }

  console.log('\n🎉 ALL TESTS PASSED SUCCESSFULLY! 🚀');
}

runTests().catch(err => {
  console.error('\n❌ TEST RUN FAILED:', err);
  process.exit(1);
});
