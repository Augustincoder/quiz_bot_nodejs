'use strict';

/**
 * In-Chat Interactive Feature Flag & Rollout Admin Dashboard
 * 
 * Provides:
 * - Real-time in-chat dashboard with current states and auto-kill warnings.
 * - 1-tap state cycling (OFF -> ADMIN_ONLY -> BETA_USERS -> PERCENT_20 -> PERCENT_50 -> PUBLIC -> OFF).
 * - Instant circuit breaker reset for tripped features.
 * - Beta tester cohort management commands (/beta_add, /beta_remove, /beta_list).
 */

const { Markup } = require('telegraf');
const logger = require('../core/logger');
const featureFlagService = require('../services/featureFlagService');
const {
  escapeHtml,
  safeEdit,
  isAdmin: checkIsAdmin,
  adminGuard,
  States,
  setState,
  clearState,
  safeCallbackData,
} = require('../core/utils');

const { STATES } = featureFlagService;

// Ordered sequence for 1-tap state cycling
const STATE_CYCLE = Object.freeze([
  STATES.OFF,
  STATES.ADMIN_ONLY,
  STATES.BETA_USERS,
  STATES.PERCENT_20,
  STATES.PERCENT_50,
  STATES.PUBLIC,
]);

/**
 * Returns human-readable badge with brackets and emoji.
 *
 * @param {string} state 
 * @returns {string} e.g. "🔴 [OFF]", "🔒 [ADMIN]"
 */
function getStateBadge(state) {
  switch (state) {
    case STATES.OFF:
      return '🔴 [OFF]';
    case STATES.ADMIN_ONLY:
      return '🔒 [ADMIN]';
    case STATES.BETA_USERS:
      return '🧪 [BETA]';
    case STATES.PERCENT_10:
      return '📊 [10%]';
    case STATES.PERCENT_20:
      return '📊 [20%]';
    case STATES.PERCENT_25:
      return '📊 [25%]';
    case STATES.PERCENT_50:
      return '📊 [50%]';
    case STATES.PUBLIC:
      return '🟢 [PUBLIC]';
    default:
      return `⚙️ [${state || 'UNKNOWN'}]`;
  }
}

/**
 * Returns concise badge tag (e.g. "[OFF]", "[ADMIN]").
 *
 * @param {string} state 
 * @returns {string}
 */
function getShortBadge(state) {
  switch (state) {
    case STATES.OFF:
      return '[OFF]';
    case STATES.ADMIN_ONLY:
      return '[ADMIN]';
    case STATES.BETA_USERS:
      return '[BETA]';
    case STATES.PERCENT_10:
      return '[10%]';
    case STATES.PERCENT_20:
      return '[20%]';
    case STATES.PERCENT_25:
      return '[25%]';
    case STATES.PERCENT_50:
      return '[50%]';
    case STATES.PUBLIC:
      return '[PUBLIC]';
    default:
      return `[${state || 'UNKNOWN'}]`;
  }
}

/**
 * Returns user-friendly status description in Uzbek/English.
 *
 * @param {string} state 
 * @returns {string}
 */
function getStateDescription(state) {
  switch (state) {
    case STATES.OFF:
      return "O'chirilgan (Hech kimga ko'rinmaydi)";
    case STATES.ADMIN_ONLY:
      return 'Faqat adminlar (Dogfooding)';
    case STATES.BETA_USERS:
      return 'Beta testerlar guruhi';
    case STATES.PERCENT_10:
      return '10% foydalanuvchilar (Canary)';
    case STATES.PERCENT_20:
      return '20% foydalanuvchilar (Canary)';
    case STATES.PERCENT_25:
      return '25% foydalanuvchilar (Canary)';
    case STATES.PERCENT_50:
      return '50% foydalanuvchilar (Canary)';
    case STATES.PUBLIC:
      return "Hammaga ochiq (100% General Availability)";
    default:
      return state || 'Noma\'lum';
  }
}

/**
 * Cycle to the next rollout state in the defined progression:
 * OFF -> ADMIN_ONLY -> BETA_USERS -> PERCENT_20 -> PERCENT_50 -> PUBLIC -> OFF.
 *
 * @param {string} currentState 
 * @returns {string} Next state
 */
function cycleState(currentState) {
  const idx = STATE_CYCLE.indexOf(currentState);
  if (idx === -1) {
    if (currentState === STATES.PERCENT_10) return STATES.PERCENT_20;
    if (currentState === STATES.PERCENT_25) return STATES.PERCENT_50;
    return STATES.ADMIN_ONLY;
  }
  return STATE_CYCLE[(idx + 1) % STATE_CYCLE.length];
}

/**
 * Render clean HTML dashboard text from features map.
 * Displays all features, current rollout states ([OFF], [ADMIN], [BETA], [20%], [50%], [PUBLIC]),
 * and active auto-kill warnings.
 *
 * @param {Object|Array} flagsMap 
 * @returns {string}
 */
function renderFlagsDashboardText(flagsMap) {
  const features = Array.isArray(flagsMap)
    ? flagsMap
    : Object.values(flagsMap || {});

  const total = features.length;
  const betaCount = (featureFlagService.getBetaUsers && featureFlagService.getBetaUsers())
    ? featureFlagService.getBetaUsers().length
    : 0;

  // Detect active auto-kill warnings
  const trippedFeatures = features.filter(f => Boolean(f.autoKillTriggered));

  let text = `🎛 <b>FEATURE FLAGS & ROLLOUT DASHBOARD</b>\n`;
  text += `━━━━━━━━━━━━━━━━━━━━\n\n`;

  // Auto-kill banner if any feature is tripped
  if (trippedFeatures.length > 0) {
    text += `🚨 <b>[AUTO-KILL / CIRCUIT BREAKER FAOL!]</b>\n`;
    text += `<i>Xatolar chegaradan oshgani sababli xavfsizlik rejimi yoqilgan:</i>\n\n`;
    for (const tf of trippedFeatures) {
      const reason = escapeHtml(tf.trippedReason || 'Error threshold exceeded');
      const timeStr = tf.trippedAt ? new Date(tf.trippedAt).toLocaleTimeString('uz-UZ') : 'Yaqinda';
      text += `⚠️ <b>${escapeHtml(tf.key)}</b>: Breaker tripped!\n`;
      text += `   ├─ Yangi holat: <code>${tf.state}</code> (Avval: <code>${tf.previousState || 'PUBLIC'}</code>)\n`;
      text += `   ├─ Sabab: <i>${reason}</i>\n`;
      text += `   └─ Vaqt: <code>${timeStr}</code>\n\n`;
    }
    text += `━━━━━━━━━━━━━━━━━━━━\n\n`;
  }

  // Feature flags list
  if (total === 0) {
    text += `ℹ️ <i>Hozircha tizimda birorta ham feature flag ro'yxatga olinmagan.</i>\n\n`;
    text += `Koddagi <code>isFeatureEnabled('FEATURE_NAME', userId)</code> birinchi chaqirilganda flag avtomatik ro'yxatdan o'tadi.\n\n`;
  } else {
    text += `📋 <b>Mavjud Funksiyalar Ro'yxati (${total} ta):</b>\n\n`;
    for (const feat of features) {
      const badge = getStateBadge(feat.state);
      const desc = getStateDescription(feat.state);
      const errCount = feat.errorCount || 0;
      const threshold = feat.errorThreshold || 3;
      const windowMin = Math.round((feat.windowSeconds || 300) / 60);

      const featName = feat.name ? ` — <i>${escapeHtml(feat.name)}</i>` : '';
      text += `⚙️ <b>${escapeHtml(feat.key)}</b>${featName}\n`;
      text += `   ├─ Holat: <b>${badge}</b>\n`;
      text += `   ├─ Izoh: <i>${desc}</i>\n`;

      if (feat.autoKillTriggered) {
        text += `   └─ 🚨 <b>CIRCUIT BREAKER: O'chirilgan!</b> (Qayta tiklash tugmasini bosing)\n\n`;
      } else {
        text += `   └─ Xatolar: <code>${errCount}/${threshold}</code> (Oyna: ${windowMin}m)\n\n`;
      }
    }
  }

  // Summary footer
  text += `━━━━━━━━━━━━━━━━━━━━\n`;
  text += `👥 <b>Beta Testerlar:</b> <b>${betaCount}</b> ta\n`;
  text += `💡 <i>O'zgartirish uchun quyidagi tugmalarni 1 marta bosing.</i>\n`;
  text += `<i>Oxirgi yangilanish: ${new Date().toLocaleTimeString('uz-UZ')}</i>`;

  return text;
}

/**
 * Build inline keyboard with 1-tap state cycle buttons, breaker reset buttons, and refresh.
 *
 * @param {Object|Array} flagsMap 
 * @returns {Object} Telegraf Markup inline keyboard
 */
function buildFlagsKeyboard(flagsMap) {
  const features = Array.isArray(flagsMap)
    ? flagsMap
    : Object.values(flagsMap || {});

  const rows = [];

  for (const feat of features) {
    const badge = getShortBadge(feat.state);
    const key = feat.key;

    // Toggle button
    const toggleBtn = Markup.button.callback(
      `🔄 ${key}: ${badge}`,
      `flag_toggle_${key}`
    );
    rows.push([toggleBtn]);

    // If circuit breaker is tripped, offer instant reset button
    if (feat.autoKillTriggered) {
      const resetBtn = Markup.button.callback(
        `⚡ Breaker Reset: ${key}`,
        `flag_reset_${key}`
      );
      rows.push([resetBtn]);
    }
  }

  // Beta cohort & controls row
  const betaCount = (featureFlagService.getBetaUsers && featureFlagService.getBetaUsers())
    ? featureFlagService.getBetaUsers().length
    : 0;
  rows.push([
    Markup.button.callback(`👥 Beta Testerlar (${betaCount})`, 'beta_manage'),
    Markup.button.callback('➕ Beta Qo\'shish', 'beta_add_prompt'),
  ]);

  // Controls row
  rows.push([
    Markup.button.callback('🔄 Yangilash', 'flags_refresh'),
    Markup.button.callback('🔙 Dashboard', 'admin_panel_main'),
  ]);

  return Markup.inlineKeyboard(rows);
}

/**
 * Safely get dbService without creating circular load issues in unit tests.
 */
function getDbService() {
  try {
    return require('../services/dbService');
  } catch {
    return null;
  }
}

/**
 * Check if current user is an admin (shared guard helper).
 */
function isAuthorizedAdmin(userId) {
  return checkIsAdmin ? checkIsAdmin(userId) : featureFlagService.isAdmin(userId);
}

/**
 * Normalize a raw username, t.me link, or Telegram ID token.
 *
 * @param {string} raw
 * @returns {string|null}
 */
function normalizeBetaTarget(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let clean = raw.trim();
  if (!clean) return null;

  clean = clean.replace(/^https?:\/\/(www\.)?(t\.me|telegram\.me)\//i, '');
  clean = clean.replace(/^(t\.me|telegram\.me)\//i, '');
  clean = clean.split(/[?#]/)[0];
  clean = clean.replace(/^@/, '').trim();
  return clean || null;
}

/**
 * Parse userId or username argument from command text.
 * Handles formats:
 * - "/beta_add 123456789" -> "123456789"
 * - "/beta_add @john_doe" -> "john_doe"
 * - "/beta_add   alice  " -> "alice"
 * - "123456789" -> "123456789"
 * - "@bob" -> "bob"
 *
 * @param {string} text
 * @returns {string|null} Clean user identifier or null if missing
 */
function parseBetaUserArg(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  // If text starts with a command (e.g. /beta_add or /beta_remove)
  const parts = trimmed.split(/\s+/);
  let rawArg = null;
  if (parts[0].startsWith('/')) {
    if (parts.length < 2) return null;
    rawArg = parts.slice(1).join(' ').trim();
  } else {
    rawArg = trimmed;
  }

  return normalizeBetaTarget(rawArg);
}

/**
 * Split input into one or more beta targets.
 * Preserves multi-word full names (e.g. "Alisher Navoiy") as a single search query,
 * while supporting comma/newline lists or multiple @usernames / numeric IDs.
 *
 * @param {string} text
 * @returns {Array<string>}
 */
function parseMultipleBetaTargets(text) {
  if (!text || typeof text !== 'string') return [];
  const trimmed = text.trim();
  if (!trimmed) return [];

  if (/[,\n;]/.test(trimmed)) {
    return trimmed
      .split(/[,\n;]+/)
      .map(normalizeBetaTarget)
      .filter(Boolean);
  }

  const words = trimmed.split(/\s+/);
  if (
    words.length > 1 &&
    words.every((w) => /^(@|https?:\/\/t\.me\/|t\.me\/|\d+$)/i.test(w))
  ) {
    return words.map(normalizeBetaTarget).filter(Boolean);
  }

  const single = normalizeBetaTarget(trimmed);
  return single ? [single] : [];
}

/**
 * Resolve target user by ID, username, or name from database if possible.
 *
 * @param {string} target
 * @returns {Promise<{ id: string|null, username: string|null, fullName: string|null, matches: Array }>}
 */
async function resolveUserTarget(target) {
  if (!target) return { id: null, username: null, fullName: null, matches: [] };
  const clean = normalizeBetaTarget(target);
  if (!clean) return { id: null, username: null, fullName: null, matches: [] };

  const dbService = getDbService();

  // If numeric ID, still enrich profile info from DB if available
  if (/^\d+$/.test(clean)) {
    try {
      if (dbService && typeof dbService.getUserByTelegramId === 'function') {
        const user = await dbService.getUserByTelegramId(clean);
        if (user && user.telegram_id) {
          return {
            id: String(user.telegram_id),
            username: user.username && user.username !== "yo'q" ? user.username : null,
            fullName: user.full_name || null,
            matches: [user],
          };
        }
      }
    } catch (err) {
      logger.debug('featureFlagAdminHandler: numeric ID lookup failed', { error: err.message });
    }
    return { id: clean, username: null, fullName: null, matches: [] };
  }

  // Try DB search by username or full name
  try {
    if (dbService && typeof dbService.searchUsers === 'function') {
      const found = await dbService.searchUsers(clean, 10);
      if (Array.isArray(found) && found.length > 0) {
        const exact = found.find(
          (u) => u.username && u.username.toLowerCase() === clean.toLowerCase()
        );
        if (exact && exact.telegram_id) {
          return {
            id: String(exact.telegram_id),
            username: exact.username || clean,
            fullName: exact.full_name || null,
            matches: [exact],
          };
        }
        if (found.length === 1 && found[0]?.telegram_id) {
          return {
            id: String(found[0].telegram_id),
            username: found[0].username && found[0].username !== "yo'q" ? found[0].username : null,
            fullName: found[0].full_name || null,
            matches: found,
          };
        }
        return {
          id: null,
          username: clean,
          fullName: null,
          matches: found.filter((u) => u && u.telegram_id),
        };
      }
    }
  } catch (err) {
    logger.debug('featureFlagAdminHandler: resolveUserTarget error', { error: err.message });
  }

  return { id: null, username: clean, fullName: null, matches: [] };
}

/**
 * Format compact button label for a user object.
 */
function formatUserBtnLabel(user, prefix = '') {
  const name = (user.full_name || 'Ismsiz').trim().slice(0, 18);
  const uname = user.username && user.username !== "yo'q" && user.username !== 'null'
    ? `@${user.username}`
    : `${user.telegram_id}`;
  return `${prefix}${name} (${uname})`.slice(0, 42);
}

/**
 * Enrich beta IDs with user metadata from DB (safe when DB is unavailable).
 */
async function enrichBetaUsers(betaIds) {
  const dbService = getDbService();
  if (!dbService || typeof dbService.getUserByTelegramId !== 'function') {
    return betaIds.map((id) => ({ telegram_id: String(id), full_name: null, username: null }));
  }

  return Promise.all(
    betaIds.map(async (id) => {
      try {
        const user = await dbService.getUserByTelegramId(id);
        if (user && user.telegram_id) return user;
      } catch {
        // Fallback to raw ID
      }
      return { telegram_id: String(id), full_name: null, username: null };
    })
  );
}

/**
 * Build interactive Beta Management panel text & keyboard.
 */
async function buildBetaManageView() {
  const betaIds = featureFlagService.getBetaUsers() || [];
  const enriched = await enrichBetaUsers(betaIds);

  let text = `🧪 <b>BETA TESTERLAR BOSHQARUVI</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n`;

  if (enriched.length === 0) {
    text += `ℹ️ <i>Hozircha beta testerlar ro'yxati bo'sh.</i>\n\n` +
      `Yangi funksiyalarni <code>[BETA]</code> rejimida sinash uchun pastdagi tugmalar orqali foydalanuvchi qo'shing.`;
  } else {
    text += `👥 Jami: <b>${enriched.length}</b> ta beta tester\n\n`;
    enriched.slice(0, 25).forEach((u, idx) => {
      const name = escapeHtml(u.full_name || 'Foydalanuvchi');
      const uname = u.username && u.username !== "yo'q" && u.username !== 'null'
        ? ` (@${escapeHtml(u.username)})`
        : '';
      text += `${idx + 1}. <a href="tg://user?id=${u.telegram_id}">${name}</a>${uname} — <code>${u.telegram_id}</code>\n`;
    });
    if (enriched.length > 25) {
      text += `\n<i>...va yana ${enriched.length - 25} ta</i>\n`;
    }
    text += `\n<i>O'chirish uchun quyidagi foydalanuvchi tugmasini bosing:</i>`;
  }

  const rows = [
    [Markup.button.callback('➕ Username / ID bilan qo\'shish', 'beta_add_prompt')],
    [Markup.button.callback('👥 Foydalanuvchilardan tanlash', 'beta_pick_users_0')],
  ];

  // Quick 1-tap remove buttons (up to 10 shown as buttons)
  const removable = enriched.slice(0, 10);
  for (let i = 0; i < removable.length; i += 2) {
    const pair = removable.slice(i, i + 2).map((u) =>
      Markup.button.callback(
        formatUserBtnLabel(u, '🗑 '),
        safeCallbackData(`beta_rm_${u.telegram_id}`)
      )
    );
    rows.push(pair);
  }

  rows.push([
    Markup.button.callback('🔄 Yangilash', 'beta_manage'),
    Markup.button.callback('🔙 Feature Flags', 'flags_dash'),
  ]);

  return { text, kb: Markup.inlineKeyboard(rows) };
}

/**
 * Build paginated user picker view so admin can toggle beta access in 1 tap.
 */
async function buildBetaPickUsersView(page = 0) {
  const PAGE_SIZE = 8;
  const dbService = getDbService();
  const betaSet = new Set((featureFlagService.getBetaUsers() || []).map(String));

  if (!dbService || typeof dbService.getUsersPaginated !== 'function') {
    return {
      text: '⚠️ Foydalanuvchilar bazasi hozircha mavjud emas. Username yoki ID orqali qo\'shib ko\'ring.',
      kb: Markup.inlineKeyboard([
        [Markup.button.callback('➕ Username / ID bilan qo\'shish', 'beta_add_prompt')],
        [Markup.button.callback('🔙 Beta Ro\'yxat', 'beta_manage')],
      ]),
    };
  }

  const { users, total } = await dbService.getUsersPaginated(page, PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil((total || 0) / PAGE_SIZE));
  const p = Math.max(0, Math.min(page, totalPages - 1));

  if (!users || users.length === 0) {
    return {
      text: '👥 <b>Foydalanuvchilar topilmadi</b>\n\nHali bot foydalanuvchilari yo\'q.',
      kb: Markup.inlineKeyboard([
        [Markup.button.callback('➕ ID bilan qo\'shish', 'beta_add_prompt')],
        [Markup.button.callback('🔙 Beta Ro\'yxat', 'beta_manage')],
      ]),
    };
  }

  const text =
    `👥 <b>FOYDALANUVCHILARDAN BETA TANLASH</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📊 ${p * PAGE_SIZE + 1}–${Math.min((p + 1) * PAGE_SIZE, total)} / ${total} | 🧪 Beta: <b>${betaSet.size}</b> ta\n\n` +
    `<i>Qo'shish (➕) yoki chiqarish (✅) uchun foydalanuvchini bosing:</i>`;

  const rows = users.map((u) => {
    const isBeta = betaSet.has(String(u.telegram_id));
    return [
      Markup.button.callback(
        formatUserBtnLabel(u, isBeta ? '✅ ' : '➕ '),
        safeCallbackData(`beta_pick_tg_${u.telegram_id}_${p}`)
      ),
    ];
  });

  const nav = [];
  if (p > 0) nav.push(Markup.button.callback('⬅️ Oldingi', `beta_pick_users_${p - 1}`));
  nav.push(Markup.button.callback(`📄 ${p + 1}/${totalPages}`, 'beta_manage'));
  if (p < totalPages - 1) nav.push(Markup.button.callback('Keyingi ➡️', `beta_pick_users_${p + 1}`));
  rows.push(nav);

  rows.push([
    Markup.button.callback('🔍 Username / ID qidirish', 'beta_add_prompt'),
    Markup.button.callback('🔙 Beta Ro\'yxat', 'beta_manage'),
  ]);

  return { text, kb: Markup.inlineKeyboard(rows) };
}

/**
 * Format confirmation message for a single added beta user.
 */
function formatBetaAddedMessage(resolved) {
  let msg = `✅ <b>Beta tester qo'shildi!</b>\n\n`;
  msg += `🆔 <b>Telegram ID:</b> <code>${escapeHtml(resolved.id)}</code>\n`;
  if (resolved.username) {
    msg += `👤 <b>Username:</b> @${escapeHtml(resolved.username)}\n`;
  }
  if (resolved.fullName) {
    msg += `🏷 <b>Ism:</b> ${escapeHtml(resolved.fullName)}\n`;
  }
  msg += `\nEndi ushbu foydalanuvchi <code>[BETA]</code> holatidagi yangi funksiyalardan foydalana oladi.`;
  return msg;
}

/**
 * Action / Command Handler for Feature Flags Dashboard
 * Handles /flags command and flags_dash / flags_refresh callbacks.
 *
 * @param {Object} ctx 
 */
async function cbFlagsDashboard(ctx) {
  const userId = ctx.from?.id;

  // Permission check
  const isAuthorized = checkIsAdmin ? checkIsAdmin(userId) : featureFlagService.isAdmin(userId);
  if (!isAuthorized) {
    if (ctx.callbackQuery) {
      return ctx.answerCbQuery('⛔ Faqat bot adminlari uchun!', { show_alert: true }).catch(() => {});
    }
    return ctx.reply('⛔ <b>Kirish taqiqlangan!</b>\n\nBu bo\'lim faqat adminlar uchun.', { parse_mode: 'HTML' }).catch(() => {});
  }

  if (ctx.callbackQuery) {
    await ctx.answerCbQuery('🔄 Dashboard yangilanmoqda...').catch(() => {});
  }

  try {
    if (typeof featureFlagService.init === 'function') {
      await featureFlagService.init().catch(() => {});
    }
    const flagsMap = featureFlagService.getFeatureStates();
    const text = renderFlagsDashboardText(flagsMap);
    const kb = buildFlagsKeyboard(flagsMap);

    if (ctx.callbackQuery) {
      await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', ...kb });
    }
  } catch (err) {
    logger.error('cbFlagsDashboard error:', err);
    if (ctx.callbackQuery) {
      await ctx.answerCbQuery('❌ Dashboard yuklanmadi', { show_alert: true }).catch(() => {});
    } else {
      await ctx.reply('❌ <b>Xatolik yuz berdi:</b> Dashboard yuklanmadi.', { parse_mode: 'HTML' }).catch(() => {});
    }
  }
}

/**
 * 1-Tap Toggle Callback Handler
 * Handles flag_toggle_${featureKey}
 *
 * @param {Object} ctx 
 */
async function cbToggleFlag(ctx) {
  const userId = ctx.from?.id;
  const isAuthorized = checkIsAdmin ? checkIsAdmin(userId) : featureFlagService.isAdmin(userId);
  if (!isAuthorized) {
    return ctx.answerCbQuery('⛔ Ruxsat yo\'q!', { show_alert: true }).catch(() => {});
  }

  let featureKey = null;
  if (ctx.match && ctx.match[1]) {
    featureKey = ctx.match[1];
  } else if (ctx.callbackQuery?.data) {
    featureKey = ctx.callbackQuery.data.replace('flag_toggle_', '');
  }

  if (!featureKey) {
    return ctx.answerCbQuery('⚠️ Noma\'lum parametr').catch(() => {});
  }

  try {
    const currentState = featureFlagService.getFeatureState(featureKey) || STATES.ADMIN_ONLY;
    const nextState = cycleState(currentState);

    await featureFlagService.setFeatureState(featureKey, nextState);
    await ctx.answerCbQuery(`✅ ${featureKey} → ${nextState}`).catch(() => {});

    // Re-render dashboard in-place
    const flagsMap = featureFlagService.getFeatureStates();
    const text = renderFlagsDashboardText(flagsMap);
    const kb = buildFlagsKeyboard(flagsMap);

    await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
  } catch (err) {
    logger.error('cbToggleFlag error:', err);
    await ctx.answerCbQuery('❌ Xatolik yuz berdi', { show_alert: true }).catch(() => {});
  }
}

/**
 * Circuit Breaker Reset Callback Handler
 * Handles flag_reset_${featureKey}
 *
 * @param {Object} ctx 
 */
async function cbResetBreaker(ctx) {
  const userId = ctx.from?.id;
  const isAuthorized = checkIsAdmin ? checkIsAdmin(userId) : featureFlagService.isAdmin(userId);
  if (!isAuthorized) {
    return ctx.answerCbQuery('⛔ Ruxsat yo\'q!', { show_alert: true }).catch(() => {});
  }

  let featureKey = null;
  if (ctx.match && ctx.match[1]) {
    featureKey = ctx.match[1];
  } else if (ctx.callbackQuery?.data) {
    featureKey = ctx.callbackQuery.data.replace('flag_reset_', '');
  }

  if (!featureKey) {
    return ctx.answerCbQuery('⚠️ Noma\'lum parametr').catch(() => {});
  }

  try {
    const resetResult = featureFlagService.resetFeatureBreaker(featureKey);
    const restoredState = resetResult ? resetResult.state : 'ADMIN_ONLY';

    await ctx.answerCbQuery(`⚡ ${featureKey} circuit breaker qayta tiklandi! (${restoredState})`, { show_alert: true }).catch(() => {});

    // Re-render dashboard in-place
    const flagsMap = featureFlagService.getFeatureStates();
    const text = renderFlagsDashboardText(flagsMap);
    const kb = buildFlagsKeyboard(flagsMap);

    await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
  } catch (err) {
    logger.error('cbResetBreaker error:', err);
    await ctx.answerCbQuery('❌ Breaker tiklanmadi', { show_alert: true }).catch(() => {});
  }
}

/**
 * Build interactive candidate buttons when a query matches multiple users.
 */
function buildCandidateSelectionPayload(rawQuery, matches) {
  const top = matches.slice(0, 8);
  const rows = top.map((u) => [
    Markup.button.callback(
      formatUserBtnLabel(u, '➕ '),
      safeCallbackData(`beta_pick_add_${u.telegram_id}`)
    ),
  ]);
  rows.push([
    Markup.button.callback('🔍 Boshqa qidirish', 'beta_add_prompt'),
    Markup.button.callback('🔙 Beta Ro\'yxat', 'beta_manage'),
  ]);

  const text =
    `🔍 <b>"${escapeHtml(rawQuery)}" bo'yicha bir nechta foydalanuvchi topildi:</b>\n\n` +
    `Kerakli foydalanuvchini tanlang:`;

  return { text, kb: Markup.inlineKeyboard(rows) };
}

/**
 * Interactive Beta Cohort Management Dashboard (beta_manage)
 */
async function cbBetaManage(ctx) {
  const userId = ctx.from?.id;
  if (!isAuthorizedAdmin(userId)) {
    return ctx.answerCbQuery('⛔ Ruxsat yo\'q!', { show_alert: true }).catch(() => {});
  }

  if (ctx.callbackQuery) {
    await ctx.answerCbQuery().catch(() => {});
  }

  try {
    if (typeof featureFlagService.init === 'function') {
      await featureFlagService.init().catch(() => {});
    }
    const { text, kb } = await buildBetaManageView();
    if (ctx.callbackQuery) {
      await safeEdit(ctx, text, { parse_mode: 'HTML', disable_web_page_preview: true, ...kb });
    } else {
      await ctx.reply(text, { parse_mode: 'HTML', disable_web_page_preview: true, ...kb });
    }
  } catch (err) {
    logger.error('cbBetaManage error:', err);
    if (ctx.callbackQuery) {
      await ctx.answerCbQuery('❌ Yuklashda xatolik', { show_alert: true }).catch(() => {});
    }
  }
}

/**
 * Prompt admin to type username, Telegram ID, name, or forward a message (beta_add_prompt)
 */
async function cbBetaAddPrompt(ctx) {
  const userId = ctx.from?.id;
  if (!isAuthorizedAdmin(userId)) {
    return ctx.answerCbQuery('⛔ Ruxsat yo\'q!', { show_alert: true }).catch(() => {});
  }

  if (ctx.callbackQuery) {
    await ctx.answerCbQuery().catch(() => {});
  }

  setState(ctx, States.ADMIN_BETA_ADD);

  const text =
    `🧪 <b>BETA TESTER QO'SHISH</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `Foydalanuvchilar orasidan qo'shish uchun quyidagilardan birini yuboring:\n\n` +
    `• 📛 <code>@username</code> yoki <code>username</code>\n` +
    `• 🆔 Telegram ID (masalan: <code>123456789</code>)\n` +
    `• 👤 Ism-familiya (bot bazasidan qidiradi)\n` +
    `• 📨 Yoki foydalanuvchining xabarini <b>forward</b> qiling\n\n` +
    `<i>Bir nechta foydalanuvchini vergul bilan ham yuborish mumkin:\n` +
    `<code>@user1, @user2, 123456789</code></i>`;

  const kb = Markup.inlineKeyboard([
    [Markup.button.callback('👥 Foydalanuvchilardan tanlash', 'beta_pick_users_0')],
    [Markup.button.callback('❌ Bekor qilish', 'beta_add_cancel')],
  ]);

  if (ctx.callbackQuery) {
    await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
  } else {
    await ctx.reply(text, { parse_mode: 'HTML', ...kb });
  }
}

/**
 * Cancel beta add prompt and return to beta management panel (beta_add_cancel)
 */
async function cbBetaAddCancel(ctx) {
  const userId = ctx.from?.id;
  if (!isAuthorizedAdmin(userId)) {
    return ctx.answerCbQuery('⛔ Ruxsat yo\'q!', { show_alert: true }).catch(() => {});
  }
  clearState(ctx);
  await ctx.answerCbQuery('❌ Bekor qilindi').catch(() => {});
  return cbBetaManage(ctx);
}

/**
 * Text/Forward input handler when admin is in States.ADMIN_BETA_ADD
 */
async function onBetaAddInput(ctx) {
  const userId = ctx.from?.id;
  if (!isAuthorizedAdmin(userId)) {
    clearState(ctx);
    return ctx.reply('⛔ <b>Kirish taqiqlangan!</b>', { parse_mode: 'HTML' }).catch(() => {});
  }

  // 1. Support forwarded message from target user
  const fwdUser = ctx.message?.forward_from || ctx.message?.forward_origin?.sender_user;
  if (fwdUser && fwdUser.id) {
    clearState(ctx);
    const targetId = String(fwdUser.id);
    await featureFlagService.addBetaUser(targetId);
    const fullName = [fwdUser.first_name, fwdUser.last_name].filter(Boolean).join(' ') || null;
    const msg = formatBetaAddedMessage({
      id: targetId,
      username: fwdUser.username || null,
      fullName,
    });
    return ctx.reply(msg, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('➕ Yana qo\'shish', 'beta_add_prompt'),
          Markup.button.callback('🧪 Beta Ro\'yxat', 'beta_manage'),
        ],
      ]),
    }).catch(() => {});
  }

  // Handle privacy-protected forwarded message
  const fwdSenderName = ctx.message?.forward_sender_name || ctx.message?.forward_origin?.sender_user_name;
  const rawText = (ctx.message?.text || '').trim();
  const effectiveInput = rawText || fwdSenderName || '';

  if (!effectiveInput) {
    return ctx.reply(
      '⚠️ Iltimos, <code>@username</code>, <code>Telegram ID</code> yoki ism yuboring (yoki xabarni forward qiling).',
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'beta_add_cancel')]]),
      }
    ).catch(() => {});
  }

  const targets = parseMultipleBetaTargets(effectiveInput);
  if (targets.length === 0) {
    return ctx.reply(
      '⚠️ Kiritilgan qiymat bo\'sh. Qayta urinib ko\'ring.',
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'beta_add_cancel')]]),
      }
    ).catch(() => {});
  }

  try {
    // Multi-target batch mode
    if (targets.length > 1) {
      clearState(ctx);
      const added = [];
      const failed = [];

      for (const token of targets) {
        const resolved = await resolveUserTarget(token);
        if (resolved.id) {
          await featureFlagService.addBetaUser(resolved.id);
          added.push(resolved);
        } else {
          failed.push(token);
        }
      }

      let msg = `🧪 <b>BETA TESTER QO'SHISH NATIJASI</b>\n━━━━━━━━━━━━━━━━━━━━\n\n`;
      if (added.length > 0) {
        msg += `✅ <b>Qo'shildi (${added.length} ta):</b>\n`;
        added.forEach((u) => {
          const uname = u.username ? ` (@${escapeHtml(u.username)})` : '';
          const fname = u.fullName ? ` — ${escapeHtml(u.fullName)}` : '';
          msg += `• <code>${escapeHtml(u.id)}</code>${uname}${fname}\n`;
        });
        msg += '\n';
      }
      if (failed.length > 0) {
        msg += `❌ <b>Topilmadi (${failed.length} ta):</b>\n`;
        failed.forEach((t) => {
          msg += `• <code>${escapeHtml(t)}</code>\n`;
        });
      }

      return ctx.reply(msg, {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback('➕ Yana qo\'shish', 'beta_add_prompt'),
            Markup.button.callback('🧪 Beta Ro\'yxat', 'beta_manage'),
          ],
          [Markup.button.callback('🎛 Feature Flags', 'flags_dash')],
        ]),
      }).catch(() => {});
    }

    // Single target mode
    const query = targets[0];
    const resolved = await resolveUserTarget(query);

    if (resolved.id) {
      clearState(ctx);
      await featureFlagService.addBetaUser(resolved.id);
      const msg = formatBetaAddedMessage(resolved);
      return ctx.reply(msg, {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback('➕ Yana qo\'shish', 'beta_add_prompt'),
            Markup.button.callback('🧪 Beta Ro\'yxat', 'beta_manage'),
          ],
          [Markup.button.callback('🎛 Feature Flags', 'flags_dash')],
        ]),
      }).catch(() => {});
    }

    if (resolved.matches && resolved.matches.length > 0) {
      clearState(ctx);
      const { text, kb } = buildCandidateSelectionPayload(query, resolved.matches);
      return ctx.reply(text, { parse_mode: 'HTML', ...kb }).catch(() => {});
    }

    // Not found — keep state active so admin can retry immediately
    return ctx.reply(
      `❌ <b>"${escapeHtml(query)}"</b> bo'yicha foydalanuvchi topilmadi.\n\n` +
      `Boshqa <code>@username</code>, ism yoki raqamli <code>Telegram ID</code> kiriting, yoki ro'yxatdan tanlang:`,
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('👥 Foydalanuvchilardan tanlash', 'beta_pick_users_0')],
          [Markup.button.callback('❌ Bekor qilish', 'beta_add_cancel')],
        ]),
      }
    ).catch(() => {});
  } catch (err) {
    clearState(ctx);
    logger.error('onBetaAddInput error:', err);
    return ctx.reply(`❌ Xatolik yuz berdi: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' }).catch(() => {});
  }
}

/**
 * Paginated user picker callback (beta_pick_users_<page>)
 */
async function cbBetaPickUsers(ctx) {
  const userId = ctx.from?.id;
  if (!isAuthorizedAdmin(userId)) {
    return ctx.answerCbQuery('⛔ Ruxsat yo\'q!', { show_alert: true }).catch(() => {});
  }

  await ctx.answerCbQuery().catch(() => {});
  const page = parseInt(ctx.match?.[1] ?? '0', 10) || 0;

  try {
    const { text, kb } = await buildBetaPickUsersView(page);
    await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
  } catch (err) {
    logger.error('cbBetaPickUsers error:', err);
    await ctx.answerCbQuery('❌ Foydalanuvchilarni yuklab bo\'lmadi', { show_alert: true }).catch(() => {});
  }
}

/**
 * 1-tap toggle user in paginated picker (beta_pick_tg_<telegramId>_<page>)
 */
async function cbBetaPickToggle(ctx) {
  const userId = ctx.from?.id;
  if (!isAuthorizedAdmin(userId)) {
    return ctx.answerCbQuery('⛔ Ruxsat yo\'q!', { show_alert: true }).catch(() => {});
  }

  const targetId = ctx.match?.[1];
  const page = parseInt(ctx.match?.[2] ?? '0', 10) || 0;
  if (!targetId) {
    return ctx.answerCbQuery('⚠️ Noto\'g\'ri ID').catch(() => {});
  }

  try {
    const betaSet = new Set((featureFlagService.getBetaUsers() || []).map(String));
    const alreadyBeta = betaSet.has(String(targetId));

    if (alreadyBeta) {
      await featureFlagService.removeBetaUser(targetId);
      await ctx.answerCbQuery(`🗑 ${targetId} beta ro'yxatidan chiqarildi`).catch(() => {});
    } else {
      await featureFlagService.addBetaUser(targetId);
      await ctx.answerCbQuery(`✅ ${targetId} beta tester qilib qo'shildi!`).catch(() => {});
    }

    const { text, kb } = await buildBetaPickUsersView(page);
    await safeEdit(ctx, text, { parse_mode: 'HTML', ...kb });
  } catch (err) {
    logger.error('cbBetaPickToggle error:', err);
    await ctx.answerCbQuery('❌ Xatolik yuz berdi', { show_alert: true }).catch(() => {});
  }
}

/**
 * Add candidate from search results (beta_pick_add_<telegramId>)
 */
async function cbBetaPickAdd(ctx) {
  const userId = ctx.from?.id;
  if (!isAuthorizedAdmin(userId)) {
    return ctx.answerCbQuery('⛔ Ruxsat yo\'q!', { show_alert: true }).catch(() => {});
  }

  const targetId = ctx.match?.[1];
  if (!targetId) {
    return ctx.answerCbQuery('⚠️ Noto\'g\'ri ID').catch(() => {});
  }

  try {
    const resolved = await resolveUserTarget(targetId);
    await featureFlagService.addBetaUser(targetId);
    await ctx.answerCbQuery('✅ Beta tester qo\'shildi!').catch(() => {});

    const msg = formatBetaAddedMessage({
      id: targetId,
      username: resolved.username,
      fullName: resolved.fullName,
    });
    await safeEdit(ctx, msg, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('➕ Yana qo\'shish', 'beta_add_prompt'),
          Markup.button.callback('🧪 Beta Ro\'yxat', 'beta_manage'),
        ],
        [Markup.button.callback('🎛 Feature Flags', 'flags_dash')],
      ]),
    });
  } catch (err) {
    logger.error('cbBetaPickAdd error:', err);
    await ctx.answerCbQuery('❌ Qo\'shishda xatolik', { show_alert: true }).catch(() => {});
  }
}

/**
 * Remove beta user directly from management panel (beta_rm_<telegramId>)
 */
async function cbBetaRemoveOne(ctx) {
  const userId = ctx.from?.id;
  if (!isAuthorizedAdmin(userId)) {
    return ctx.answerCbQuery('⛔ Ruxsat yo\'q!', { show_alert: true }).catch(() => {});
  }

  const targetId = ctx.match?.[1];
  if (!targetId) {
    return ctx.answerCbQuery('⚠️ Noto\'g\'ri ID').catch(() => {});
  }

  try {
    await featureFlagService.removeBetaUser(targetId);
    await ctx.answerCbQuery(`🗑 ${targetId} beta ro'yxatidan o'chirildi`).catch(() => {});
    const { text, kb } = await buildBetaManageView();
    await safeEdit(ctx, text, { parse_mode: 'HTML', disable_web_page_preview: true, ...kb });
  } catch (err) {
    logger.error('cbBetaRemoveOne error:', err);
    await ctx.answerCbQuery('❌ O\'chirishda xatolik', { show_alert: true }).catch(() => {});
  }
}

/**
 * Command Handler: /beta_add <userId or @username>
 *
 * @param {Object} ctx 
 */
async function cmdBetaAdd(ctx) {
  const userId = ctx.from?.id;
  if (!isAuthorizedAdmin(userId)) {
    return ctx.reply('⛔ <b>Kirish taqiqlangan!</b>\n\nBu buyruq faqat bot adminlari uchun.', { parse_mode: 'HTML' }).catch(() => {});
  }

  const rawArg = parseBetaUserArg(ctx.message?.text);
  if (!rawArg) {
    return ctx.reply(
      'ℹ️ <b>Foydalanish:</b>\n\n' +
      '<code>/beta_add &lt;user_id yoki @username&gt;</code>\n\n' +
      '<i>Masalan:</i>\n' +
      '• <code>/beta_add 123456789</code>\n' +
      '• <code>/beta_add @student_user</code>\n\n' +
      'Yoki quyidagi tugmalar orqali interaktiv qo\'shing:',
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('➕ Username / ID bilan qo\'shish', 'beta_add_prompt')],
          [Markup.button.callback('👥 Foydalanuvchilardan tanlash', 'beta_pick_users_0')],
        ]),
      }
    ).catch(() => {});
  }

  try {
    const resolved = await resolveUserTarget(rawArg);
    if (!resolved.id) {
      if (resolved.matches && resolved.matches.length > 0) {
        const { text, kb } = buildCandidateSelectionPayload(rawArg, resolved.matches);
        return ctx.reply(text, { parse_mode: 'HTML', ...kb }).catch(() => {});
      }
      return ctx.reply(
        `❌ <b>Foydalanuvchi topilmadi!</b>\n\n` +
        `<code>@${escapeHtml(rawArg)}</code> foydalanuvchisi bot ma'lumotlar bazasidan topilmadi.\n` +
        `Iltimos, uning raqamli Telegram ID sini kiriting:\n` +
        `<code>/beta_add &lt;user_id&gt;</code>`,
        {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([
            [Markup.button.callback('👥 Foydalanuvchilardan tanlash', 'beta_pick_users_0')],
          ]),
        }
      ).catch(() => {});
    }

    await featureFlagService.addBetaUser(resolved.id);

    const msg = formatBetaAddedMessage(resolved);
    await ctx.reply(msg, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback('🧪 Beta Ro\'yxat', 'beta_manage'),
          Markup.button.callback('🎛 Feature Flags', 'flags_dash'),
        ],
      ]),
    }).catch(() => {});
  } catch (err) {
    logger.error('cmdBetaAdd error:', err);
    await ctx.reply(`❌ Xatolik yuz berdi: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' }).catch(() => {});
  }
}

/**
 * Command Handler: /beta_remove <userId or @username>
 *
 * @param {Object} ctx 
 */
async function cmdBetaRemove(ctx) {
  const userId = ctx.from?.id;
  if (!isAuthorizedAdmin(userId)) {
    return ctx.reply('⛔ <b>Kirish taqiqlangan!</b>\n\nBu buyruq faqat bot adminlari uchun.', { parse_mode: 'HTML' }).catch(() => {});
  }

  const rawArg = parseBetaUserArg(ctx.message?.text);
  if (!rawArg) {
    return ctx.reply(
      'ℹ️ <b>Foydalanish:</b>\n\n' +
      '<code>/beta_remove &lt;user_id yoki @username&gt;</code>\n\n' +
      '<i>Masalan:</i>\n' +
      '• <code>/beta_remove 123456789</code>',
      { parse_mode: 'HTML' }
    ).catch(() => {});
  }

  try {
    const resolved = await resolveUserTarget(rawArg);
    const targetId = resolved.id || rawArg;

    await featureFlagService.removeBetaUser(targetId);

    const msg = `🗑 <b>Beta tester o'chirildi!</b>\n\n` +
      `🆔 <b>ID:</b> <code>${escapeHtml(targetId)}</code>\n` +
      `Ushbu foydalanuvchi beta cohort ro'yxatidan chiqarildi.`;

    await ctx.reply(msg, { parse_mode: 'HTML' }).catch(() => {});
  } catch (err) {
    logger.error('cmdBetaRemove error:', err);
    await ctx.reply(`❌ Xatolik yuz berdi: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' }).catch(() => {});
  }
}

/**
 * Command Handler: /beta_list
 *
 * @param {Object} ctx 
 */
async function cmdBetaList(ctx) {
  const userId = ctx.from?.id;
  if (!isAuthorizedAdmin(userId)) {
    return ctx.reply('⛔ <b>Kirish taqiqlangan!</b>\n\nBu buyruq faqat bot adminlari uchun.', { parse_mode: 'HTML' }).catch(() => {});
  }

  try {
    const { text, kb } = await buildBetaManageView();
    await ctx.reply(text, { parse_mode: 'HTML', disable_web_page_preview: true, ...kb }).catch(() => {});
  } catch (err) {
    logger.error('cmdBetaList error:', err);
    await ctx.reply(`❌ Xatolik yuz berdi: ${escapeHtml(err.message)}`, { parse_mode: 'HTML' }).catch(() => {});
  }
}

/**
 * Register all routes, commands, and interactive callbacks on the bot instance.
 *
 * @param {Object} bot 
 */
function register(bot) {
  if (!bot || typeof bot.command !== 'function') return;

  const guard = adminGuard ? adminGuard : (fn => fn);

  // Commands
  bot.command('flags', guard(cbFlagsDashboard));
  bot.command('beta_add', guard(cmdBetaAdd));
  bot.command('beta_remove', guard(cmdBetaRemove));
  bot.command('beta_list', guard(cmdBetaList));

  // Inline Callbacks
  bot.action('flags_dash', guard(cbFlagsDashboard));
  bot.action('flags_refresh', guard(cbFlagsDashboard));
  bot.action(/^flag_toggle_(.+)$/, guard(cbToggleFlag));
  bot.action(/^flag_reset_(.+)$/, guard(cbResetBreaker));

  // Interactive Beta Management Callbacks
  bot.action('beta_manage', guard(cbBetaManage));
  bot.action('beta_add_prompt', guard(cbBetaAddPrompt));
  bot.action('beta_add_cancel', guard(cbBetaAddCancel));
  bot.action(/^beta_pick_users_(\d+)$/, guard(cbBetaPickUsers));
  bot.action(/^beta_pick_tg_(\d+)_(\d+)$/, guard(cbBetaPickToggle));
  bot.action(/^beta_pick_add_(\d+)$/, guard(cbBetaPickAdd));
  bot.action(/^beta_rm_(\d+)$/, guard(cbBetaRemoveOne));
}

module.exports = {
  cycleState,
  getStateBadge,
  getShortBadge,
  renderFlagsDashboardText,
  buildFlagsKeyboard,
  parseBetaUserArg,
  parseMultipleBetaTargets,
  normalizeBetaTarget,
  resolveUserTarget,
  cbFlagsDashboard,
  cbToggleFlag,
  cbResetBreaker,
  cbBetaManage,
  cbBetaAddPrompt,
  cbBetaAddCancel,
  onBetaAddInput,
  cbBetaPickUsers,
  cbBetaPickToggle,
  cbBetaPickAdd,
  cbBetaRemoveOne,
  cmdBetaAdd,
  cmdBetaRemove,
  cmdBetaList,
  register,
};
