'use strict';
const { Markup } = require('telegraf');
const fs = require('fs');
const https = require('https');
const http = require('http');
const { ADMIN_ID, ADMIN_IDS, SUBJECTS } = require('../config/config');
const logger = require('./logger');

// ─── TTLMap (Zero-Timer Overhead, Bounded LRU-like Map with Periodic Sweep) ───
class TTLMap {
  constructor(ttlMs = 3600000, maxSize = 2000) {
    this._map = new Map();
    this._ttl = ttlMs;
    this._maxSize = maxSize;
    this._lastSweepAt = Date.now();
    this._sweepInterval = setInterval(() => this.sweep(), Math.min(ttlMs, 5 * 60 * 1000));
    if (this._sweepInterval.unref) this._sweepInterval.unref();
  }
  set(key, value, ttlMs = this._ttl) {
    const now = Date.now();
    const effectiveTtl = (typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0) ? ttlMs : this._ttl;
    if (this._map.has(key)) {
      this._map.delete(key);
    } else if (this._map.size >= this._maxSize) {
      if (now - this._lastSweepAt > 60000) {
        this.sweep(now);
      }
      if (this._map.size >= this._maxSize) {
        const oldestKey = this._map.keys().next().value;
        if (oldestKey !== undefined) this._map.delete(oldestKey);
      }
    }
    this._map.set(key, { value, expiresAt: now + effectiveTtl });
  }
  get(key) {
    const entry = this._map.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this._map.delete(key);
      return undefined;
    }
    // Refresh LRU order in O(1)
    this._map.delete(key);
    this._map.set(key, entry);
    return entry.value;
  }
  has(key) {
    const entry = this._map.get(key);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
      this._map.delete(key);
      return false;
    }
    return true;
  }
  delete(key) {
    return this._map.delete(key);
  }
  clear() {
    this._map.clear();
  }
  sweep(now = Date.now()) {
    this._lastSweepAt = now;
    for (const [k, entry] of this._map.entries()) {
      if (now > entry.expiresAt) this._map.delete(k);
    }
  }
  cleanup(now = Date.now()) {
    this.sweep(now);
  }
  keys() {
    this.sweep();
    return this._map.keys();
  }
  *values() {
    const now = Date.now();
    for (const [k, entry] of this._map.entries()) {
      if (now > entry.expiresAt) {
        this._map.delete(k);
      } else {
        yield entry.value;
      }
    }
  }
  *entries() {
    const now = Date.now();
    for (const [k, entry] of this._map.entries()) {
      if (now > entry.expiresAt) {
        this._map.delete(k);
      } else {
        yield [k, entry.value];
      }
    }
  }
  destroy() {
    if (this._sweepInterval) {
      clearInterval(this._sweepInterval);
      this._sweepInterval = null;
    }
    this._map.clear();
  }
  get size() {
    return this._map.size;
  }
}

// ─── Shared In-Memory Stores ─────────────────────────────────
const userNameCache = new TTLMap(86400000); // 24 hours TTL
const leaderboardCache = { text: null, ts: 0 };
const LEADERBOARD_TTL  = 120_000;

// ─── Session State Helpers ───────────────────────────────────
const setState = (ctx, stateName) => {
  if (!ctx.session) ctx.session = {};
  ctx.session.state = stateName;
  ctx._sessionDirty = true;
};
const clearState = (ctx) => {
  if (!ctx.session) ctx.session = {};
  ctx.session.state = null;
  ctx.session.data = {};
  ctx._sessionDirty = true;
  const userId = ctx.from?.id;
  if (userId) {
    try {
      const { clearPendingUser } = require('./pendingStore');
      clearPendingUser(userId);
    } catch {}
  }
};
const resetUserFlows = async (userId, ctx) => {
  if (ctx) clearState(ctx);
  const uid = userId || ctx?.from?.id;
  if (uid) {
    try {
      const { clearPendingUser } = require('./pendingStore');
      clearPendingUser(uid);
    } catch {}
    try {
      const pendingStore = require('./pendingStore');
      await pendingStore.del(`note_wiz:${uid}`);
    } catch {}
    try {
      const SessionRepository = require('../infrastructure/redis/SessionRepository');
      await SessionRepository.clear(uid);
      const redisConnection = require('../services/redisService');
      await redisConnection.del(`wm_state:${uid}`);
    } catch {}
    try {
      const { clearWmTimer } = require('../handlers/quizGame');
      clearWmTimer(uid);
    } catch {}
    try {
      const { clearUserTextChunks } = require('../handlers/testCreation/questionEditor');
      clearUserTextChunks(uid);
    } catch {}
    try {
      const { quizOpTracker } = require('../domain/quiz/QuizStateMachine');
      quizOpTracker.cancelOperations(uid);
      if (ctx?.chat?.id && String(ctx.chat.id) !== String(uid)) {
        quizOpTracker.cancelOperations(ctx.chat.id);
      }
    } catch {}
  }
};
const updateData = async (ctx, patch) => {
  if (!ctx.session) ctx.session = { state: null, data: {} };
  const localState = ctx.session.state;
  ctx.session.data = { ...(ctx.session.data || {}), ...patch };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined) delete ctx.session.data[k];
  }
  const uid = ctx.from?.id || ctx.chat?.id;
  if (uid) {
    try {
      const SessionRepository = require('../infrastructure/redis/SessionRepository');
      const { session } = await SessionRepository.patchData(uid, patch);
      if (session) {
        const mergedData = { ...(session.data || {}), ...ctx.session.data };
        for (const [k, v] of Object.entries(patch || {})) {
          if (v === undefined) delete mergedData[k];
        }
        ctx.session = {
          ...ctx.session,
          ...session,
          state: localState !== undefined ? localState : (session.state ?? null),
          data: mergedData,
        };
        ctx._lastSyncedSessionStr = JSON.stringify(session);
      }
    } catch {}
  }
};
const getData = async (ctx) => (ctx.session?.data || {});
const getState = (ctx) => (ctx.session?.state || null);

// ─── State Constants ─────────────────────────────────────────
const States = {
  ADMIN_BROADCAST:         'admin:broadcast',
  ADMIN_BROADCAST_GROUP:   'admin:broadcast_group',
  ADMIN_BROADCAST_CONFIRM: 'admin:broadcast_confirm',
  ADMIN_REPLY:             'admin:reply',
  ADMIN_SEARCH_USER:       'admin:search_user',
  USER_CONTACT:            'user:contact',
  DONATE_SCREENSHOT:       'donate:screenshot',
  CREATE_SUBJECT:          'create:subject',
  CREATE_NAME:             'create:name',
  CREATE_FORMAT:           'create:format',
  CREATE_QUESTIONS:        'create:questions',
  ADM_CREATE_SUBJECT:      'adm_create:subject',
  ADM_CREATE_TEST_ID:      'adm_create:test_id',
  ADM_CREATE_FORMAT:       'adm_create:format',
  ADM_CREATE_CONTENT:      'adm_create:content',
  ADM_WAITING_TIMETABLE_UPLOAD: 'adm:waiting_timetable_upload',
  CREATE_AI_TEXT:          'create:ai_text',
  CREATE_AI_QUESTIONS:     'create:ai_questions',
  AI_ESSAY_ANALYSIS:       'ai:essay_analysis',
  CREATE_AI_IMAGE:         'create:ai_image',
  CREATE_SHELF_FOLDER:     'create:shelf_folder',
  ADMIN_AI_TESTS_SUBJECT:   'admin:ai_tests_subject',
  ADMIN_AI_TESTS_TYPE:      'admin:ai_tests_type',
  ADMIN_AI_TESTS_TEXT:      'admin:ai_tests_text',
  ADMIN_AI_TESTS_IMAGE:     'admin:ai_tests_image',
  ADMIN_AI_TESTS_IMAGE_WAIT: 'admin:ai_tests_image_wait',
  ADMIN_AI_TESTS_ADAPTIVE_USER: 'admin:ai_tests_adaptive_user',
  ADMIN_AI_TESTS_ADAPTIVE_COUNT: 'admin:ai_tests_adaptive_count',
  ADMIN_AI_TESTS_GENERATE:  'admin:ai_tests_generate',
  ADMIN_WARNING:            'admin:warning',
  ADMIN_HOLIDAY_ADD:        'admin:holiday_add',
  ADMIN_HOLIDAY_GREETING:   'admin:holiday_greeting',
  ADMIN_BETA_ADD:           'admin:beta_add',
  WEATHER_CUSTOM_MORNING:   'weather:custom_morning',
  WEATHER_CUSTOM_AFTERNOON: 'weather:custom_afternoon',
  SET_CLASS:                'user:set_class',
};

const STATE_LABELS = {
  [States.CREATE_SUBJECT]:     'Test yaratish (Fan tanlash)',
  [States.CREATE_NAME]:        'Test yaratish (Blok nomi)',
  [States.CREATE_QUESTIONS]:   'Test yaratish (Savollar kiritish)',
  [States.CREATE_AI_TEXT]:     'AI: Matndan test',
  [States.CREATE_AI_IMAGE]:    'AI: Rasmdan test',
  [States.CREATE_AI_QUESTIONS]:'AI: Savollardan test',
  [States.AI_ESSAY_ANALYSIS]:  'AI: Insho tahlili',
  [States.CREATE_SHELF_FOLDER]:'Javon: Papka yaratish',
  [States.USER_CONTACT]:       'Adminga murojaat',
  [States.DONATE_SCREENSHOT]:  'Donat: Chek yuborish',
  [States.ADMIN_BROADCAST]:       'Admin: Broadcast',
  [States.ADMIN_BROADCAST_GROUP]: 'Admin: Broadcast guruh tanlash',
  [States.ADMIN_REPLY]:           'Admin: Javob yozish',
  [States.ADMIN_HOLIDAY_ADD]:     "Admin: Bayram/Ta'til qo'shish",
  [States.ADMIN_HOLIDAY_GREETING]:'Admin: Bayram tabrigi matni',
  [States.ADMIN_BETA_ADD]:        'Admin: Beta tester qo\'shish',
  [States.WEATHER_CUSTOM_MORNING]:  'Ob-havo: 1-smena maxsus vaqt',
  [States.WEATHER_CUSTOM_AFTERNOON]:'Ob-havo: 2-smena maxsus vaqt',
  [States.SET_CLASS]:             'Guruhni sozlash',
};

// ─── Helpers ─────────────────────────────────────────────────
const decodeHtmlEntities = (str) => {
  if (str === undefined || str === null) return '';
  return String(str)
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
};

const escapeTelegramHtml = (str) => {
  if (str === undefined || str === null) return '';
  const decoded = decodeHtmlEntities(str);
  return decoded
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
};

const escapeHtml = (str) => {
  if (str === undefined || str === null) return '';
  const decoded = decodeHtmlEntities(str);
  return decoded
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
};

const sanitizeForTelegram = (str) => str ? String(str).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFD]/g, '') : '';

/**
 * Calculates Levenshtein distance between two strings with O(min(N, M)) memory footprint.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function getLevenshteinDistance(a, b) {
  if (a === b) return 0;
  if (!a) return b ? b.length : 0;
  if (!b) return a ? a.length : 0;

  if (a.length < b.length) {
    const tmp = a;
    a = b;
    b = tmp;
  }

  const bLen = b.length;
  let prevRow = new Int32Array(bLen + 1);
  let currRow = new Int32Array(bLen + 1);

  for (let j = 0; j <= bLen; j++) {
    prevRow[j] = j;
  }

  for (let i = 1; i <= a.length; i++) {
    currRow[0] = i;
    const charA = a.charCodeAt(i - 1);
    for (let j = 1; j <= bLen; j++) {
      const cost = charA === b.charCodeAt(j - 1) ? 0 : 1;
      currRow[j] = Math.min(
        prevRow[j] + 1,
        currRow[j - 1] + 1,
        prevRow[j - 1] + cost
      );
    }
    const temp = prevRow;
    prevRow = currRow;
    currRow = temp;
  }

  return prevRow[bLen];
}

const navKb = (backAction, extraButtons = []) => {
  const rows = [...extraButtons];
  const navRow = [];
  if (backAction) navRow.push(Markup.button.callback('🔙 Ortga', backAction));
  navRow.push(Markup.button.callback('🏠 Asosiy Menyu', 'back_to_main'));
  rows.push(navRow);
  return Markup.inlineKeyboard(rows);
};

const backToMainKb = (extraButtons = []) => Markup.inlineKeyboard([...extraButtons, [Markup.button.callback('🏠 Asosiy Menyu', 'back_to_main')]]);

const safeAnswerCb = async (ctx, text, opts) => {
  if (!ctx?.callbackQuery) return;
  try { return await ctx.answerCbQuery(text, opts); } catch {}
};

const sanitizeUtf8 = (text) => {
  if (!text || typeof text !== 'string') return text || '';
  if (typeof text.toWellFormed === 'function') {
    return text.toWellFormed();
  }
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xDC00 && next <= 0xDFFF) {
        out += text[i] + text[i + 1];
        i++;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      out += '\uFFFD';
    } else {
      out += text[i];
    }
  }
  return out;
};

const truncateText = (text, max = 4000) => {
  if (!text || typeof text !== 'string') return text || '';
  const cleanText = sanitizeUtf8(text);
  if (cleanText.length <= max) return cleanText;

  let cutIdx = Math.max(0, max - 45);
  // Never slice in the middle of a UTF-16 surrogate pair (e.g. emojis)
  if (cutIdx > 0) {
    const prevCode = cleanText.charCodeAt(cutIdx - 1);
    if (prevCode >= 0xD800 && prevCode <= 0xDBFF) {
      cutIdx--;
    }
  }

  let sliced = cleanText.slice(0, cutIdx);
  // Avoid truncating inside an HTML tag <...
  const lastOpenBracket = sliced.lastIndexOf('<');
  const lastCloseBracket = sliced.lastIndexOf('>');
  if (lastOpenBracket > lastCloseBracket) {
    sliced = sliced.slice(0, lastOpenBracket);
  }

  // Automatically close unclosed HTML tags in LIFO order to prevent Telegram 400 Bad Request
  const allowedTags = new Set([
    'b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del',
    'code', 'pre', 'a', 'blockquote', 'tg-spoiler', 'tg-emoji'
  ]);
  const tagRegex = /<\/?([a-zA-Z0-9_-]+)(?:\s+[^>]*)?>/g;
  const stack = [];
  let match;
  while ((match = tagRegex.exec(sliced)) !== null) {
    const fullTag = match[0];
    const tagName = match[1].toLowerCase();
    if (!allowedTags.has(tagName)) continue;

    if (fullTag.startsWith('</')) {
      // Closing tag: pop matching tag from stack
      const lastIdx = stack.lastIndexOf(tagName);
      if (lastIdx !== -1) {
        stack.splice(lastIdx);
      }
    } else if (!fullTag.endsWith('/>')) {
      // Opening tag
      stack.push(tagName);
    }
  }

  // Close unclosed tags in LIFO order
  while (stack.length > 0) {
    const tag = stack.pop();
    sliced += `</${tag}>`;
  }

  return sanitizeUtf8(sliced) + '\n\n<i>...(matn qisqartirildi)</i>';
};

function splitMessage(text, maxLength = 4000) {
  if (!text || typeof text !== 'string') return [text || ''];
  const cleanText = sanitizeUtf8(text);
  if (cleanText.length <= maxLength) return [cleanText];

  const chunks = [];
  let current = '';
  const lines = cleanText.split('\n');

  for (const line of lines) {
    if ((current ? current + '\n' + line : line).length > maxLength) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      if (line.length > maxLength) {
        for (let i = 0; i < line.length;) {
          let end = Math.min(i + maxLength, line.length);
          if (end < line.length && end - 1 > i) {
            const code = line.charCodeAt(end - 1);
            if (code >= 0xD800 && code <= 0xDBFF) {
              end--;
            }
          }
          chunks.push(line.slice(i, end));
          i = end;
        }
      } else {
        current = line;
      }
    } else {
      current = current ? current + '\n' + line : line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function stripWebAppButtons(extra) {
  if (!extra || typeof extra !== 'object') return extra;
  const clone = { ...extra };
  if (clone.reply_markup && Array.isArray(clone.reply_markup.inline_keyboard)) {
    clone.reply_markup = {
      ...clone.reply_markup,
      inline_keyboard: clone.reply_markup.inline_keyboard
        .map(row => Array.isArray(row) ? row.filter(btn => !btn || !btn.web_app) : row)
        .filter(row => Array.isArray(row) && row.length > 0),
    };
  }
  return clone;
}

const safeEdit = async (ctx, text, extra = {}) => {
  const safeText = truncateText(text, 4000);
  try {
    await ctx.editMessageText(safeText, { parse_mode: 'HTML', ...extra });
    return true;
  } catch (err) {
    if (err?.description?.includes('message is not modified')) {
      return true;
    }

    let cleanExtra = extra;
    const errStr = ((err?.message || '') + ' ' + (err?.description || '')).toUpperCase();
    if (
      errStr.includes('BUTTON_URL_INVALID') ||
      errStr.includes('REPLY_MARKUP_TOO_LONG') ||
      errStr.includes('REPLY MARKUP IS TOO LONG')
    ) {
      cleanExtra = stripWebAppButtons(extra);
      try {
        await ctx.editMessageText(safeText, { parse_mode: 'HTML', ...cleanExtra });
        return true;
      } catch {}
    }

    try {
      await ctx.reply(safeText, { parse_mode: 'HTML', ...cleanExtra });
      return true;
    } catch (e2) {
      const e2Str = ((e2?.message || '') + ' ' + (e2?.description || '')).toUpperCase();
      if (
        e2Str.includes('BUTTON_URL_INVALID') ||
        e2Str.includes('REPLY_MARKUP_TOO_LONG') ||
        e2Str.includes('REPLY MARKUP IS TOO LONG')
      ) {
        cleanExtra = stripWebAppButtons(cleanExtra);
      }
      try {
        const plainExtra = { ...cleanExtra };
        delete plainExtra.parse_mode;
        await ctx.reply(safeText, plainExtra);
        return true;
      } catch {
        try {
          await ctx.reply(safeText);
          return true;
        } catch {
          return false;
        }
      }
    }
  }
};

const safeDelete = async (ctx) => { try { await ctx.deleteMessage(); } catch {} };

const progressBar = (current, total, length = 15) => {
  if (total <= 0) return '░'.repeat(length);
  const filled = Math.floor(length * Math.min(current, total) / total);
  return '▓'.repeat(filled) + '░'.repeat(length - filled);
};

const safePercent = (correct, total) => total > 0 ? Math.round(correct / total * 1000) / 10 : 0;

const grade = (percent) => {
  if (percent >= 90) return "🏆 A'lo!";
  if (percent >= 75) return '👍 Yaxshi!';
  if (percent >= 60) return '📈 Qoniqarli';
  return "📚 Ko'proq mashq kerak";
};

const parseSuffix = (str, prefix) => str.slice(prefix.length);

async function getUserName(bot, userId) {
  const uid = String(userId);
  if (userNameCache.has(uid)) return userNameCache.get(uid);
  try {
    const chat = await bot.telegram.getChat(uid);
    const name = chat.first_name ? `${chat.first_name}${chat.last_name ? ' ' + chat.last_name : ''}` : 'Sirli Talaba';
    userNameCache.set(uid, name);
    return name;
  } catch { return 'Sirli Talaba'; }
}

const downloadFile = (url, destPath, timeoutMs = 30_000, maxBytes = 0) => new Promise((resolve, reject) => {
  const proto = url.startsWith('https') ? https : http;
  const file = fs.createWriteStream(destPath);
  let timer = null;
  let settled = false;
  let receivedBytes = 0;

  const fail = (err) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    file.destroy();
    fs.unlink(destPath, () => {});
    reject(err);
  };

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      fail(new Error('Download timeout'));
    }, timeoutMs);
    if (timer.unref) timer.unref();
  }

  const req = proto.get(url, (res) => {
    if (res.statusCode !== 200) {
      res.resume();
      fail(new Error(`Download failed with status ${res.statusCode}`));
      return;
    }

    const contentLength = parseInt(res.headers['content-length'] || '0', 10);
    if (maxBytes > 0 && contentLength > maxBytes) {
      req.destroy();
      fail(new Error(`File size exceeds maximum limit (${Math.round(maxBytes / (1024 * 1024))}MB)`));
      return;
    }

    if (maxBytes > 0) {
      res.on('data', (chunk) => {
        receivedBytes += chunk.length;
        if (receivedBytes > maxBytes) {
          req.destroy();
          fail(new Error(`Downloaded file exceeded maximum limit (${Math.round(maxBytes / (1024 * 1024))}MB)`));
        }
      });
    }

    res.pipe(file);
    file.on('finish', () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      file.close(resolve);
    });
    file.on('error', fail);
  });

  req.on('error', fail);
});

const MAX_DOCX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_DOCX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;
const MAX_DOCX_EXTRACTED_CHARS = 1_000_000;

/**
 * Inspects ZIP Central Directory entries in a .docx buffer to guard against ZIP-bombs
 * before mammoth decompresses XML streams into RAM.
 */
function inspectZipUncompressedBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return 0;
  // Find End of Central Directory record (PK\x05\x06) scanning backwards
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return 0;

  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  if (cdOffset >= buf.length) return 0;

  let totalUncompressed = 0;
  let offset = cdOffset;
  for (let idx = 0; idx < totalEntries && offset + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_DOCX_UNCOMPRESSED_BYTES) {
      return totalUncompressed;
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return totalUncompressed;
}

async function parseDocxQuestions(filePath, mode = 'hash', options = {}) {
  const ResourceController = require('../infrastructure/resource-budget/ResourceController');
  return ResourceController.runWithLimit('docx_parse', 1, async () => {
    const stat = await fs.promises.stat(filePath);
    if (stat.size > MAX_DOCX_FILE_BYTES) {
      throw new Error(`DOCX fayl hajmi juda katta (${(stat.size / (1024 * 1024)).toFixed(1)}MB, max 5MB).`);
    }

    const fileBuf = await fs.promises.readFile(filePath);
    const uncompressedTotal = inspectZipUncompressedBytes(fileBuf);
    if (uncompressedTotal > MAX_DOCX_UNCOMPRESSED_BYTES) {
      throw new Error('DOCX arxiv ichidagi ma\'lumot hajmi ruxsat etilgan chegaradan oshdi (ZIP-bomb himoyasi).');
    }

    const mammoth = require('mammoth');
    const result = await mammoth.extractRawText({ buffer: fileBuf });
    const text = result?.value || '';
    if (text.length > MAX_DOCX_EXTRACTED_CHARS) {
      throw new Error(`DOCX matn hajmi juda katta (${text.length} belgi, max ${MAX_DOCX_EXTRACTED_CHARS}).`);
    }
    const parsed = parseTextQuestions(text, mode, options);

    // DOC-10: Preserve bold/underline/highlight formatting metadata for invalid blocks in hash mode
    if (mode === 'hash' && Array.isArray(parsed.invalid) && parsed.invalid.length > 0 && typeof mammoth.convertToHtml === 'function') {
      try {
        const htmlRes = await mammoth.convertToHtml({ buffer: fileBuf });
        const html = htmlRes?.value || '';
        if (html && html.length <= MAX_DOCX_EXTRACTED_CHARS * 2 && /<(?:strong|b|u|mark)[\s>]/i.test(html)) {
          const aiDocxHealer = require('../services/aiDocxHealer');
          const { QUESTION_STATUS } = require('../validators/testValidators');
          const { normalizeQuestionText } = require('./smartQuestionParser');
          const htmlParas = html
            .split(/<\/p>/i)
            .map((p) => p.trim())
            .filter(Boolean);

          const stillInvalid = [];
          for (const badBlock of parsed.invalid) {
            const badLines = String(badBlock || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            if (badLines.length < 3) {
              stillInvalid.push(badBlock);
              continue;
            }
            const badStemNorm = normalizeQuestionText(badLines[0]);
            const startIdx = badStemNorm
              ? htmlParas.findIndex((p) => normalizeQuestionText(aiDocxHealer.stripHtmlTags(p)) === badStemNorm)
              : -1;
            if (startIdx === -1 || startIdx + badLines.length > htmlParas.length) {
              stillInvalid.push(badBlock);
              continue;
            }
            const sliceHtml = htmlParas.slice(startIdx, startIdx + badLines.length).map((p) => `${p}</p>`).join('\n');
            const detected = aiDocxHealer.detectFormattedKey(sliceHtml);
            if (!detected.ambiguous && detected.correctIndex >= 0 && detected.correctIndex < badLines.length - 1) {
              const opts = badLines.slice(1).map((optLine) =>
                optLine.replace(/^[#*+]?\s*(\[[xX ]\]\s*)?(?:[A-Za-z0-9][\)\.\-]|[•\-\*])\s*/, '').trim() || optLine
              );
              parsed.valid.push({
                question: badLines[0].replace(/^\s*(?:savol\s*\d+\s*(?:\.(?!\d)|[\:\)\-])\s*|\d+(?:\.(?!\d)|[\:\)\-])\s+)/i, '').trim() || badLines[0],
                options: opts,
                correct_index: detected.correctIndex,
                status: QUESTION_STATUS.HEURISTIC_RECOVERED,
              });
            } else {
              stillInvalid.push(badBlock);
            }
          }
          parsed.invalid = stillInvalid;
        }
      } catch {
        // Graceful fallback to raw text result
      }
    }

    return parsed;
  });
}

function parseLegacyTextQuestions(text, mode = 'hash') {
  const valid = [];
  const invalid = [];
  let rawBlocks = text.includes('+++++') ? text.split(/\+{5,}/) : text.split(/\n\s*\n/);

  for (const block of rawBlocks) {
    if (!block.trim()) continue;
    let parts = block.includes('=====') ? block.split(/={5,}/) : block.split('\n');
    parts = parts.map(p => p.trim()).filter(Boolean);

    if (parts.length < 2) { invalid.push(block.trim()); continue; }

    // Birinchi variant boshlanish indeksini aniqlash (ko'p qatorli savollarni saqlash uchun)
    let firstOptIdx = 1;
    if (!block.includes('=====')) {
      for (let i = 1; i < parts.length; i++) {
        const p = parts[i];
        if (/^[#*]?\s*(?:[a-zA-Z][\)\.]|\d+\))\s*/.test(p)) {
          firstOptIdx = i;
          break;
        }
      }
    }

    let questionLines = parts.slice(0, firstOptIdx);
    let questionText = questionLines.join('\n').replace(/^\d+[\)\.]\s*/, '').trim();

    // Savol matni bo'sh bo'lsa, yaroqsiz deb belgilaymiz
    if (!questionText) {
      invalid.push(block.trim());
      continue;
    }

    // Tekshiramiz: agar eng oxirgi qator javob kaliti bo'lsa (masalan: "# A", "Javob: B", "To'g'ri javob: C")
    let explicitCorrectIdx = -1;
    if (parts.length - 1 > firstOptIdx) {
      const lastLine = parts[parts.length - 1].trim();
      const optionsBefore = parts.slice(firstOptIdx, parts.length - 1);
      const optionsHavePrefixes = optionsBefore.length >= 2 &&
        optionsBefore.every(line => /^(?:[a-zA-Z][\)\.]|\d+[\)\.])\s*/.test(line.trim()) && !/^[#*]/.test(line.trim()));
      const noHashBefore = optionsBefore.length >= 2 &&
        optionsBefore.every(line => !/^[#*]/.test(line.trim()));

      const trailingWordMatch = lastLine.match(/^[#*]?\s*(?:to'?g'?ri\s+javob|javob)\s*[:=-]?\s*([a-jA-J1-9])$/i);
      const isTrailingHashKey = noHashBefore && (
        optionsHavePrefixes ||
        optionsBefore.length >= 4
      );
      const trailingHashMatch = isTrailingHashKey && lastLine.match(/^[#*]\s*([a-jA-J1-9])$/i);

      const trailingAnswerMatch = trailingWordMatch || trailingHashMatch;
      if (trailingAnswerMatch) {
        const keyChar = trailingAnswerMatch[1].toUpperCase();
        if (/^[1-9]$/.test(keyChar)) {
          explicitCorrectIdx = parseInt(keyChar, 10) - 1;
        } else {
          explicitCorrectIdx = keyChar.charCodeAt(0) - 65; // A->0, B->1, C->2, ...
        }
        parts.pop(); // Oxirgi javob kaliti qatorini variantlar orasidan olib tashlaymiz
      }
    }

    const opts = [];
    let correctIdx = -1;

    for (let i = firstOptIdx; i < parts.length; i++) {
      let optText = parts[i].trim();
      let isCorrect = false;

      // Agar oldinda # yoki * bo'lsa (masalan: #A) Javob yoki #Javob)
      if (mode === 'hash' && (optText.startsWith('#') || optText.startsWith('*'))) {
        isCorrect = true;
        optText = optText.substring(1).trim();
      }

      // Faqat aniq variant prefikslarini tozalaymiz (A), B., a), 1) va hokazo; 1.5 kabi kasrlarga tegmaymiz
      optText = optText.replace(/^(?:[a-zA-Z][\)\.]|\d+\))\s*/, '').trim();

      // Agar prefiksdan keyin # qo'yilgan bo'lsa (masalan: A) #Javob yoki 1) #Javob)
      if (mode === 'hash' && !isCorrect && (optText.startsWith('#') || optText.startsWith('*'))) {
        isCorrect = true;
        optText = optText.substring(1).trim();
      }

      if (mode === 'first' && i === firstOptIdx) isCorrect = true;

      if (!optText) continue;
      opts.push(optText);
      if (isCorrect) correctIdx = opts.length - 1;
    }

    // Agar alohida javob kaliti ko'rsatilgan bo'lsa va u variantlar chegarasida bo'lsa
    if (explicitCorrectIdx >= 0 && explicitCorrectIdx < opts.length) {
      correctIdx = explicitCorrectIdx;
    }

    // Variantlarni unikal qilish (BUG-05 fix)
    const seenOpts = new Set();
    const uniqueOpts = [];
    opts.forEach((opt, idx) => {
      let candidate = String(opt || '').trim();
      if (!candidate) candidate = `Variant ${idx + 1}`;
      if (seenOpts.has(candidate.toLowerCase())) {
        const suffix = ` (${idx + 1})`;
        candidate = candidate + suffix;
      }
      seenOpts.add(candidate.toLowerCase());
      uniqueOpts.push(candidate);
    });

    // Telegram poll chegarasi: maksimal 10 ta variant
    if (uniqueOpts.length > 10) {
      if (correctIdx >= 10) {
        const correctOpt = uniqueOpts[correctIdx];
        uniqueOpts.length = 10;
        uniqueOpts[9] = correctOpt;
        correctIdx = 9;
      } else {
        uniqueOpts.length = 10;
      }
    }

    if (correctIdx !== -1 && uniqueOpts.length >= 2) valid.push({ question: questionText, options: uniqueOpts, correct_index: correctIdx });
    else invalid.push(block.trim());
  }
  return { valid, invalid };
}

function parseTextQuestions(text, mode = 'hash', options = {}) {
  try {
    const { parseAdaptiveQuestions } = require('./smartQuestionParser');
    return parseAdaptiveQuestions(text, mode, options);
  } catch (err) {
    logger.error('smartQuestionParser error, falling back to legacy parser:', { error: err.message, stack: err.stack });
    return parseLegacyTextQuestions(text, mode);
  }
}

const isAdmin = (userId) => {
  if (!userId) return false;
  const numId = Number(userId);
  if (!Number.isFinite(numId) || numId <= 0) return false;
  if (Array.isArray(ADMIN_IDS) && ADMIN_IDS.length > 0 && ADMIN_IDS.includes(numId)) return true;
  if (ADMIN_ID && numId === Number(ADMIN_ID)) return true;
  return false;
};

const adminGuard = (fn) => async (ctx, ...args) => {
  const userId = ctx?.from?.id;
  if (!isAdmin(userId)) {
    if (ctx?.callbackQuery) {
      return safeAnswerCb(ctx, '⛔ Ruxsat yo\'q!', { show_alert: true });
    }
    return ctx?.reply?.('⛔ Bu amal faqat bot adminlari uchun!')?.catch(() => {});
  }
  return fn(ctx, ...args);
};

const buildUserContext = (session) => {
  if (!session?.state) return '📍 Asosiy Menyu';
  const parts = [`📍 ${STATE_LABELS[session.state] || session.state}`];
  const data = session.data || {};
  if (data.subject) parts.push(`📚 Fan: ${SUBJECTS[data.subject] || data.subject}`);
  if (data.block_name) parts.push(`📝 Blok: ${data.block_name}`);
  if (data.test_id) parts.push(`🔖 Test ID: ${data.test_id}`);
  return parts.join('\n');
};

const TASHKENT_OFFSET_MS = 5 * 60 * 60 * 1000;

/**
 * Resolves current Date in Asia/Tashkent (+05:00) timezone using pure UTC+5 arithmetic
 * (Uzbekistan does not observe DST, making this 100x faster than ICU toLocaleString).
 */
function getTashkentDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const shifted = new Date(d.getTime() + TASHKENT_OFFSET_MS);
  return new Date(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    shifted.getUTCHours(),
    shifted.getUTCMinutes(),
    shifted.getUTCSeconds(),
    shifted.getUTCMilliseconds()
  );
}

let _cachedBotUsername = null;
function setCachedBotUsername(username) {
  if (username && typeof username === 'string') {
    _cachedBotUsername = username;
    try {
      const cfg = require('../config/config');
      cfg.BOT_USERNAME = username;
    } catch {}
  }
}

async function getCachedBotUsername(telegram, ctx = null) {
  if (ctx?.botInfo?.username) {
    setCachedBotUsername(ctx.botInfo.username);
    return ctx.botInfo.username;
  }
  if (_cachedBotUsername) return _cachedBotUsername;
  try {
    const cfg = require('../config/config');
    if (cfg.BOT_USERNAME) {
      _cachedBotUsername = cfg.BOT_USERNAME;
      return _cachedBotUsername;
    }
  } catch {}
  if (telegram && typeof telegram.getMe === 'function') {
    const me = await telegram.getMe();
    if (me?.username) {
      setCachedBotUsername(me.username);
      return me.username;
    }
  }
  return '';
}

/**
 * Returns Tashkent day of week: 0=Monday, 1=Tuesday, ..., 5=Saturday, 6=Sunday
 */
function getTashkentDayOfWeek(date = new Date()) {
  const tzDate = getTashkentDate(date);
  return (tzDate.getDay() + 6) % 7;
}

/**
 * Parses time string like "8:30", "08:30", "14:15" into minutes from midnight (0..1439).
 * Returns -1 if invalid.
 */
function timeToMinutes(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return -1;
  const match = timeStr.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return -1;
  const hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return -1;
  return hours * 60 + minutes;
}

/**
 * Truncates a string so that its UTF-8 byte length does not exceed maxBytes (default 64).
 * Prevents Telegram API 400 Bad Request: BUTTON_DATA_INVALID.
 * Guarantees no multi-byte character boundary corruption.
 */
function naturalSortBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  return [...blocks].sort((a, b) => {
    const nameA = String(a?.block_name || a?.name || '').trim();
    const nameB = String(b?.block_name || b?.name || '').trim();
    const cmp = nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
    if (cmp !== 0) return cmp;
    return (Number(a?.id) || 0) - (Number(b?.id) || 0);
  });
}

function safeCallbackData(data, maxBytes = 64) {
  if (data === undefined || data === null) return '';
  const str = String(data);
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;

  const buf = Buffer.from(str, 'utf8');
  let truncated = buf.subarray(0, maxBytes).toString('utf8');
  while (Buffer.byteLength(truncated, 'utf8') > maxBytes || truncated.endsWith('\uFFFD')) {
    truncated = truncated.slice(0, -1);
  }
  return truncated;
}

const MAIN_MENU_BUTTONS = Object.freeze([
  '📅 Bugungi jadval',
  '🖼 Haftalik jadval',
  '🏢 Bo\'sh xonalar',
  '🏢 Bo‘sh xonalar',
  '⚙️ Guruhni sozlash',
  '🔙 Asosiy menyu',
  '📅 Dars jadvali',
  '🧪 Testlar',
  '🤖 AI Yordamchi',
  '👤 Profil',
  '📊 Statistika',
  '🔍 Guruh qidirish',
  '📚 Rasmiy Testlar',
  '📝 O\'z Testlarim',
  '📂 O\'z Testlarim',
  '🔙 Ortga',
  '🏠 Asosiy Menyu',
  '❌ Bekor qilish',
  '🏠 Bosh menyu',
]);

function isMainMenuButton(text) {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  return MAIN_MENU_BUTTONS.some(btn => trimmed.includes(btn));
}

module.exports = {
  userNameCache,
  leaderboardCache, LEADERBOARD_TTL, States, STATE_LABELS, TTLMap,
  setState, clearState, resetUserFlows, updateData, getData, getState,
  navKb, backToMainKb, progressBar, safePercent, grade, parseSuffix,
  safeAnswerCb, safeEdit, safeDelete, stripWebAppButtons,
  getUserName, parseDocxQuestions, parseTextQuestions,
  parseAdaptiveQuestions: (...args) => require('./smartQuestionParser').parseAdaptiveQuestions(...args),
  escapeHtml, escapeTelegramHtml, decodeHtmlEntities, sanitizeForTelegram,
  sanitizeUtf8, truncateText, splitMessage,
  downloadFile, isAdmin, adminGuard, buildUserContext,
  getTashkentDate, getTashkentDayOfWeek,
  getCachedBotUsername, setCachedBotUsername,
  timeToMinutes, safeCallbackData, naturalSortBlocks,
  getLevenshteinDistance,
  MAIN_MENU_BUTTONS, isMainMenuButton,
  shuffleArray: (...args) => require('./questionUtils').shuffleArray(...args),
  deepClone: (...args) => require('./questionUtils').deepClone(...args),
};


