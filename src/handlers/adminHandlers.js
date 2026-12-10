'use strict';

/**
 * Admin Handlers Master Facade & Router
 *
 * Decomposed into modular domain submodules:
 * - ./admin/adminShared.js            - Sanitization, LRU cache, dashboard content builders
 * - ./admin/adminDashboardUsers.js    - Dashboard entry, user search/stats/pagination, reply & contact
 * - ./admin/adminBroadcast.js         - Broadcast composer, album buffering, BullMQ offloading
 * - ./admin/adminContentTimetable.js  - Official test creation, EduPage sync & emergency upload
 */

const logger = require('../core/logger');
const { clearState, safeEdit, adminGuard } = require('../core/utils');
const { buildPanelContent } = require('./admin/adminShared');
const dashboardUsers = require('./admin/adminDashboardUsers');
const broadcast = require('./admin/adminBroadcast');
const contentTimetable = require('./admin/adminContentTimetable');

const { cbReplyStart } = dashboardUsers;

async function cbAdminCancel(ctx) {
  broadcast.clearAdminMediaGroupBuffers(ctx.from.id);
  clearState(ctx);
  await ctx.answerCbQuery('❌ Bekor qilindi').catch(() => {});
  try {
    const { text, kb } = await buildPanelContent();
    await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
  } catch (err) {
    logger.error('cbAdminCancel', err);
  }
}

function register(bot) {
  // Commands
  bot.command('admin', dashboardUsers.cmdAdmin);
  bot.command(['refresh_all_timetable', 'refresh_all_timetables', 'sync_timetables'], adminGuard(contentTimetable.cmdRefreshAllTimetable));
  bot.command(['stop_refresh_timetable', 'stop_sync_timetables'], adminGuard(contentTimetable.cmdStopRefreshTimetable));
  bot.command(['edupage_status', 'edupage'], adminGuard(contentTimetable.cmdEduPageStatus));
  bot.command(['edupage_test', 'test_edupage'], adminGuard(contentTimetable.cmdEduPageTest));
  bot.command(['upload_timetable', 'import_timetable'], adminGuard(contentTimetable.cmdUploadTimetable));
  bot.action('admin_edupage_status', adminGuard(contentTimetable.cmdEduPageStatus));
  bot.action('admin_upload_timetable_prompt', adminGuard(contentTimetable.cmdUploadTimetable));

  // Dashboard
  bot.action('admin_panel_main',        adminGuard(dashboardUsers.cbAdminPanelMain));
  bot.action('admin_refresh_dashboard', adminGuard(dashboardUsers.cbAdminRefreshDashboard));
  bot.action('admin_sync_timetables',   adminGuard(contentTimetable.cbAdminSyncTimetables));
  bot.action('admin_cancel',            adminGuard(cbAdminCancel));

  // Users
  bot.action(/^admin_users_page_\d+$/, adminGuard(dashboardUsers.cbAdminUsersList));
  bot.action('admin_search_user',      adminGuard(dashboardUsers.cbAdminSearchUser));
  bot.action(/^admin_show_user_\d+$/,  adminGuard(dashboardUsers.cbAdminShowUser));
  bot.action(/^admin_user_stats_\d+$/, adminGuard(dashboardUsers.cbAdminUserStats));
  bot.action(/^admin_beta_toggle_\d+$/, adminGuard(dashboardUsers.cbAdminToggleBetaUser));

  // Stats
  bot.action('admin_stats', adminGuard(dashboardUsers.cbAdminStats));

  // Broadcast
  bot.action('admin_broadcast',         adminGuard(broadcast.cbAdminBroadcast));
  bot.action(/^admin_bc_aud_(all|with_group|without_group|group)$/, adminGuard(broadcast.cbAdminBroadcastAudience));
  bot.action('admin_bc_rewrite',      adminGuard(broadcast.cbAdminBroadcastRewrite));
  bot.action('admin_broadcast_confirm', adminGuard(broadcast.cbBroadcastConfirm));
  bot.action(/^admin_bc_refresh_[a-zA-Z0-9_-]+$/, adminGuard(broadcast.cbBroadcastRefresh));

  // Reply
  bot.action(/^reply_\d+$/, adminGuard(cbReplyStart));

  // Test creation
  bot.action('admin_add_test',         adminGuard(contentTimetable.cbAdminAddTest));
  bot.action(/^adm_subj_\w+$/,         adminGuard(contentTimetable.cbAdmSubj));
  bot.action(/^adm_fmt_(text|docx)$/,  adminGuard(contentTimetable.cbAdmFmt));
  bot.action(/^adm_switch_(text|docx)$/, adminGuard(contentTimetable.cbAdmSwitchFmt));
  bot.action('adm_preview',            adminGuard(contentTimetable.cbAdmPreview));
  bot.action('adm_reset',              adminGuard(contentTimetable.cbAdmReset));
  bot.action('adm_finish',             adminGuard(contentTimetable.cbAdmFinish));

  // Misc
  bot.action('cancel_contact', dashboardUsers.cbCancelContact);
}

module.exports = {
  register,
  onBroadcastMessage: broadcast.onBroadcastMessage,
  onBroadcastGroupInput: broadcast.onBroadcastGroupInput,
  onBroadcastConfirmInput: broadcast.onBroadcastConfirmInput,
  onAdminSearchInput: dashboardUsers.onAdminSearchInput,
  onReplyMessage: dashboardUsers.onReplyMessage,
  onAdmTestId: contentTimetable.onAdmTestId,
  onAdmTextContent: contentTimetable.onAdmTextContent,
  onAdmDocxContent: contentTimetable.onAdmDocxContent,
  onTimetableUploadMessage: contentTimetable.onTimetableUploadMessage,
  cmdEduPageStatus: contentTimetable.cmdEduPageStatus,
  cmdEduPageTest: contentTimetable.cmdEduPageTest,
  cmdUploadTimetable: contentTimetable.cmdUploadTimetable,
  onContactMessage: dashboardUsers.onContactMessage,
};
