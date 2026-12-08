'use strict';

/**
 * Backward-compatible facade combining:
 * - scheduleDiffService.js (hash, semantic diff, alert formatting & watcher)
 * - smartScheduleDispatcher.js (interval tick via isTimeInWindow('20:30'), briefings, 5-min bell, note reminders)
 */

const diffService = require('./scheduleDiffService');
const dispatcher = require('./smartScheduleDispatcher');

module.exports = {
  setBotInstance: diffService.setBotInstance,
  notifyGroupScheduleChanged: diffService.notifyGroupScheduleChanged,
  checkScheduleChanges: diffService.checkScheduleChanges,
  forceAlertGroup: diffService.forceAlertGroup,
  diffGroupSchedules: diffService.diffGroupSchedules,
  computeScheduleHash: diffService.computeScheduleHash,
  getSimplifiedSchedule: diffService.getSimplifiedSchedule,
  formatChangeAlert: diffService.formatChangeAlert,
  getWatcherStatus: diffService.getWatcherStatus,
  dispatchGroupAlerts: diffService.dispatchGroupAlerts,
  runSmartScheduleIntervalTick: dispatcher.runSmartScheduleIntervalTick,
  runSmartScheduleMinuteTick: dispatcher.runSmartScheduleIntervalTick,
  sendDailyBriefingCard: dispatcher.sendDailyBriefingCard,
  sendHolidayGreetingCard: dispatcher.sendHolidayGreetingCard,
  sendPreEndBellAlert: dispatcher.sendPreEndBellAlert,
  deliverNoteReminder: dispatcher.deliverNoteReminder,
};
