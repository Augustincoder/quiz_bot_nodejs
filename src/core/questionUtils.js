'use strict';

function deepClone(obj) {
  if (typeof globalThis.structuredClone === 'function') {
    try {
      return globalThis.structuredClone(obj);
    } catch {
      // Fallback if object has non-cloneable properties
    }
  }
  return JSON.parse(JSON.stringify(obj));
}

function shuffleArray(arr, rng = Math.random) {
  const a = Array.isArray(arr) ? [...arr] : [];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Selects up to `count` unique items uniformly using partial Fisher-Yates over indices,
 * deep-cloning ONLY the selected items to avoid mutating global caches or wasting RAM (BUG-001).
 */
function sampleQuestions(arr, count, rng = Math.random) {
  if (!Array.isArray(arr) || arr.length === 0 || count <= 0) return [];
  const n = arr.length;
  const k = Math.min(n, Math.floor(count));
  const indices = new Array(n);
  for (let i = 0; i < n; i++) indices[i] = i;

  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rng() * (n - i));
    const tmp = indices[i];
    indices[i] = indices[j];
    indices[j] = tmp;
  }

  const sampled = new Array(k);
  for (let i = 0; i < k; i++) {
    sampled[i] = deepClone(arr[indices[i]]);
  }
  return sampled;
}

/**
 * Checks whether a question object has a non-empty prompt and at least 2 non-empty options (Q-18).
 */
function isValidQuizQuestion(q) {
  if (!q || typeof q !== 'object') return false;
  if (String(q.question || '').trim().length === 0) return false;
  if (!Array.isArray(q.options)) return false;
  let validOpts = 0;
  for (const opt of q.options) {
    if (String(opt ?? '').trim().length > 0) validOpts++;
    if (validOpts >= 2) return true;
  }
  return false;
}

/**
 * Savollarni chuqur nusxalagan holda xavfsiz aralashtiradi.
 * Asl massiv va global test keshiga hech qanday mutatsiya qilmaydi.
 */
function prepareShuffledQuestions(rawQuestions, rng = Math.random) {
  if (!Array.isArray(rawQuestions)) return [];
  const cloned = deepClone(rawQuestions).map((q, idx) => {
    if (!q || typeof q !== 'object') return q;
    const existingId = q.questionId || q.id;
    return {
      ...q,
      questionId: existingId != null && String(existingId).trim() !== '' ? String(existingId) : `q_${idx}`,
    };
  });
  const shuffledQ = shuffleArray(cloned, rng);
  return shuffledQ.map((q) => {
    const rawOptions = Array.isArray(q.options) ? q.options : [];
    const correctIdx = typeof q.correct_index === 'number' ? q.correct_index : 0;
    const correctText = rawOptions[correctIdx];

    const taggedOptions = rawOptions.map((opt, idx) => ({
      text: String(opt ?? '').trim() || 'Variant',
      isCorrect: idx === correctIdx,
    }));
    const shuffledTagged = shuffleArray(taggedOptions, rng);
    const options = shuffledTagged.map((t) => t.text);
    const newCorrectIdx = shuffledTagged.findIndex((t) => t.isCorrect);

    return {
      ...q,
      question: q.question || '',
      options,
      correct_index: newCorrectIdx >= 0 ? newCorrectIdx : 0,
      correct_text: correctText,
    };
  });
}

/**
 * Savol va uning variantlari Telegram Poll chegaralariga sig'ishini tekshiradi.
 * Telegram Poll cheklovlari:
 * - Savol matni: 1 .. 300 belgi
 * - Variantlar soni: 2 .. 10 ta
 * - Har bir variant uzunligi: 1 .. 100 belgi
 *
 * @param {string} question
 * @param {string[]} options
 * @returns {boolean}
 */
function fitsTelegramPoll(question, options) {
  const qStr = String(question ?? '').trim();
  if (qStr.length === 0 || qStr.length > 300) return false;
  if (!Array.isArray(options) || options.length < 2 || options.length > 10) return false;
  for (const opt of options) {
    const optStr = String(opt ?? '').trim();
    if (optStr.length === 0 || optStr.length > 100) return false;
  }
  return true;
}

/**
 * Savol tushuntirishini (explanation) Telegram Poll 200 belgi limitiga moslab xavfsiz qisqartiradi.
 * Agar qisqartirish HTML entity (&amp;, &lt;, &gt;, &quot;) o'rtasiga to'g'ri kelsa, chala qolgan entityni
 * tozalab, Telegram "can't parse entities" xatosini 100% oldini oladi.
 *
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
function safeTruncateExplanation(text, maxLen = 200) {
  if (!text || typeof text !== 'string') return '';
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;

  const targetLen = Math.max(0, maxLen - 3);
  let sliced = trimmed.slice(0, targetLen);

  // Agar kesish HTML entity (&...;) o'rtasiga tushgan bo'lsa, chala entityni qirqib tashlaymiz
  sliced = sliced.replace(/&[a-zA-Z0-9#]*$/, '');

  return sliced.trimEnd() + '...';
}

module.exports = {
  prepareShuffledQuestions,
  shuffleArray,
  sampleQuestions,
  isValidQuizQuestion,
  fitsTelegramPoll,
  deepClone,
  safeTruncateExplanation,
};