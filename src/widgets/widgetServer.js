'use strict';

const express = require('express');
const { URL } = require('url');
const { z } = require('zod');
const widgetService = require('../services/widgetService');
const aiRateLimiter = require('../services/aiRateLimiter');
const { APP_URL } = require('../config/config');
const logger = require('../core/logger');
const mutex = require('../core/mutex');
const { TTLMap, isAdmin } = require('../core/utils');
const { RATE_LIMIT_LUA } = require('../core/rateLimiter');

const router = express.Router();

const ALLOWED_ACTIONS_BY_TYPE = Object.freeze({
  podium: new Set(['my_analysis']),
  flashcard: new Set(['card_action']),
  docxHealer: new Set(['fix_option', 'auto_heal_all', 'save_docx', 'delete_question']),
  docxhealer: new Set(['fix_option', 'auto_heal_all', 'save_docx', 'delete_question']),
  docx_healer: new Set(['fix_option', 'auto_heal_all', 'save_docx', 'delete_question']),
  weather: new Set(['weather_refresh', 'weather_switch_mode', 'weather_toggle_pref']),
});

const WidgetOptionSchema = z.union([
  z.string().max(300),
  z.object({
    text: z.string().max(300).optional(),
    cleanText: z.string().max(300).optional(),
    isCorrect: z.boolean().optional(),
  }).passthrough(),
]);

const WidgetQuestionSchema = z.union([
  z.string().max(1500),
  z.object({
    questionText: z.string().max(1500).optional(),
    question: z.string().max(1500).optional(),
    raw: z.string().max(1500).optional(),
    options: z.array(WidgetOptionSchema).max(10).optional(),
  }).passthrough(),
]);

const WidgetQuestionsArraySchema = z.array(WidgetQuestionSchema).max(50);

const WidgetHealerDataSchema = z.object({
  questions: WidgetQuestionsArraySchema.optional(),
}).passthrough();

const WeatherQueryDataSchema = z.object({
  mode: z.enum(['live', 'pre', 'end']).optional(),
  key: z.enum(['clothing_tips_enabled', 'weather_enabled', 'pre_dismissal_mode']).optional(),
}).passthrough();

function getAllowedCorsOrigins() {
  const allowed = new Set(['https://web.telegram.org']);
  for (const candidate of [
    APP_URL,
    process.env.APP_URL,
    process.env.WEBAPP_URL,
    process.env.BASE_URL,
    process.env.FRONTEND_URL,
  ]) {
    if (!candidate) continue;
    try {
      allowed.add(new URL(candidate).origin);
    } catch {}
  }
  return allowed;
}

function isAllowedWidgetOrigin(origin) {
  if (!origin || typeof origin !== 'string') return false;
  if (getAllowedCorsOrigins().has(origin)) return true;
  return /^https:\/\/[a-z0-9-]+\.telegram\.org$/i.test(origin);
}

const widgetIpLimiter = new TTLMap(60 * 1000, 5000);
const widgetAiHealLimiter = new TTLMap(60 * 1000, 2000);
const widgetUserQueryLimiter = new TTLMap(10 * 1000, 5000); // 10 sec window, max 5000 users

async function checkWidgetUserRateLimit(userId) {
  if (!userId) return true;
  const windowMs = 10000;
  const maxRequests = 30; // 30 req / 10 sec per user
  try {
    const redis = require('../services/redisService');
    if (redis && typeof redis.incr === 'function') {
      const key = `rl:widget:user:${userId}`;
      let count;
      if (!redis.isDummy && typeof redis.eval === 'function') {
        count = Number(await redis.eval(RATE_LIMIT_LUA, 1, key, windowMs)) || 1;
      } else {
        count = await redis.incr(key);
        if (count === 1) {
          await redis.pexpire(key, windowMs);
        }
      }
      return count <= maxRequests;
    }
  } catch {}

  const current = (widgetUserQueryLimiter.get(userId) || 0) + 1;
  widgetUserQueryLimiter.set(userId, current);
  return current <= maxRequests;
}

function sweepCaches() {
  try {
    widgetIpLimiter.sweep();
    widgetAiHealLimiter.sweep();
    widgetUserQueryLimiter.sweep();
    if (widgetService.widgetPayloadStore) widgetService.widgetPayloadStore.sweep();
  } catch {}
}

function widgetRateLimiter(req, res, next) {
  const ip = req.ip || req.connection?.remoteAddress || 'unknown';
  const count = (widgetIpLimiter.get(ip) || 0) + 1;
  widgetIpLimiter.set(ip, count);
  if (count > 90) {
    return res.status(429).json({ ok: false, error: 'Too many requests. Please slow down.' });
  }
  next();
}

// CORS & Preflight handling restricted to APP_URL and Telegram WebView origins
router.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    if (isAllowedWidgetOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    } else if (req.method === 'OPTIONS') {
      return res.status(403).json({ ok: false, error: 'CORS origin not allowed' });
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

router.use(widgetRateLimiter);

// Registry for custom widget action handlers
const queryHandlers = new Map();
const customAllowedActionsByType = new Map();

function isActionAllowedForType(widgetType, action) {
  if (!widgetType || !action || typeof action !== 'string') return false;
  const typeKey = String(widgetType).trim();
  const baseAllowed = ALLOWED_ACTIONS_BY_TYPE[typeKey] || ALLOWED_ACTIONS_BY_TYPE[typeKey.toLowerCase()];
  if (baseAllowed && baseAllowed.has(action)) return true;
  const customSet = customAllowedActionsByType.get(typeKey) || customAllowedActionsByType.get(typeKey.toLowerCase());
  return Boolean(customSet && customSet.has(action));
}

/**
 * Registers a handler for a widget action or type.
 * @param {string} actionName
 * @param {Function} handlerFn - async (verifiedToken, action, data) => result
 * @param {string[]} [allowedTypes] - Optional widget types permitted to invoke this action
 */
function registerQueryHandler(actionName, handlerFn, allowedTypes = null) {
  if (typeof handlerFn === 'function') {
    queryHandlers.set(actionName, handlerFn);
    if (Array.isArray(allowedTypes)) {
      for (const t of allowedTypes) {
        const key = String(t || '').trim();
        if (!key) continue;
        if (!customAllowedActionsByType.has(key)) customAllowedActionsByType.set(key, new Set());
        customAllowedActionsByType.get(key).add(actionName);
      }
    }
  }
}

const CAS_SESSION_LUA = `
local current = redis.call('GET', KEYS[1])
local expected = ARGV[1]
if (not current and expected == '') or (current == expected) then
  redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
  return 1
end
return 0
`;

const SessionRepository = require('../infrastructure/redis/SessionRepository');

async function updateRedisSessionAtomically(userId, mutator) {
  if (!userId) return null;
  // CON-003: Delegate to single authoritative SessionRepository CAS writer
  return SessionRepository.mutate(userId, mutator);
}

/**
 * Executes a widget query action.
 * @param {object} verifiedToken
 * @param {string} action
 * @param {any} data
 * @returns {Promise<any>}
 */
async function executeQueryAction(verifiedToken, action, data) {
  if (!isActionAllowedForType(verifiedToken?.type, action)) {
    const aclErr = new Error(`Forbidden: action "${action}" is not allowed for widget type "${verifiedToken?.type}"`);
    aclErr.status = 403;
    throw aclErr;
  }

  if (action && queryHandlers.has(action)) {
    return await queryHandlers.get(action)(verifiedToken, action, data);
  }

  switch (action) {
    case 'my_analysis':
      return {
        userId: verifiedToken.userId,
        personal: verifiedToken.payload?.personal || {},
        status: 'ok',
      };

    case 'card_action': {
      const userId = verifiedToken.userId;
      const allowedCardActions = new Set(['known', 'repeat', 'undo', 'restart']);
      const rawAct = String(data?.action || '').trim();
      if (!allowedCardActions.has(rawAct)) {
        const badErr = new Error(`Invalid card action: "${rawAct}"`);
        badErr.status = 400;
        throw badErr;
      }
      const cardAct = rawAct;
      const cardIdx = typeof data?.cardIdx === 'number' ? data.cardIdx : null;
      const clientDeckId = typeof data?.deckId === 'string' && data.deckId.trim() ? data.deckId.trim() : null;
      let resultDeckId = clientDeckId;
      let resultRevision = null;
      let learnedCount = null;
      let remainingCount = null;

      if (userId) {
        try {
          const cramHandler = require('../handlers/cramReviewHandler');
          const userKey = String(userId);
          const session =
            (typeof cramHandler.getCramSession === 'function' ? await cramHandler.getCramSession(userKey) : null) ||
            cramHandler.cramSessions?.get(userKey);
          if (session && session.deck) {
            if (clientDeckId && session.deck.deckId && clientDeckId !== session.deck.deckId) {
              return {
                action: cardAct,
                cardIdx,
                deckId: session.deck.deckId,
                revision: session.deck.revision || 1,
                timestamp: Date.now(),
                status: 'stale_deck',
              };
            }
            cramHandler.processCardAction(session.deck, cardAct, cardIdx);
            cramHandler.cramSessions.set(userKey, session);
            resultDeckId = session.deck.deckId || null;
            resultRevision = session.deck.revision || 1;
            learnedCount = Array.isArray(session.deck.learned) ? session.deck.learned.length : 0;
            remainingCount = Array.isArray(session.deck.unlearned) ? session.deck.unlearned.length : 0;
            try {
              const redis = require('../services/redisService');
              if (redis && typeof redis.set === 'function') {
                await redis.set(`cram_session:${userKey}`, JSON.stringify(session), 'EX', 7200);
              }
            } catch {}
          }
        } catch (err) {
          logger.debug('card_action cram session sync skipped:', err?.message);
        }
      }

      return {
        action: cardAct,
        cardIdx,
        deckId: resultDeckId,
        revision: resultRevision,
        learnedCount,
        remainingCount,
        timestamp: Date.now(),
        status: 'saved',
      };
    }

    case 'fix_option': {
      const questionIdx = typeof data?.questionIdx === 'number' ? data.questionIdx : -1;
      const correctOptionIdx = typeof data?.correctOptionIdx === 'number' ? data.correctOptionIdx : -1;
      const userId = verifiedToken.userId;

      if (userId && questionIdx >= 0 && correctOptionIdx >= 0) {
        try {
          await updateRedisSessionAtomically(userId, (session) => {
            if (!session.data.fixedKeysDraft) session.data.fixedKeysDraft = {};
            session.data.fixedKeysDraft[questionIdx] = correctOptionIdx;
          });
        } catch (err) {
          logger.debug('fix_option redis update skipped/offline:', err?.message);
        }
      }

      return {
        questionIdx,
        correctOptionIdx,
        status: 'updated',
      };
    }

    case 'auto_heal_all': {
      const uidKey = String(verifiedToken.userId || 'anon');
      const aiCount = (widgetAiHealLimiter.get(uidKey) || 0) + 1;
      widgetAiHealLimiter.set(uidKey, aiCount);
      if (aiCount > 5) {
        const rateErr = new Error('AI avto-tuzatish limiti: daqiqasiga ko\'pi bilan 5 marta urinish mumkin.');
        rateErr.status = 429;
        throw rateErr;
      }

      if (data !== undefined && data !== null) {
        const parsedData = WidgetHealerDataSchema.safeParse(data);
        if (!parsedData.success) {
          const valErr = new Error('Validatsiya xatosi: savollar formati yoki soni chegaradan oshdi');
          valErr.status = 400;
          throw valErr;
        }
      }

      const rawQuestions = (data?.questions && Array.isArray(data.questions) && data.questions.length > 0)
        ? data.questions
        : (verifiedToken.payload?.questions || []);

      const validatedQuestions = WidgetQuestionsArraySchema.safeParse(rawQuestions);
      if (!validatedQuestions.success) {
        const valErr = new Error('Validatsiya xatosi: ko\'pi bilan 50 ta savol yuborish mumkin');
        valErr.status = 400;
        throw valErr;
      }

      const quotaCheck = await aiRateLimiter.checkUserLimit(
        verifiedToken.userId,
        false,
        isAdmin(verifiedToken.userId)
      );
      if (!quotaCheck.allowed) {
        const quotaErr = new Error('AI foydalanish limiti tugadi. Keyinroq urinib ko\'ring.');
        quotaErr.status = 429;
        throw quotaErr;
      }

      try {
        const aiDocxHealer = require('../services/aiDocxHealer');
        const { extractQuestionCandidates } = require('../validators/testValidators');
        const apiKey = process.env.GEMINI_API_KEY || null;

        const rawTexts = validatedQuestions.data.map(q => {
          if (typeof q === 'string') return q;
          return q.raw || q.questionText || q.question || '';
        }).filter(Boolean);

        const healResult = await aiDocxHealer.batchAutoHeal(rawTexts, apiKey);
        await aiRateLimiter.recordUserUsage(verifiedToken.userId);

        const healedList = (healResult.healed || []).map((h, i) => ({
          id: i + 1,
          questionText: h.question,
          raw: h.raw || h.question,
          options: (h.options || []).map((opt, oi) => ({
            text: typeof opt === 'string' ? opt : (opt.cleanText || opt.text || ''),
            cleanText: typeof opt === 'string' ? opt : (opt.cleanText || opt.text || ''),
            isCorrect: oi === h.correct_index,
          })),
          error: 'AI orqali tiklandi',
        }));

        const remainingList = (healResult.remainingInvalid || []).map((r, i) => {
          const cand = extractQuestionCandidates(r);
          return {
            id: healedList.length + i + 1,
            questionText: cand.questionText || r,
            raw: r,
            options: (cand.options || []).map(o => ({
              text: o.cleanText || o.text,
              cleanText: o.cleanText || o.text,
              isCorrect: false,
            })),
            error: 'Qo‘lda tanlash talab etiladi',
          };
        });

        const fullList = [...healedList, ...remainingList];
        return {
          status: 'auto_healed',
          healedCount: healedList.length,
          remainingCount: remainingList.length,
          healed: fullList.length > 0 ? fullList : rawQuestions,
        };
      } catch (err) {
        logger.warn('auto_heal_all error in widgetServer, returning unfabricated heuristic fallback:', err?.message);
        const { extractQuestionCandidates } = require('../validators/testValidators');
        const heuristic = rawQuestions.map((q, i) => {
          const cand = typeof q === 'string'
            ? extractQuestionCandidates(q)
            : q;
          const opts = (cand.options || []).map((o, oi) => ({
            text: typeof o === 'string' ? o : (o.cleanText || o.text || ''),
            cleanText: typeof o === 'string' ? o : (o.cleanText || o.text || ''),
            isCorrect: cand.suggestedCorrectIdx === oi || Boolean(o?.isCorrect),
          }));
          const hasCorrect = opts.some((o) => o.isCorrect);
          return {
            id: i + 1,
            questionText: cand.questionText || cand.raw || 'Savol',
            raw: cand.raw || cand.questionText || '',
            options: opts,
            error: hasCorrect ? 'Tiklandi' : 'Qo‘lda tanlash talab etiladi',
          };
        });
        const realHealedCount = heuristic.filter((h) => h.options.some((o) => o.isCorrect)).length;
        return {
          status: 'heuristic_fallback',
          healedCount: realHealedCount,
          remainingCount: heuristic.length - realHealedCount,
          healed: heuristic,
        };
      }
    }

    case 'save_docx': {
      const userId = verifiedToken.userId;
      if (data !== undefined && data !== null) {
        const parsedData = WidgetHealerDataSchema.safeParse(data);
        if (!parsedData.success) {
          const valErr = new Error('Validatsiya xatosi: savollar formati yoki soni chegaradan oshdi');
          valErr.status = 400;
          throw valErr;
        }
      }
      const questionsInput = data?.questions || verifiedToken.payload?.questions || [];
      const validatedQuestions = WidgetQuestionsArraySchema.safeParse(questionsInput);
      if (!validatedQuestions.success) {
        const valErr = new Error('Validatsiya xatosi: ko\'pi bilan 50 ta savol saqlash mumkin');
        valErr.status = 400;
        throw valErr;
      }

      return await mutex.runExclusive(`widget_save_docx:${userId}`, async () => {
        const validQuestionsToAdd = [];
        const remainingInvalid = [];

        for (const q of validatedQuestions.data) {
          const opts = (q.options || []).map(o => typeof o === 'string' ? o : (o.cleanText || o.text || ''));
          const correctIdx = (q.options || []).findIndex(o => Boolean(o.isCorrect));

          if (opts.length >= 2 && correctIdx >= 0) {
            validQuestionsToAdd.push({
              question: q.questionText || q.question || (typeof q.raw === 'string' ? q.raw.split('\n')[0] : 'Savol'),
              options: opts,
              correct_index: correctIdx,
            });
          } else {
            remainingInvalid.push(typeof q.raw === 'string' ? q.raw : (q.questionText || 'Xato savol'));
          }
        }

        const { MAX_DOCX_QUESTIONS, enforceQuestionLimit } = require('../validators/testValidators');
        let totalValid = validQuestionsToAdd.length;
        let droppedByLimit = 0;
        if (userId) {
          try {
            await updateRedisSessionAtomically(userId, (session) => {
              const existingValid = Array.isArray(session.data.questions) ? session.data.questions : [];
              const existingSet = new Set(existingValid.map(item => `${item.question}::${(item.options || []).join('|')}`));
              const deduplicatedNew = validQuestionsToAdd.filter(
                item => !existingSet.has(`${item.question}::${(item.options || []).join('|')}`)
              );

              // DOC-06: Enforce central 300-question limit post-healing
              const limited = enforceQuestionLimit([...existingValid, ...deduplicatedNew], MAX_DOCX_QUESTIONS);
              droppedByLimit = limited.droppedCount;
              session.data.questions = limited.questions;
              session.data.invalidQs = remainingInvalid;
              delete session.data.fixing_error_index;
              if (session.data.fixedKeysDraft) delete session.data.fixedKeysDraft;
              // DOC-07: Do not duplicate questions inside session.data.chunks
              delete session.data.chunks;

              totalValid = limited.questions.length;
            });
          } catch (err) {
            logger.error('save_docx session update in redis failed:', err?.message);
            const saveErr = new Error("Sessiyani saqlashda xatolik yuz berdi. Qayta urinib ko'ring.");
            saveErr.status = 503;
            throw saveErr;
          }
        }

        return {
          status: 'completed',
          savedCount: validQuestionsToAdd.length,
          remainingCount: remainingInvalid.length,
          totalValid,
          droppedByLimit,
        };
      });
    }

    case 'delete_question': {
      const qIdx = typeof data?.questionIdx === 'number' ? data.questionIdx : -1;
      const userId = verifiedToken.userId;

      if (qIdx >= 0 && userId) {
        try {
          await updateRedisSessionAtomically(userId, (session) => {
            if (Array.isArray(session.data.invalidQs) && session.data.invalidQs.length > qIdx) {
              session.data.invalidQs.splice(qIdx, 1);
              return true;
            }
            return false;
          });
        } catch (err) {
          logger.warn('delete_question redis update skipped/offline:', err?.message);
        }
      }

      return {
        status: 'deleted',
        questionIdx: qIdx,
      };
    }

    case 'weather_refresh':
    case 'weather_switch_mode': {
      if (data !== undefined && data !== null) {
        const parsed = WeatherQueryDataSchema.safeParse(data);
        if (!parsed.success) {
          const valErr = new Error('Validatsiya xatosi: noto‘g‘ri ob-havo rejimi');
          valErr.status = 400;
          throw valErr;
        }
      }
      const userId = verifiedToken.userId;
      const mode = data?.mode || verifiedToken.payload?.mode || 'live';
      const weatherHandler = require('../handlers/weatherHandler');
      const { widgetPayload } = await weatherHandler.buildUserWeatherContextAndPayload(userId, mode, {
        forceRefresh: action === 'weather_refresh',
        groupName: verifiedToken.payload?.groupName || null,
      });
      return { status: 'ok', widgetData: widgetPayload };
    }

    case 'weather_toggle_pref': {
      const parsed = WeatherQueryDataSchema.safeParse(data || {});
      if (!parsed.success || !parsed.data.key) {
        const valErr = new Error('Validatsiya xatosi: sozlama kaliti noto‘g‘ri');
        valErr.status = 400;
        throw valErr;
      }
      const userId = verifiedToken.userId;
      const key = parsed.data.key;
      const mode = parsed.data.mode || verifiedToken.payload?.mode || 'live';
      const weatherRepository = require('../repositories/weatherRepository');
      const curPrefs = await weatherRepository.getUserWeatherSettings(userId);

      let patch = {};
      if (key === 'clothing_tips_enabled') {
        patch = { clothing_tips_enabled: !(curPrefs.clothing_tips_enabled !== false) };
      } else if (key === 'weather_enabled') {
        patch = { weather_enabled: !(curPrefs.weather_enabled !== false) };
      } else if (key === 'pre_dismissal_mode') {
        patch = { pre_dismissal_mode: curPrefs.pre_dismissal_mode === 'alerts_only' ? 'always' : 'alerts_only' };
      }

      const updatedPrefs = await weatherRepository.upsertUserWeatherSettings(userId, patch);
      const weatherHandler = require('../handlers/weatherHandler');
      const { widgetPayload } = await weatherHandler.buildUserWeatherContextAndPayload(userId, mode, {
        groupName: verifiedToken.payload?.groupName || null,
      });
      return { status: 'ok', widgetData: widgetPayload, prefs: updatedPrefs };
    }

    default:
      return {
        action: action || 'unknown',
        status: 'processed',
        received: data || null,
        timestamp: Date.now(),
      };
  }
}

/**
 * Generates a clean Obsidian Glass responsive HTML error page.
 */
function renderErrorPage(title, message) {
  return `<!DOCTYPE html>
<html lang="uz">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${widgetService.escapeHtml(title)}</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <style>
    :root {
      --bg: #07090E;
      --surface: #0E131F;
      --text: #F8FAFC;
      --muted: #94A3B8;
      --accent: #3B82F6;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: radial-gradient(ellipse 80% 50% at 50% -15%, rgba(245, 158, 11, 0.12), transparent), var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', sans-serif;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .card {
      background: var(--surface);
      border: 1px solid rgba(255, 255, 255, 0.08);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 24px 48px -12px rgba(0, 0, 0, 0.7);
      border-radius: 20px;
      padding: 32px 24px;
      text-align: center;
      max-width: 380px;
      width: 100%;
    }
    .icon-ring {
      width: 56px;
      height: 56px;
      border-radius: 14px;
      background: rgba(245, 158, 11, 0.12);
      border: 1px solid rgba(245, 158, 11, 0.25);
      color: #FBBF24;
      display: flex;
      align-items: center;
      justify-content: center;
      margin: 0 auto 18px;
    }
    h2 { font-size: 17px; font-weight: 700; margin-bottom: 8px; color: #F8FAFC; letter-spacing: -0.02em; }
    p { font-size: 13px; color: var(--muted); line-height: 1.55; margin-bottom: 24px; }
    .btn {
      width: 100%;
      padding: 12px 16px;
      border-radius: 12px;
      border: 1px solid rgba(255, 255, 255, 0.1);
      background: #161E2E;
      color: #F8FAFC;
      font-size: 13.5px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s;
    }
    .btn:active { background: #1E293B; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon-ring">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
    </div>
    <h2>${widgetService.escapeHtml(title)}</h2>
    <p>${widgetService.escapeHtml(message)}</p>
    <button class="btn" onclick="if(window.Telegram&&window.Telegram.WebApp){window.Telegram.WebApp.close();}else{window.close();}">Yopish</button>
  </div>
</body>
</html>`;
}

// ─── GET /widget/:token ──────────────────────────────────────────
router.get(['/:token', '/widget/:token'], async (req, res) => {
  const token = req.params.token;
  if (!token) {
    logger.warn('[widgetServer] GET widget rejected: Missing token');
    return res.status(400).send(renderErrorPage('Xatolik', 'Token ko\'rsatilmadi.'));
  }

  const verified = typeof widgetService.verifyWidgetTokenAsync === 'function'
    ? await widgetService.verifyWidgetTokenAsync(token)
    : widgetService.verifyWidgetToken(token);

  if (!verified) {
    logger.warn('[widgetServer] GET widget rejected: Invalid or expired widget token', { token: String(token).slice(0, 10) });
    return res.status(403).send(
      renderErrorPage(
        'Havola muddati tugagan',
        'Xavfsizlik yuzasidan ushbu vidjet seansi yakunlangan. Bot orqali yangi oynani oching.'
      )
    );
  }

  try {
    res.removeHeader('X-Frame-Options');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self' 'unsafe-inline' https://telegram.org; connect-src 'self' https:; img-src 'self' data: https:; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org;"
    );
    res.setHeader('Content-Type', 'text/html; charset=utf-8');

    const viewData = {
      ...verified.payload,
      userId: verified.userId,
      token,
      type: verified.type,
    };

    const html = widgetService.renderWidgetHtml(verified.type, viewData);
    return res.send(html);
  } catch (err) {
    logger.error('[widgetServer] Widget render CRITICAL error:', { error: err.message, stack: err.stack });
    return res.status(500).send(renderErrorPage('Xatolik', 'Vidjetni yuklashda texnik xatolik yuz berdi.'));
  }
});

// ─── POST /widget/query ─────────────────────────────────────────
router.post(['/query', '/widget/query'], async (req, res) => {
  const { token, action, data } = req.body || {};

  if (!token) {
    logger.warn('[widgetServer] Query rejected: Missing token');
    return res.status(400).json({ ok: false, error: 'Missing token' });
  }

  const verified = typeof widgetService.verifyWidgetTokenAsync === 'function'
    ? await widgetService.verifyWidgetTokenAsync(token)
    : widgetService.verifyWidgetToken(token);

  if (!verified) {
    logger.warn('[widgetServer] Query rejected: Invalid or expired widget token', { token: token ? String(token).slice(0, 10) : '' });
    return res.status(401).json({ ok: false, error: 'Invalid or expired widget token. Please restart bot.' });
  }

  if (!isActionAllowedForType(verified.type, action)) {
    logger.warn('[widgetServer] Cross-widget action blocked by ACL', {
      widgetType: verified.type,
      action,
      userId: verified.userId,
    });
    return res.status(403).json({ ok: false, error: 'Action not allowed for this widget type' });
  }

  if ((action === 'weather_switch_mode' || action === 'weather_toggle_pref') && data !== undefined && data !== null) {
    const parsedWeather = WeatherQueryDataSchema.safeParse(data);
    if (!parsedWeather.success) {
      return res.status(400).json({
        ok: false,
        error: 'Validation failed',
        details: (parsedWeather.error.issues || []).map(i => `${i.path.join('.')}: ${i.message}`),
      });
    }
  }

  if ((action === 'save_docx' || action === 'auto_heal_all') && data !== undefined && data !== null) {
    const parsedData = WidgetHealerDataSchema.safeParse(data);
    if (!parsedData.success) {
      return res.status(400).json({
        ok: false,
        error: 'Validation failed',
        details: (parsedData.error.issues || []).map(i => `${i.path.join('.')}: ${i.message}`),
      });
    }
  }

  const isAllowed = await checkWidgetUserRateLimit(verified.userId);
  if (!isAllowed) {
    logger.warn('[widgetServer] User rate limit exceeded for widget query', { userId: verified.userId });
    return res.status(429).json({ ok: false, error: 'Too many queries. Please slow down.' });
  }

  try {
    const result = await executeQueryAction(verified, action, data);
    return res.json({ ok: true, data: result });
  } catch (err) {
    const { formatClientError } = require('../core/logSanitizer');
    const status = err?.status || err?.statusCode || 500;
    logger.error('[widgetServer] Widget query execution CRITICAL error:', {
      action,
      userId: verified.userId,
      error: err.message,
      stack: err.stack,
    });
    return res.status(status).json({ ok: false, error: formatClientError(err, 'Internal query error', status) });
  }
});

module.exports = router;
module.exports.registerQueryHandler = registerQueryHandler;
module.exports.executeQueryAction = executeQueryAction;
module.exports.sweepCaches = sweepCaches;
module.exports.ALLOWED_ACTIONS_BY_TYPE = ALLOWED_ACTIONS_BY_TYPE;