'use strict';

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '123456:dummy_test_token';

const assert = require('assert');
const holidayService = require('../src/services/holidayService');
const { getBuiltInHolidaysForYear } = require('../src/data/uzbekistanHolidays');
const featureFlagService = require('../src/services/featureFlagService');
const errorReporter = require('../src/services/errorReporterService');
const dispatcher = require('../src/services/smartScheduleDispatcher');
const scheduleService = require('../src/services/scheduleService');
const dbService = require('../src/services/dbService');
const scheduleHandler = require('../src/handlers/scheduleHandler');
const holidayAdminHandler = require('../src/handlers/holidayAdminHandler');
const { adminGuard } = require('../src/core/utils');
const config = require('../src/config/config');

console.log('🧪 Starting Smart Holiday & Admin Vacation System Test Suite...\n');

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

async function main() {
  holidayService.setMemoryOnlyMode(true);
  holidayService.resetForTests();

  const origAdmins = featureFlagService.getAdminList();
  const origConfigAdminIds = Array.isArray(config.ADMIN_IDS) ? [...config.ADMIN_IDS] : [];
  const origFlagState = featureFlagService.getFeatureState('FEATURE_SMART_HOLIDAYS') || featureFlagService.STATES.ADMIN_ONLY;
  const ADMIN_UID = 900001;
  const STUDENT_UID = 900002;

  try {
    featureFlagService.setAdminList([ADMIN_UID]);
    if (Array.isArray(config.ADMIN_IDS) && !config.ADMIN_IDS.includes(ADMIN_UID)) {
      config.ADMIN_IDS.push(ADMIN_UID);
    }
    await featureFlagService.setFeatureState('FEATURE_SMART_HOLIDAYS', featureFlagService.STATES.ADMIN_ONLY);

    // =======================================================================
    // Suite 1: 2026 & 2027 Official Calendar Accuracy
    // =======================================================================
    console.log('--- Suite 1: 2026 & 2027 Official Calendar Accuracy ---');

    await runTest('1.1: 2026-12-08 (Constitution Day) is day off with morning greeting', async () => {
      const st = await holidayService.getDateStatus('2026-12-08');
      assert.strictEqual(st.isDayOff, true);
      assert.strictEqual(st.isHoliday, true);
      assert.strictEqual(st.shouldSendMorningGreeting, true);
      assert.ok(st.entry.title.includes('Konstitutsiya'));
    });

    await runTest('1.2: 2026 PF-257 & PQ-106 all days off verified', async () => {
      const expectedDaysOff = [
        '2026-01-01', '2026-01-02', '2026-01-03',
        '2026-03-08', '2026-03-09',
        '2026-03-20', '2026-03-21', '2026-03-23',
        '2026-05-09', '2026-05-11',
        '2026-05-27', '2026-05-28', '2026-05-29', '2026-05-30',
        '2026-08-31', '2026-09-01', '2026-10-01', '2026-12-08', '2026-12-31',
      ];
      for (const iso of expectedDaysOff) {
        const st = await holidayService.getDateStatus(iso);
        assert.strictEqual(st.isDayOff, true, `${iso} must be a day off`);
      }
    });

    await runTest('1.3: 2026-01-14 (Vatan himoyachilari) is working observance (isDayOff=false)', async () => {
      const st = await holidayService.getDateStatus('2026-01-14');
      assert.strictEqual(st.isDayOff, false);
      assert.strictEqual(st.isObservance, true);
      assert.ok(st.entry.title.includes('Vatan himoyachilari'));
    });

    await runTest('1.4: 2027 Sunday->Monday rollovers & tentative Hayits verified', async () => {
      const navruz = await holidayService.getDateStatus('2027-03-22');
      assert.strictEqual(navruz.isDayOff, true);
      assert.strictEqual(navruz.entry.type, 'transferred_day_off');

      const may10 = await holidayService.getDateStatus('2027-05-10');
      assert.strictEqual(may10.isDayOff, true);
      assert.strictEqual(may10.entry.type, 'transferred_day_off');

      const ramazon = await holidayService.getDateStatus('2027-03-10');
      assert.strictEqual(ramazon.isDayOff, true);
      assert.strictEqual(ramazon.entry.isTentative, true);

      const qurbon = await holidayService.getDateStatus('2027-05-17');
      assert.strictEqual(qurbon.isDayOff, true);
      assert.strictEqual(qurbon.entry.isTentative, true);
    });

    await runTest('1.5: 2028 auto-generated calendar handles fixed Art. 208 holidays + rollovers', () => {
      const list2028 = getBuiltInHolidaysForYear(2028);
      assert.ok(list2028.some((h) => h.date === '2028-01-01' && h.isDayOff));
      assert.ok(list2028.some((h) => h.date === '2028-12-08' && h.isDayOff));
      assert.ok(list2028.some((h) => h.date === '2028-01-14' && h.type === 'observance' && !h.isDayOff));
    });

    // =======================================================================
    // Suite 2: Next Study Day Calculation
    // =======================================================================
    console.log('\n--- Suite 2: Next Study Day Calculation ---');

    await runTest('2.1: Dec 8 2026 -> Next study day is Dec 9 (Wed)', () => {
      const next = holidayService.getNextStudyDay('2026-12-08');
      assert.strictEqual(next.dateIso, '2026-12-09');
      assert.strictEqual(next.dayNameUz, 'Chorshanba');
    });

    await runTest('2.2: May 27 2026 (Qurbon hayiti + PF-257 + Sunday) -> June 1 (Mon)', () => {
      const next = holidayService.getNextStudyDay('2026-05-27');
      assert.strictEqual(next.dateIso, '2026-06-01');
      assert.strictEqual(next.dayNameUz, 'Dushanba');
    });

    await runTest('2.3: Jan 1 2027 inside winter vacation 2026-12-28..2027-01-10 -> Jan 11 (Mon)', async () => {
      const vac = await holidayService.addCustomHoliday({
        type: 'admin_vacation',
        title: "Qishki ta'til",
        start_date: '2026-12-28',
        end_date: '2027-01-10',
      });
      const stJan1 = await holidayService.getDateStatus('2027-01-01');
      assert.strictEqual(stJan1.entry.title, 'Yangi yil bayrami', 'Official holiday must still be primary on Jan 1');
      assert.strictEqual(stJan1.isVacation, true);

      const next = holidayService.getNextStudyDay('2027-01-01');
      assert.strictEqual(next.dateIso, '2027-01-11');
      assert.strictEqual(next.dayNameUz, 'Dushanba');

      await holidayService.deleteCustomHoliday(vac.id);
    });

    // =======================================================================
    // Suite 3: Admin Custom Vacations, Overrides & XSS Escaping
    // =======================================================================
    console.log('\n--- Suite 3: Admin Custom Vacations, Overrides & Precedence ---');

    await runTest('3.1: Add single-day holiday, toggle, and delete', async () => {
      const h = await holidayService.addCustomHoliday({
        type: 'admin_holiday',
        title: 'Universitet kuni',
        start_date: '2026-11-25',
        end_date: '2026-11-25',
      });
      assert.ok(h.id > 0);
      let st = await holidayService.getDateStatus('2026-11-25');
      assert.strictEqual(st.isDayOff, true);
      assert.strictEqual(st.isAdminDefined, true);

      await holidayService.toggleCustomHoliday(h.id);
      st = await holidayService.getDateStatus('2026-11-25');
      assert.strictEqual(st.isDayOff, false, 'Disabled custom holiday must not be day off');

      const deleted = await holidayService.deleteCustomHoliday(h.id);
      assert.strictEqual(deleted, true);
    });

    await runTest('3.2: override_workday cancels built-in holiday', async () => {
      const ov = await holidayService.addCustomHoliday({
        type: 'override_workday',
        title: 'Ramazon hayiti boshqa kunga ko‘chdi',
        start_date: '2027-03-10',
        end_date: '2027-03-10',
      });
      const st = await holidayService.getDateStatus('2027-03-10');
      assert.strictEqual(st.isDayOff, false);
      assert.strictEqual(st.isOverriddenWorkday, true);
      await holidayService.deleteCustomHoliday(ov.id);
    });

    await runTest('3.3: Reject invalid / inverted date ranges', () => {
      assert.strictEqual(holidayService.parseHolidayDateRange('2026-02-30'), null);
      assert.strictEqual(holidayService.parseHolidayDateRange('2026-12-10..2026-12-01'), null);
      assert.strictEqual(holidayService.parseHolidayDateRange('2026-01-01..2027-01-01'), null);
    });

    await runTest('3.4: XSS / HTML escaping on custom title & greeting', async () => {
      const h = await holidayService.addCustomHoliday({
        type: 'admin_holiday',
        title: '<script>alert(1)</script> Bayram',
        greeting_text: 'Tabrik <b>HTML</b> & "quote"',
        start_date: '2026-11-26',
        end_date: '2026-11-26',
      });
      const st = await holidayService.getDateStatus('2026-11-26');
      const msg = holidayService.formatHolidayGreetingMessage(st);
      assert.ok(!msg.includes('<script>'), 'Raw <script> tag must be escaped');
      assert.ok(msg.includes('&lt;script&gt;'), 'Escaped <script> must be present');
      await holidayService.deleteCustomHoliday(h.id);
    });

    // =======================================================================
    // Suite 4: Feature Flag Governance & Circuit Breaker
    // =======================================================================
    console.log('\n--- Suite 4: Feature Flag Governance ---');

    await runTest('4.1: FEATURE_SMART_HOLIDAYS defaults to ADMIN_ONLY and gates properly', async () => {
      assert.strictEqual(featureFlagService.getFeatureState('FEATURE_SMART_HOLIDAYS'), featureFlagService.STATES.ADMIN_ONLY);
      assert.strictEqual(await featureFlagService.isFeatureEnabled('FEATURE_SMART_HOLIDAYS', ADMIN_UID), true);
      assert.strictEqual(await featureFlagService.isFeatureEnabled('FEATURE_SMART_HOLIDAYS', STUDENT_UID), false);
    });

    await runTest('4.2: Circuit breaker auto-downgrades on 3 errors', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_HOLIDAYS', featureFlagService.STATES.PUBLIC);
      for (let i = 0; i < 3; i++) {
        await errorReporter.report(new Error(`Simulated holiday error ${i}`), {
          source: 'test_smart_holidays',
          featureKey: 'FEATURE_SMART_HOLIDAYS',
        });
      }
      assert.strictEqual(
        featureFlagService.getFeatureState('FEATURE_SMART_HOLIDAYS'),
        featureFlagService.STATES.ADMIN_ONLY
      );
      featureFlagService.resetFeatureBreaker('FEATURE_SMART_HOLIDAYS', featureFlagService.STATES.ADMIN_ONLY);
    });

    // =======================================================================
    // Suite 5: Smart Schedule Dispatcher Integration
    // =======================================================================
    console.log('\n--- Suite 5: Smart Schedule Dispatcher Integration ---');

    await runTest('5.1: 2026-12-08 08:00 sends greeting ONCE and suppresses schedule; 09:15 suppresses bell', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_HOLIDAYS', featureFlagService.STATES.PUBLIC);
      const sentMessages = [];
      const mockBot = {
        telegram: {
          sendMessage: async (chatId, text) => {
            sentMessages.push({ chatId, text });
            return { message_id: 1 };
          },
        },
      };

      const uid = 810001;
      const origGetSubs = dbService.getAllActiveScheduleSubscribers;
      const origGetNotes = dbService.getDueNotesForLesson;
      const origGetSched = scheduleService.getGroupScheduleForDay;

      dbService.getAllActiveScheduleSubscribers = async () => [{
        telegram_id: uid,
        group_name: 'BHA-56/24i',
        notify_mode: 'standard_both',
        pre_class_5min_bell: true,
        building_change_alert: true,
      }];
      dbService.getDueNotesForLesson = async () => [];
      scheduleService.getGroupScheduleForDay = () => [
        { period: 1, subject: 'Moliya (Ma)', room: '101', startTime: '08:00', endTime: '09:20' },
        { period: 2, subject: 'Audit (Sem)', room: '102', startTime: '09:30', endTime: '10:50' },
      ];

      try {
        // First 08:00 tick -> sends greeting
        await dispatcher.runSmartScheduleIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-08T08:00:00+05:00'),
        });
        assert.strictEqual(sentMessages.length, 1);
        assert.ok(sentMessages[0].text.includes('Konstitutsiya'));
        assert.ok(!sentMessages[0].text.includes('Bugungi dars jadvalingiz'));

        // Second 08:05 tick -> deduplicated
        await dispatcher.runSmartScheduleIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-08T08:05:00+05:00'),
        });
        assert.strictEqual(sentMessages.length, 1, 'Second tick must be deduplicated');

        // 09:15 tick -> 5-min bell suppressed
        await dispatcher.runSmartScheduleIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-08T09:15:00+05:00'),
        });
        assert.strictEqual(sentMessages.length, 1, '5-min pre-class bell must be suppressed on holiday');
      } finally {
        dbService.getAllActiveScheduleSubscribers = origGetSubs;
        dbService.getDueNotesForLesson = origGetNotes;
        scheduleService.getGroupScheduleForDay = origGetSched;
      }
    });

    await runTest('5.2: 2026-12-07 20:00 sends evening Constitution Day notice instead of schedule', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_HOLIDAYS', featureFlagService.STATES.PUBLIC);
      const sentMessages = [];
      const mockBot = {
        telegram: {
          sendMessage: async (chatId, text) => {
            sentMessages.push({ chatId, text });
            return { message_id: 1 };
          },
        },
      };
      const uid = 810002;
      const origGetSubs = dbService.getAllActiveScheduleSubscribers;
      const origGetNotes = dbService.getDueNotesForLesson;
      const origGetSched = scheduleService.getGroupScheduleForDay;

      dbService.getAllActiveScheduleSubscribers = async () => [{
        telegram_id: uid,
        group_name: 'BHA-56/24i',
        notify_mode: 'standard_both',
        pre_class_5min_bell: true,
      }];
      dbService.getDueNotesForLesson = async () => [];
      scheduleService.getGroupScheduleForDay = () => [
        { period: 1, subject: 'Moliya (Ma)', room: '101', startTime: '08:00', endTime: '09:20' },
      ];

      try {
        await dispatcher.runSmartScheduleIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-07T20:00:00+05:00'),
        });
        assert.strictEqual(sentMessages.length, 1);
        assert.ok(sentMessages[0].text.includes('Ertaga'));
        assert.ok(sentMessages[0].text.includes('Konstitutsiya'));
      } finally {
        dbService.getAllActiveScheduleSubscribers = origGetSubs;
        dbService.getDueNotesForLesson = origGetNotes;
        scheduleService.getGroupScheduleForDay = origGetSched;
      }
    });

    await runTest('5.3: 2026-01-14 07:00 sends normal schedule WITH Vatan himoyachilari banner', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_HOLIDAYS', featureFlagService.STATES.PUBLIC);
      const sentMessages = [];
      const mockBot = {
        telegram: {
          sendMessage: async (chatId, text) => {
            sentMessages.push({ chatId, text });
            return { message_id: 1 };
          },
        },
      };
      const uid = 810003;
      const origGetSubs = dbService.getAllActiveScheduleSubscribers;
      const origGetNotes = dbService.getDueNotesForLesson;
      const origGetSched = scheduleService.getGroupScheduleForDay;
      const origFetchToday = scheduleService.fetchTodaySchedule;

      dbService.getAllActiveScheduleSubscribers = async () => [{
        telegram_id: uid,
        group_name: 'BHA-56/24i',
        notify_mode: 'shift_aware',
      }];
      dbService.getDueNotesForLesson = async () => [];
      scheduleService.getGroupScheduleForDay = () => [
        { period: 1, subject: 'Moliya (Ma)', room: '101', startTime: '08:00', endTime: '09:20' },
      ];
      scheduleService.fetchTodaySchedule = async () => '1-para: Moliya (Ma)';

      try {
        await dispatcher.runSmartScheduleIntervalTick(mockBot, {
          nowOverride: new Date('2026-01-14T07:00:00+05:00'),
        });
        assert.strictEqual(sentMessages.length, 1);
        assert.ok(sentMessages[0].text.includes('Vatan himoyachilari'));
        assert.ok(sentMessages[0].text.includes('Moliya'));
      } finally {
        dbService.getAllActiveScheduleSubscribers = origGetSubs;
        dbService.getDueNotesForLesson = origGetNotes;
        scheduleService.getGroupScheduleForDay = origGetSched;
        scheduleService.fetchTodaySchedule = origFetchToday;
      }
    });

    await runTest('5.4: Multi-day vacation day 1 greets, day 2 silently suppresses schedule', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_HOLIDAYS', featureFlagService.STATES.PUBLIC);
      const vac = await holidayService.addCustomHoliday({
        type: 'admin_vacation',
        title: "Bahorgi ta'til",
        start_date: '2026-04-06',
        end_date: '2026-04-08',
        greeting_mode: 'first_day',
      });

      const sentMessages = [];
      const mockBot = {
        telegram: {
          sendMessage: async (chatId, text) => {
            sentMessages.push({ chatId, text });
            return { message_id: 1 };
          },
        },
      };
      const uid = 810004;
      const origGetSubs = dbService.getAllActiveScheduleSubscribers;
      const origGetNotes = dbService.getDueNotesForLesson;
      const origGetSched = scheduleService.getGroupScheduleForDay;

      dbService.getAllActiveScheduleSubscribers = async () => [{
        telegram_id: uid,
        group_name: 'BHA-56/24i',
        notify_mode: 'standard_both',
      }];
      dbService.getDueNotesForLesson = async () => [];
      scheduleService.getGroupScheduleForDay = () => [
        { period: 1, subject: 'Moliya (Ma)', room: '101', startTime: '08:00', endTime: '09:20' },
      ];

      try {
        await dispatcher.runSmartScheduleIntervalTick(mockBot, {
          nowOverride: new Date('2026-04-06T08:00:00+05:00'),
        });
        assert.strictEqual(sentMessages.length, 1, 'Day 1 of vacation must send greeting');

        await dispatcher.runSmartScheduleIntervalTick(mockBot, {
          nowOverride: new Date('2026-04-07T08:00:00+05:00'),
        });
        assert.strictEqual(sentMessages.length, 1, 'Day 2 of vacation must silently suppress schedule');
      } finally {
        dbService.getAllActiveScheduleSubscribers = origGetSubs;
        dbService.getDueNotesForLesson = origGetNotes;
        scheduleService.getGroupScheduleForDay = origGetSched;
        await holidayService.deleteCustomHoliday(vac.id);
      }
    });

    await runTest('5.5: Non-admin receives normal fallback schedule when flag is ADMIN_ONLY', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_HOLIDAYS', featureFlagService.STATES.ADMIN_ONLY);
      const sentMessages = [];
      const mockBot = {
        telegram: {
          sendMessage: async (chatId, text) => {
            sentMessages.push({ chatId, text });
            return { message_id: 1 };
          },
        },
      };
      const origGetSubs = dbService.getAllActiveScheduleSubscribers;
      const origGetNotes = dbService.getDueNotesForLesson;
      const origGetSched = scheduleService.getGroupScheduleForDay;
      const origFetchToday = scheduleService.fetchTodaySchedule;

      dbService.getAllActiveScheduleSubscribers = async () => [{
        telegram_id: STUDENT_UID,
        group_name: 'BHA-56/24i',
        notify_mode: 'standard_both',
      }];
      dbService.getDueNotesForLesson = async () => [];
      scheduleService.getGroupScheduleForDay = () => [
        { period: 1, subject: 'Moliya (Ma)', room: '101', startTime: '08:00', endTime: '09:20' },
      ];
      scheduleService.fetchTodaySchedule = async () => '1-para: Moliya (Ma)';

      try {
        await dispatcher.runSmartScheduleIntervalTick(mockBot, {
          nowOverride: new Date('2026-12-08T07:30:00+05:00'),
        });
        assert.strictEqual(sentMessages.length, 1);
        assert.ok(sentMessages[0].text.includes('Bugungi dars jadvalingiz'));
      } finally {
        dbService.getAllActiveScheduleSubscribers = origGetSubs;
        dbService.getDueNotesForLesson = origGetNotes;
        scheduleService.getGroupScheduleForDay = origGetSched;
        scheduleService.fetchTodaySchedule = origFetchToday;
      }
    });

    // =======================================================================
    // Suite 6: Interactive Handler & CLI Tests
    // =======================================================================
    console.log('\n--- Suite 6: Interactive Handler & CLI Tests ---');

    await runTest('6.1: parseHolidayDateRange parses ISO and dot-separated formats', () => {
      assert.deepStrictEqual(holidayService.parseHolidayDateRange('2026-12-28'), {
        startDate: '2026-12-28',
        endDate: '2026-12-28',
      });
      assert.deepStrictEqual(holidayService.parseHolidayDateRange('28.12.2026 - 10.01.2027'), {
        startDate: '2026-12-28',
        endDate: '2027-01-10',
      });
      assert.deepStrictEqual(holidayService.parseHolidayDateRange('2026-12-28..2027-01-10'), {
        startDate: '2026-12-28',
        endDate: '2027-01-10',
      });
    });

    await runTest('6.2: cmdJadval renders Constitution Day card on 2026-12-08 when enabled', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_HOLIDAYS', featureFlagService.STATES.PUBLIC);
      const origGetClass = dbService.getUserClass;
      dbService.getUserClass = async () => 'BHA-56/24i';
      let replyText = '';
      const mockCtx = {
        from: { id: STUDENT_UID },
        chat: { id: STUDENT_UID, type: 'private' },
        reply: async (t) => { replyText = t; },
      };
      try {
        await scheduleHandler.cmdJadval(mockCtx, { nowOverride: new Date('2026-12-08T10:00:00+05:00') });
        assert.ok(replyText.includes('Konstitutsiya'));
        assert.ok(replyText.includes('dam olish kuni'));
      } finally {
        dbService.getUserClass = origGetClass;
      }
    });

    await runTest('6.3: /tatil creates vacation for admin and adminGuard rejects non-admin', async () => {
      let deniedMsg = '';
      const guarded = adminGuard((ctx) => holidayAdminHandler.handleQuickHolidayCommand(ctx, 'admin_vacation'));
      await guarded({
        from: { id: STUDENT_UID },
        message: { text: '/tatil 2026-12-28 2027-01-10 Qishki' },
        reply: async (t) => { deniedMsg = t; },
      });
      assert.ok(deniedMsg.includes('adminlari uchun'));

      let adminMsg = '';
      await guarded({
        from: { id: ADMIN_UID },
        message: { text: '/tatil 2026-12-28 2027-01-10 Qishki tatil' },
        reply: async (t) => { adminMsg = t; },
      });
      assert.ok(adminMsg.includes('Saqlandi'));
      const list = await holidayService.listCustomHolidays();
      assert.ok(list.some((e) => e.title === 'Qishki tatil'));
    });

    await runTest('6.4: /bayramlar renders student calendar view', async () => {
      await featureFlagService.setFeatureState('FEATURE_SMART_HOLIDAYS', featureFlagService.STATES.PUBLIC);
      let out = '';
      await holidayAdminHandler.cmdStudentHolidays({
        from: { id: STUDENT_UID },
        chat: { id: STUDENT_UID, type: 'private' },
        reply: async (t) => { out = t; },
      });
      assert.ok(out.includes('BAYRAMLAR VA TA’TIL TAQVIMI'));
    });

    console.log(`\n========================================`);
    console.log(`Test Results: ${passedTests}/${totalTests} passed`);
    console.log(`========================================\n`);

    if (passedTests !== totalTests) {
      process.exit(1);
    }
    console.log('🎉 ALL SMART HOLIDAY TESTS PASSED CLEANLY!\n');
  } finally {
    featureFlagService.setAdminList(origAdmins);
    if (Array.isArray(config.ADMIN_IDS)) {
      config.ADMIN_IDS.length = 0;
      config.ADMIN_IDS.push(...origConfigAdminIds);
    }
    await featureFlagService.setFeatureState('FEATURE_SMART_HOLIDAYS', origFlagState).catch(() => {});
    holidayService.resetForTests();
    holidayService.setMemoryOnlyMode(false);
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
