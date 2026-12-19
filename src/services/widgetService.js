'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const util = require('util');
const deflateAsync = util.promisify(zlib.deflate);
const { URL } = require('url');
const logger = require('../core/logger');
const { APP_URL, normalizePublicUrl } = require('../config/config');
const { ByteBoundedCache } = require('../infrastructure/resource-budget/ByteBoundedCache');

let featureFlagService = null;
try {
  featureFlagService = require('./featureFlagService');
} catch {}

/**
 * Validates if a URL is a valid, external HTTPS URL suitable for Telegram WebApp.
 * Telegram Bot API strictly forbids Telegram domains (t.me, telegram.org) in web_app buttons
 * and throws 400 Bad Request: BUTTON_URL_INVALID.
 *
 * @param {string} url
 * @returns {boolean}
 */
function isValidWebAppUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed.startsWith('https://')) return false;
  if (trimmed.length > 2048 || Buffer.byteLength(trimmed, 'utf8') > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === 't.me' ||
      host.endsWith('.t.me') ||
      host === 'telegram.org' ||
      host.endsWith('.telegram.org') ||
      host === 'localhost' ||
      host.endsWith('.local') ||
      host === '127.0.0.1' ||
      host.endsWith('.test')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks if Telegram 10.4 Widget Engine is enabled for a user.
 * @param {string|number} userId
 * @returns {boolean}
 */
function isWidgetEngineEnabled(userId, options = {}) {
  if (!featureFlagService) return true;
  if (featureFlagService.getFeatureState?.('FEATURE_WIDGET_ENGINE') === featureFlagService.STATES?.OFF) {
    return false;
  }
  if (options && options.featureEnabled === true) {
    return true;
  }
  return featureFlagService.isFeatureEnabledSync('FEATURE_WIDGET_ENGINE', userId);
}

// Negative cache for Telegram Bot API 10.4 native in-chat widgets (sendWidget).
// Telegram Bot API 10.4 HTML Bubbles are in restricted pilot; bots not yet whitelisted
// by Telegram receive "400 Bad Request: INPUT_MEDIA_WIDGET_NOT_ALLOWED".
// When encountered, we cache this status (default 1 hour) to eliminate redundant HTTP failures,
// reduce network latency by 150-300ms, and protect the circuit breaker from false trips.
let sendWidgetNotAllowedUntil = 0;

function isNativeSendWidgetAllowed() {
  return Date.now() >= sendWidgetNotAllowedUntil;
}

function markSendWidgetNotAllowed(ttlMs = 60 * 60 * 1000) {
  sendWidgetNotAllowedUntil = Date.now() + ttlMs;
  logger.warn(`[widgetService] Native sendWidget marked not allowed until ${new Date(sendWidgetNotAllowedUntil).toISOString()} (Telegram Bot API 10.4 restricted/not allowed)`);
}

// HMAC Secret Key derivation (uses WIDGET_SECRET, BOT_TOKEN, or secure fallback)
const RAW_SECRET = process.env.WIDGET_SECRET ||
  (process.env.BOT_TOKEN ? crypto.createHmac('sha256', 'widget_v1').update(process.env.BOT_TOKEN).digest('hex') : '') ||
  (process.env.NODE_ENV === 'test' ? 'test_widget_secret_fallback_key' : '');

if (!RAW_SECRET && process.env.NODE_ENV !== 'test') {
  throw new Error('CRITICAL: Neither WIDGET_SECRET nor BOT_TOKEN is configured for secure widgetService.');
}

const SECRET_KEY = crypto.createHash('sha256').update(RAW_SECRET || 'test_widget_secret_fallback_key').digest();

const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour

const { decodeHtmlEntities, escapeHtml: coreEscapeHtml, TTLMap } = require('../core/utils');

// RAM-002: Byte-bounded in-memory store for large payloads (> 400 bytes) with 60-minute TTL
const widgetPayloadStore = new ByteBoundedCache({
  name: 'widgetPayloadStore',
  maxEntries: 500,
  maxSizeBytes: 8 * 1024 * 1024,
  maxEntryBytes: 512 * 1024,
  ttlMs: DEFAULT_TTL_MS,
});
// Token revocation & per-user session version caches
const revokedTokenStore = new TTLMap(DEFAULT_TTL_MS, 2000);
const userVersionStore = new TTLMap(7 * 24 * 60 * 60 * 1000, 5000);

function getUserWidgetVersionSync(userId) {
  if (userId === undefined || userId === null) return 0;
  return Number(userVersionStore.get(String(userId)) || 0);
}

async function bumpUserWidgetVersion(userId) {
  if (userId === undefined || userId === null) return 0;
  const uid = String(userId);
  let nextVer = getUserWidgetVersionSync(uid) + 1;
  try {
    const redis = require('./redisService');
    if (redis && !redis.isDummy && typeof redis.incr === 'function') {
      const redisVer = Number(await redis.incr(`widget:user_ver:${uid}`));
      if (Number.isFinite(redisVer) && redisVer > 0) {
        nextVer = Math.max(nextVer, redisVer);
      }
      await redis.expire?.(`widget:user_ver:${uid}`, 86400 * 7).catch(() => {});
    }
  } catch {}
  userVersionStore.set(uid, nextVer);
  return nextVer;
}

async function revokeWidgetToken(tokenOrJti, ttlMs = DEFAULT_TTL_MS) {
  if (!tokenOrJti || typeof tokenOrJti !== 'string') return false;
  let jti = tokenOrJti.trim();
  let remMs = ttlMs;
  if (jti.includes('.')) {
    const parsed = _verifyRawTokenPayload(jti);
    if (parsed?.jti) {
      jti = parsed.jti;
      remMs = Math.max(1000, (parsed.exp || (Date.now() + ttlMs)) - Date.now());
    }
  }
  revokedTokenStore.set(jti, true, remMs);
  try {
    const redis = require('./redisService');
    if (redis && !redis.isDummy && typeof redis.set === 'function') {
      await redis.set(`widget:revoked:${jti}`, '1', 'EX', Math.max(1, Math.ceil(remMs / 1000)));
    }
  } catch {}
  return true;
}

function isTokenRevokedOrStaleSync(parsed) {
  if (!parsed) return true;
  if (parsed.jti && revokedTokenStore.get(parsed.jti)) return true;
  const uid = parsed.userId !== undefined && parsed.userId !== null ? String(parsed.userId) : '';
  const currentVer = uid ? getUserWidgetVersionSync(uid) : 0;
  if (currentVer > 0 && (Number(parsed.ver) || 0) < currentVer) return true;
  return false;
}

async function isTokenRevokedOrStaleAsync(parsed) {
  if (isTokenRevokedOrStaleSync(parsed)) return true;
  try {
    const redis = require('./redisService');
    if (!redis || redis.isDummy || typeof redis.get !== 'function') return false;
    if (parsed.jti) {
      const revoked = await redis.get(`widget:revoked:${parsed.jti}`);
      if (revoked) {
        revokedTokenStore.set(parsed.jti, true, Math.max(1000, (parsed.exp || Date.now() + DEFAULT_TTL_MS) - Date.now()));
        return true;
      }
    }
    const uid = parsed.userId !== undefined && parsed.userId !== null ? String(parsed.userId) : '';
    if (uid) {
      const rawVer = await redis.get(`widget:user_ver:${uid}`);
      const redisVer = rawVer ? Number(rawVer) : 0;
      if (redisVer > 0) {
        userVersionStore.set(uid, redisVer);
        if ((Number(parsed.ver) || 0) < redisVer) return true;
      }
    }
  } catch {}
  return false;
}

/**
 * Escapes HTML characters including single quotes for safe embedding in WebApp HTML and attributes.
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
  if (!str) return '';
  return coreEscapeHtml(str).replace(/'/g, '&#39;');
}

/**
 * Creates a signed, tamper-proof widget token using HMAC-SHA256.
 *
 * @param {string|number} userId - Telegram User ID
 * @param {string} type - Widget type (e.g. 'podium', 'flashcard', 'docxHealer')
 * @param {object} payload - Arbitrary state payload
 * @param {number} [ttlMs=3600000] - Time to live in milliseconds
 * @returns {string} Signed token: `<base64urlData>.<hmacSignature>`
 */
function createWidgetToken(userId, type, payload = {}, ttlMs = DEFAULT_TTL_MS) {
  if (!type || typeof type !== 'string') {
    throw new Error('type is required and must be a string');
  }

  const now = Date.now();
  const effectiveTtlMs = (typeof ttlMs === 'number' && Number.isFinite(ttlMs))
    ? ttlMs
    : DEFAULT_TTL_MS;

  let effectivePayload = payload && typeof payload === 'object' ? payload : {};
  const rawPayloadJson = JSON.stringify(effectivePayload);
  if (Buffer.byteLength(rawPayloadJson, 'utf8') > 400 && effectiveTtlMs > 0) {
    const sid = crypto.randomBytes(12).toString('hex');
    widgetPayloadStore.set(sid, effectivePayload, effectiveTtlMs);
    try {
      const redis = require('./redisService');
      if (redis && typeof redis.set === 'function') {
        const ttlSec = Math.max(1, Math.ceil(effectiveTtlMs / 1000));
        Promise.resolve(redis.set(`widget_payload:${sid}`, rawPayloadJson, 'EX', ttlSec)).catch((err) => {
          logger.debug(`[widgetService] Async Redis widget_payload store error: ${err?.message || err}`);
        });
      }
    } catch (err) {
      logger.debug(`[widgetService] Sync Redis widget_payload store skipped: ${err?.message || err}`);
    }
    effectivePayload = { sid };
  }

  const uidNum = userId !== undefined && userId !== null ? Number(userId) : 0;
  const tokenPayload = {
    userId: uidNum,
    type: String(type).trim(),
    jti: crypto.randomBytes(8).toString('hex'),
    ver: getUserWidgetVersionSync(uidNum),
    payload: effectivePayload,
    iat: now,
    exp: now + effectiveTtlMs,
  };

  const dataPart = Buffer.from(JSON.stringify(tokenPayload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', SECRET_KEY)
    .update(dataPart)
    .digest('base64url');

  return `${dataPart}.${signature}`;
}

/**
 * Verifies HMAC-SHA256 signature and expiration, returning raw parsed token payload.
 * @param {string} token
 * @returns {{ userId: number, type: string, payload: object, iat: number, exp: number } | null}
 */
function _verifyRawTokenPayload(token) {
  if (!token || typeof token !== 'string') return null;

  const dotIdx = token.indexOf('.');
  if (dotIdx === -1 || token.lastIndexOf('.') !== dotIdx) return null;

  const dataPart = token.slice(0, dotIdx);
  const sigPart = token.slice(dotIdx + 1);

  if (!dataPart || !sigPart) return null;

  try {
    const expectedSig = crypto
      .createHmac('sha256', SECRET_KEY)
      .update(dataPart)
      .digest('base64url');

    const sigBuf = Buffer.from(sigPart, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');

    if (sigBuf.length !== expectedBuf.length) return null;
    if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;

    const jsonStr = Buffer.from(dataPart, 'base64url').toString('utf8');
    const parsed = JSON.parse(jsonStr);

    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.exp !== 'number' || Date.now() > parsed.exp) return null;

    return parsed;
  } catch {
    return null;
  }
}

/**
 * Verifies a widget token's HMAC-SHA256 signature and expiration.
 *
 * @param {string} token - The signed token string
 * @returns {{ userId: number, type: string, payload: object, iat: number, exp: number } | null}
 */
function verifyWidgetToken(token) {
  const parsed = _verifyRawTokenPayload(token);
  if (!parsed || isTokenRevokedOrStaleSync(parsed)) return null;

  let payload = parsed.payload || {};
  if (payload.sid && typeof payload.sid === 'string') {
    const stored = widgetPayloadStore.get(payload.sid);
    if (!stored) {
      logger.warn(`[widgetService] verifyWidgetToken: SID "${payload.sid}" expired or missing from in-memory store for user ${parsed.userId}`);
      return null;
    }
    payload = stored;
  }

  return {
    userId: parsed.userId,
    type: parsed.type,
    payload,
    iat: parsed.iat,
    exp: parsed.exp,
  };
}

/**
 * Asynchronously verifies a widget token, recovering SID from Redis if evicted from memory.
 *
 * @param {string} token - The signed token string
 * @returns {Promise<{ userId: number, type: string, payload: object, iat: number, exp: number } | null>}
 */
async function verifyWidgetTokenAsync(token) {
  const parsed = _verifyRawTokenPayload(token);
  if (!parsed || await isTokenRevokedOrStaleAsync(parsed)) return null;

  let payload = parsed.payload || {};
  if (payload.sid && typeof payload.sid === 'string') {
    let stored = widgetPayloadStore.get(payload.sid);
    if (!stored) {
      try {
        const redis = require('./redisService');
        if (redis && typeof redis.get === 'function') {
          const rawStored = await redis.get(`widget_payload:${payload.sid}`);
          if (rawStored) {
            stored = JSON.parse(rawStored);
            const remainingMs = Math.max(1000, parsed.exp - Date.now());
            widgetPayloadStore.set(payload.sid, stored, remainingMs);
          }
        }
      } catch (err) {
        logger.debug(`[widgetService] verifyWidgetTokenAsync Redis read error: ${err?.message || err}`);
      }
    }
    if (!stored) {
      logger.warn(`[widgetService] verifyWidgetTokenAsync: SID "${payload.sid}" not found in Redis or memory`);
      return null;
    }
    payload = stored;
  }

  return {
    userId: parsed.userId,
    type: parsed.type,
    payload,
    iat: parsed.iat,
    exp: parsed.exp,
  };
}

// Map canonical types to template filenames
const TEMPLATE_MAP = {
  podium: 'podiumWidget.html',
  flashcard: 'flashcardWidget.html',
  docxhealer: 'docxHealerWidget.html',
  docx_healer: 'docxHealerWidget.html',
  docxHealer: 'docxHealerWidget.html',
  weather: 'weatherWidget.html',
};

const TEMPLATE_DIR = path.join(__dirname, '../widgets/views');

// L1 In-Memory Cache for templates
const templateMemoryCache = new Map();

function getTemplateContent(templateFileName) {
  if (templateMemoryCache.has(templateFileName)) {
    return templateMemoryCache.get(templateFileName);
  }
  const templatePath = path.join(TEMPLATE_DIR, templateFileName);
  if (!fs.existsSync(templatePath)) {
    throw new Error(`Widget template not found: "${templatePath}"`);
  }
  const content = fs.readFileSync(templatePath, 'utf8');
  templateMemoryCache.set(templateFileName, content);
  return content;
}

/**
 * Securely renders HTML template for a given widget type.
 *
 * @param {string} type - Widget type ('podium', 'flashcard', 'docxHealer')
 * @param {object} data - Data to inject into the template
 * @returns {string} Rendered HTML string
 */
function renderWidgetHtml(type, data = {}) {
  const normType = String(type || '').trim();
  const templateFileName = TEMPLATE_MAP[normType] || TEMPLATE_MAP[normType.toLowerCase()];

  if (!templateFileName) {
    throw new Error(`Unknown widget type: "${type}"`);
  }

  let html = getTemplateContent(templateFileName);

  const safeDataJson = JSON.stringify(data || {})
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\//g, '\\/');

  const title = escapeHtml(data.title || `${normType.charAt(0).toUpperCase() + normType.slice(1)} Widget`);

  html = html
    .replace(/{{DATA_JSON}}/g, () => safeDataJson)
    .replace(/__DATA_PLACEHOLDER__/g, () => safeDataJson)
    .replace(/{{TITLE}}/g, () => title)
    .replace(/{{TYPE}}/g, () => escapeHtml(normType))
    .replace(/{{TOKEN}}/g, () => escapeHtml(data.token || ''));

  return html;
}

/**
 * Prepares payload for Telegram Bot API 10.4 `sendWidget` with URL `/widget/:token`,
 * plus clean fallback text and inline keyboard for classic Telegram clients.
 */
function buildWidgetMessage(type, payload = {}, fallbackText = '', fallbackKeyboard = null, options = {}) {
  const userId = options.userId !== undefined ? options.userId : (payload?.userId || 0);
  const isEnabled = isWidgetEngineEnabled(userId, options);

  if (!isEnabled) {
    logger.warn(`[widgetService] Widget engine is disabled for user ${userId}`);
    const defaultKeyboard = fallbackKeyboard || { inline_keyboard: [] };
    return {
      type,
      token: null,
      url: null,
      widgetUrl: null,
      text: fallbackText || '',
      fallbackText: fallbackText || '',
      reply_markup: defaultKeyboard,
      fallbackKeyboard: defaultKeyboard,
      widget: null,
      enabled: false,
    };
  }

  const ttlMs = options.ttlMs || DEFAULT_TTL_MS;
  const token = createWidgetToken(userId, type, payload, ttlMs);

  const rawBaseUrl = options.baseUrl ||
    process.env.WEBAPP_URL ||
    process.env.APP_URL ||
    APP_URL;
  const baseUrl = normalizePublicUrl(rawBaseUrl);
  const widgetUrl = `${baseUrl}/widget/${token}`;
  const isUrlValid = isValidWebAppUrl(widgetUrl);

  if (!isUrlValid) {
    logger.warn(`[widgetService] Generated widget URL "${widgetUrl}" is not a valid HTTPS WebApp URL. WebApp button stripped.`);
  }

  let defaultKeyboard = fallbackKeyboard;
  if (isUrlValid) {
    if (!defaultKeyboard || !defaultKeyboard.inline_keyboard) {
      defaultKeyboard = {
        inline_keyboard: [
          [{ text: '🚀 Widgetni ochish', web_app: { url: widgetUrl } }],
        ],
      };
    } else {
      const hasWebApp = defaultKeyboard.inline_keyboard.some(row =>
        Array.isArray(row) && row.some(btn => btn && btn.web_app)
      );
      if (!hasWebApp) {
        const buttonLabel = type === 'flashcard'
          ? '🎴 3D Kartochka (Web App)'
          : (type === 'podium'
            ? '🏛 3D Shohsupa & Radar'
            : (type === 'weather' ? '🌦 Interaktiv Ob-havo Widget' : '🚀 Visual Inspektorni Ochish'));
        defaultKeyboard = {
          inline_keyboard: [
            [{ text: buttonLabel, web_app: { url: widgetUrl } }],
            ...defaultKeyboard.inline_keyboard,
          ],
        };
      }
    }
  } else {
    if (!defaultKeyboard || !defaultKeyboard.inline_keyboard) {
      defaultKeyboard = { inline_keyboard: [] };
    } else {
      defaultKeyboard = {
        inline_keyboard: defaultKeyboard.inline_keyboard.map(row =>
          Array.isArray(row)
            ? row.filter(btn => !btn || !btn.web_app || isValidWebAppUrl(btn.web_app.url))
            : row
        ).filter(row => row.length > 0),
      };
    }
  }

  return {
    type,
    token,
    url: widgetUrl,
    widgetUrl,
    text: fallbackText || '',
    fallbackText: fallbackText || '',
    reply_markup: defaultKeyboard,
    fallbackKeyboard: defaultKeyboard,
    widget: {
      type,
      url: widgetUrl,
      title: payload?.title || (type.charAt(0).toUpperCase() + type.slice(1)),
    },
  };
}

/**
 * Compresses HTML with zlib level 9 and checks Bot API limits (32KB raw, 4KB compressed).
 */
function compressWidgetHtml(html) {
  const buf = Buffer.from(html, 'utf8');
  const compressed = zlib.deflateSync(buf, { level: 9 });

  if (compressed.length > 4096) {
    logger.warn(`[widgetService] HTML widget size (${compressed.length} bytes compressed) exceeds Telegram 4096-byte limit! Fallback to WebApp URL required.`);
  }

  return {
    rawBytes: buf.length,
    compressedBytes: compressed.length,
    valid: buf.length <= 32768 && compressed.length <= 4096,
  };
}

/**
 * Compresses HTML asynchronously with zlib (PERF-008) without blocking event loop.
 */
async function compressWidgetHtmlAsync(html) {
  const buf = Buffer.from(html, 'utf8');
  const compressed = await deflateAsync(buf, { level: 6 });

  if (compressed.length > 4096) {
    logger.warn(`[widgetService] HTML widget size (${compressed.length} bytes compressed) exceeds Telegram 4096-byte limit! Fallback to WebApp URL required.`);
  }

  return {
    rawBytes: buf.length,
    compressedBytes: compressed.length,
    valid: buf.length <= 32768 && compressed.length <= 4096,
  };
}

function getCompressedByteSize(html) {
  return zlib.deflateSync(Buffer.from(html, 'utf8'), { level: 9 }).length;
}

function injectInlineData(tpl, jsonStr) {
  const safe = String(jsonStr)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\//g, '\\/');
  if (tpl.includes('/*INITIAL_DATA_PLACEHOLDER*/')) {
    return tpl.replace(/\/\*INITIAL_DATA_PLACEHOLDER\*\//g, () => safe);
  }
  if (tpl.includes('{{DATA_JSON}}')) {
    return tpl.replace(/\{\{DATA_JSON\}\}/g, () => safe);
  }
  return tpl.replace('window.__WIDGET_DATA__ = {{DATA_JSON}};', () => `window.__WIDGET_DATA__ = ${safe};`);
}

function getWidgetDiagnostics() {
  return {
    appUrl: APP_URL,
    appUrlValid: isValidWebAppUrl(APP_URL),
    nativeSendWidgetAllowed: isNativeSendWidgetAllowed(),
    nativeBlockedUntil: sendWidgetNotAllowedUntil || null,
  };
}

/**
 * Builds self-contained, inline HTML for Telegram Bot API 10.4 `sendWidget` (Flashcard).
 * Crafted in Linear/Obsidian Pro style with SVG vector icons, tabular numerals,
 * and strict 2-layer DOM+CSS answer hiding. Enforces <= 4096B zlib limit.
 *
 * @param {object} viewData
 * @returns {string} Fully standalone inline HTML
 */
function buildInlineFlashcardWidgetHtml(viewData = {}) {
  const qClean = decodeHtmlEntities(viewData.question || 'Savol...');
  const aClean = decodeHtmlEntities(viewData.answer || 'Javob...');
  const titleClean = decodeHtmlEntities(viewData.subjectName ? `${viewData.subjectName} • ${viewData.blockName || ''}` : 'Flashcard Studio');

  let tpl;
  try {
    tpl = getTemplateContent('inlineFlashcard.html');
  } catch {
    tpl = getTemplateContent('flashcardWidget.html');
  }

  const budgets = [
    { q: 400, a: 300, t: 80 },
    { q: 220, a: 160, t: 50 },
    { q: 140, a: 100, t: 32 },
    { q: 80, a: 60, t: 24 },
  ];

  let out = '';
  for (const b of budgets) {
    const initialData = JSON.stringify({
      title: titleClean.slice(0, b.t),
      q: qClean.slice(0, b.q),
      a: aClean.slice(0, b.a),
      total: viewData.total || 0,
      learned: viewData.learnedCount || 0,
      cardIdx: viewData.cardIdx || 0,
    });
    out = injectInlineData(tpl, initialData);
    if (getCompressedByteSize(out) <= 3980) return out;
  }
  return out;
}

/**
 * Builds self-contained, inline HTML for Telegram Bot API 10.4 `sendWidget` (Docx Healer).
 * Crafted in Linear/Obsidian Pro style with SVG vector icons and <= 4096 bytes zlib compressed.
 *
 * @param {object} viewData
 * @returns {string} Fully standalone inline HTML
 */
function buildInlineDocxHealerWidgetHtml(viewData = {}) {
  const rawQuestions = Array.isArray(viewData.questions) && viewData.questions.length > 0
    ? viewData.questions
    : [
        {
          id: 1,
          questionText: 'Savol matni?',
          raw: 'Savol matni?',
          options: [
            { text: 'Variant A', cleanText: 'Variant A', isCorrect: false },
            { text: 'Variant B', cleanText: 'Variant B', isCorrect: false },
          ],
          error: "To'g'ri javob kaliti belgilanmagan",
        },
      ];

  let tpl;
  try {
    tpl = getTemplateContent('inlineDocxHealer.html');
  } catch {
    tpl = getTemplateContent('docxHealerWidget.html');
  }

  const budgets = [
    { count: 5, q: 180, o: 65, err: 50 },
    { count: 3, q: 140, o: 55, err: 40 },
    { count: 2, q: 120, o: 45, err: 32 },
    { count: 1, q: 100, o: 40, err: 28 },
  ];

  let out = '';
  for (const b of budgets) {
    const boundedQuestions = rawQuestions.slice(0, b.count);
    const initialData = JSON.stringify({
      title: decodeHtmlEntities(viewData.fileName || viewData.title || 'Docx Healer').slice(0, 40),
      total: rawQuestions.length,
      curIdx: typeof viewData.currentIndex === 'number' ? viewData.currentIndex : 0,
      questions: boundedQuestions.map((q, i) => {
        const qText = q.questionText || q.question || q.raw || 'Savol';
        return {
          id: q.id || (i + 1),
          q: decodeHtmlEntities(typeof qText === 'string' ? qText : 'Savol').slice(0, b.q),
          err: decodeHtmlEntities(q.error || 'Kalit talab etiladi').slice(0, b.err),
          opts: (q.options || []).slice(0, 5).map((o) => {
            const t = typeof o === 'string' ? o : (o.cleanText || o.text || '');
            const isOk = typeof o === 'object' ? Boolean(o.isCorrect) : false;
            return {
              t: decodeHtmlEntities(t).slice(0, b.o),
              ok: isOk,
            };
          }),
        };
      }),
    });
    out = injectInlineData(tpl, initialData);
    if (getCompressedByteSize(out) <= 3950) return out;
  }
  return out;
}

/**
 * Builds self-contained, inline HTML for Telegram Bot API 10.4 `sendWidget` (Weather).
 * Strictly bounded <= 4096 bytes zlib compressed.
 *
 * @param {object} widgetPayload
 * @returns {string} Fully standalone inline HTML
 */
function buildInlineWeatherWidgetHtml(widgetPayload = {}) {
  let compactObj;
  if (widgetPayload && widgetPayload.t === 'w' && widgetPayload.tmp !== undefined) {
    compactObj = { ...widgetPayload };
  } else {
    const weatherService = require('./weatherService');
    compactObj = JSON.parse(weatherService.makeSafeWeatherWidgetPublicData(widgetPayload));
  }

  let tpl;
  try {
    tpl = getTemplateContent('inlineWeather.html');
  } catch {
    tpl = getTemplateContent('weatherWidget.html');
  }

  let out = injectInlineData(tpl, JSON.stringify(compactObj));
  if (getCompressedByteSize(out) <= 3950) return out;

  compactObj.hrs = Array.isArray(compactObj.hrs) ? compactObj.hrs.slice(0, 4) : [];
  out = injectInlineData(tpl, JSON.stringify(compactObj));
  if (getCompressedByteSize(out) <= 3950) return out;

  compactObj.tip = compactObj.tip ? String(compactObj.tip).slice(0, 45) : '';
  compactObj.hz = Array.isArray(compactObj.hz) ? compactObj.hz.slice(0, 1) : [];
  out = injectInlineData(tpl, JSON.stringify(compactObj));
  if (getCompressedByteSize(out) <= 3950) return out;

  compactObj.hrs = [];
  compactObj.tip = '';
  out = injectInlineData(tpl, JSON.stringify(compactObj));
  return out;
}

module.exports = {
  isValidWebAppUrl,
  createWidgetToken,
  verifyWidgetToken,
  verifyWidgetTokenAsync,
  revokeWidgetToken,
  bumpUserWidgetVersion,
  widgetPayloadStore,
  decodeHtmlEntities,
  escapeHtml,
  renderWidgetHtml,
  buildWidgetMessage,
  isWidgetEngineEnabled,
  compressWidgetHtml,
  compressWidgetHtmlAsync,
  buildInlineFlashcardWidgetHtml,
  buildInlineDocxHealerWidgetHtml,
  buildInlineWeatherWidgetHtml,
  isNativeSendWidgetAllowed,
  markSendWidgetNotAllowed,
  getWidgetDiagnostics,
};