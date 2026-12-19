'use strict';
const { z } = require('zod');
const { safeTruncateExplanation } = require('../core/questionUtils');

// QATTIQ CHEKLOV OLIB TASHLANDI:
// Endi o'zbek kirill harflari, lotin harflari (o', g'), bo'sh joy (probel), 
// tire, nuqta, vergul, va tutuq belgisi (') ishlatilishiga ruxsat beriladi.
const nameRegex = /^[a-zA-Z0-9\s\-_.,'"\u0400-\u04FF\u0100-\u017F]+$/;

const SubjectSchema = z.string()
  .min(2, "Kamida 2 ta belgi bo'lishi kerak")
  .max(50, "Maksimal 50 ta belgi ruxsat etiladi")
  .regex(nameRegex, "Faqat harflar, raqamlar, probel va odatiy belgilar mumkin");

const BlockNameSchema = z.string()
  .min(1, "Kamida 1 ta belgi bo'lishi kerak")
  .max(50, "Maksimal 50 ta belgi ruxsat etiladi")
  .regex(nameRegex, "Faqat harflar, raqamlar, probel va odatiy belgilar mumkin");

function validateSubject(name) {
  const result = SubjectSchema.safeParse(name);
  if (!result.success) return result.error.issues?.[0]?.message || result.error.errors?.[0]?.message || result.error.message;
  return null;
}

function validateBlockName(name) {
  const result = BlockNameSchema.safeParse(name);
  if (!result.success) return result.error.issues?.[0]?.message || result.error.errors?.[0]?.message || result.error.message;
  return null;
}

// Markdown belgilarini xavfsiz holatga keltirish uchun
function escapeMarkdown(text) {
  if (!text) return '';
  return text.replace(/[_*`\[\\]/g, (m) => '\\' + m);
}

const QUESTION_STATUS = Object.freeze({
  VALIDATED: 'VALIDATED',
  HEURISTIC_RECOVERED: 'HEURISTIC_RECOVERED',
  AI_SUGGESTED: 'AI_SUGGESTED',
  NEEDS_REVIEW: 'NEEDS_REVIEW',
  INVALID: 'INVALID',
});

const MAX_DOCX_QUESTIONS = 300;

const SHELF_FOLDER_MIN_LEN = 2;
const SHELF_FOLDER_MAX_LEN = 25;
const SHELF_FOLDER_MAX_BYTES = 40;

/**
 * Unified shelf folder name validator (UX-01).
 * Shared between UI prompts and backend input validation.
 * @param {string} rawName
 * @returns {{ valid: boolean, value: string, error: string | null }}
 */
function validateShelfFolderName(rawName) {
  const value = typeof rawName === 'string' ? rawName.trim() : '';
  if (value.length < SHELF_FOLDER_MIN_LEN) {
    return {
      valid: false,
      value,
      error: `⚠️ Papka nomi juda qisqa. Kamida ${SHELF_FOLDER_MIN_LEN} ta belgi kiriting.\n\n💡 Masalan: "Midterm", "5-Bob"`,
    };
  }
  if (value.length > SHELF_FOLDER_MAX_LEN || Buffer.byteLength(value, 'utf8') > SHELF_FOLDER_MAX_BYTES) {
    return {
      valid: false,
      value,
      error: `⚠️ Papka nomi juda uzun! Iltimos, ${SHELF_FOLDER_MIN_LEN}–${SHELF_FOLDER_MAX_LEN} belgi (${SHELF_FOLDER_MAX_BYTES} bayt) oralig'ida nom kiriting.\n\n💡 Qisqa va tushunarli nom tanlang.`,
    };
  }
  return { valid: true, value, error: null };
}

function enforceQuestionLimit(questions, max = MAX_DOCX_QUESTIONS) {
  const list = Array.isArray(questions) ? questions : [];
  const safeMax = Number.isInteger(max) && max > 0 ? max : MAX_DOCX_QUESTIONS;
  if (list.length <= safeMax) {
    return { questions: list, truncated: false, droppedCount: 0, max: safeMax };
  }
  return {
    questions: list.slice(0, safeMax),
    truncated: true,
    droppedCount: list.length - safeMax,
    max: safeMax,
  };
}

/**
 * Strict sanitizer and validator for Quiz Questions (AI generation & imports).
 * Guarantees compliance with Telegram Poll limits:
 * - 2 <= options.length <= 10
 * - Deduplicates options case-insensitively
 * - Option text clamped to 100 chars, question clamped to 300 chars
 * - Handles 1-based indexing from AI ONLY when numCorrect === rawOptions.length (>= 2)
 * - NEVER silently defaults missing, non-integer, or out-of-range correct_index to 0 (BUG-004 / AI-01)
 */
function sanitizeQuizQuestionsWithReport(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return { valid: [], needsReview: [] };
  const valid = [];
  const needsReview = [];

  for (const item of rawQuestions) {
    const sourceId = (item && typeof item === 'object' && typeof item.sourceId === 'string' && item.sourceId.trim())
      ? item.sourceId.trim()
      : null;
    if (!item || typeof item !== 'object') {
      needsReview.push({ sourceId, raw: item, status: QUESTION_STATUS.NEEDS_REVIEW, reason: 'invalid_object' });
      continue;
    }

    let question = String(item.question || '').trim();
    if (!question) {
      needsReview.push({ sourceId, raw: item, status: QUESTION_STATUS.NEEDS_REVIEW, reason: 'empty_question' });
      continue;
    }
    if (question.length > 300) question = question.slice(0, 297) + '...';

    const rawOptions = Array.isArray(item.options) ? item.options : [];
    if (rawOptions.length < 2) {
      needsReview.push({ sourceId, raw: item, status: QUESTION_STATUS.NEEDS_REVIEW, reason: 'insufficient_options' });
      continue;
    }

    const rawCorrect = item.correct_index !== undefined
      ? item.correct_index
      : (item.correct_option_id !== undefined ? item.correct_option_id : item.correct);

    if (rawCorrect === undefined || rawCorrect === null || rawCorrect === '') {
      needsReview.push({ sourceId, raw: item, status: QUESTION_STATUS.NEEDS_REVIEW, reason: 'missing_correct_index' });
      continue;
    }

    const numCorrect = Number(rawCorrect);
    if (!Number.isInteger(numCorrect)) {
      needsReview.push({ sourceId, raw: item, status: QUESTION_STATUS.NEEDS_REVIEW, reason: 'invalid_correct_index_type' });
      continue;
    }

    // Convert 1-based indexing ONLY when LLM provided rawOptions.length (>= 2)
    let targetIdx = numCorrect;
    if (targetIdx === rawOptions.length && rawOptions.length >= 2) {
      targetIdx = targetIdx - 1;
    }
    if (targetIdx < 0 || targetIdx >= rawOptions.length) {
      needsReview.push({ sourceId, raw: item, status: QUESTION_STATUS.NEEDS_REVIEW, reason: 'correct_index_out_of_range' });
      continue;
    }

    let targetOpt = String(rawOptions[targetIdx] ?? '').trim();
    if (!targetOpt) {
      needsReview.push({ sourceId, raw: item, status: QUESTION_STATUS.NEEDS_REVIEW, reason: 'empty_correct_option' });
      continue;
    }
    if (targetOpt.length > 100) targetOpt = targetOpt.slice(0, 97) + '...';
    const targetCorrectText = targetOpt.toLowerCase();

    const seen = new Set();
    const options = [];
    for (let idx = 0; idx < rawOptions.length; idx++) {
      let opt = String(rawOptions[idx] || '').trim();
      if (!opt) continue;
      if (opt.length > 100) opt = opt.slice(0, 97) + '...';
      const lower = opt.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        options.push(opt);
      }
    }

    if (options.length < 2) {
      needsReview.push({ sourceId, raw: item, status: QUESTION_STATUS.NEEDS_REVIEW, reason: 'insufficient_unique_options' });
      continue;
    }
    if (options.length > 10) options.length = 10;

    // Track correct answer text position in deduplicated options; reject if lost
    const resolvedCorrectIdx = options.findIndex((o) => o.toLowerCase() === targetCorrectText);
    if (resolvedCorrectIdx === -1 || resolvedCorrectIdx >= options.length) {
      needsReview.push({ sourceId, raw: item, status: QUESTION_STATUS.NEEDS_REVIEW, reason: 'correct_option_lost_after_truncation' });
      continue;
    }

    const sanitizedItem = {
      question,
      options,
      correct_index: resolvedCorrectIdx,
      explanation: item.explanation ? safeTruncateExplanation(String(item.explanation), 200) : undefined,
    };
    if (sourceId) sanitizedItem.sourceId = sourceId;
    valid.push(sanitizedItem);
  }

  return { valid, needsReview };
}

function sanitizeQuizQuestions(rawQuestions) {
  return sanitizeQuizQuestionsWithReport(rawQuestions).valid;
}

function validateQuizQuestion(q) {
  if (!q || typeof q !== 'object') return false;
  if (typeof q.question !== 'string' || !q.question.trim() || q.question.length > 300) return false;
  if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 10) return false;
  for (const opt of q.options) {
    if (typeof opt !== 'string' || !opt.trim() || opt.length > 100) return false;
  }
  const set = new Set(q.options.map((o) => o.toLowerCase()));
  if (set.size !== q.options.length) return false;
  if (!Number.isInteger(q.correct_index) || q.correct_index < 0 || q.correct_index >= q.options.length) return false;
  return true;
}

/**
 * Extracts candidate question stem and options from malformed / invalid question text.
 * Integrates aiDocxHealer (healSmashedLine, detectFormattedKey, normalizeOptionPrefixes).
 *
 * @param {string} badText
 * @returns {{ questionText: string, options: Array<{ index: number, raw: string, text: string, cleanText: string, isCorrect: boolean }>, suggestedCorrectIdx: number }}
 */
function extractQuestionCandidates(badText) {
  if (!badText || typeof badText !== 'string') {
    return { questionText: '', options: [], suggestedCorrectIdx: -1 };
  }

  const aiDocxHealer = require('../services/aiDocxHealer');

  // 1. Try single-line smashed line recovery
  const smashed = aiDocxHealer.healSmashedLine(badText);
  if (smashed && smashed.success && Array.isArray(smashed.options) && smashed.options.length >= 2) {
    let suggestedIdx = smashed.options.findIndex((o) => o.isCorrect);
    if (suggestedIdx === -1) {
      const fmt = aiDocxHealer.detectFormattedKey(badText);
      if (fmt.correctIndex >= 0 && fmt.correctIndex < smashed.options.length) {
        suggestedIdx = fmt.correctIndex;
      }
    }

    return {
      questionText: smashed.questionText,
      options: smashed.options.map((opt, idx) => ({
        index: idx,
        raw: opt.raw || opt.cleanText,
        text: opt.cleanText || opt.raw,
        cleanText: opt.cleanText || opt.raw,
        isCorrect: idx === suggestedIdx || Boolean(opt.isCorrect),
      })),
      suggestedCorrectIdx: suggestedIdx,
    };
  }

  // 2. Multi-line candidate extraction
  const normalized = aiDocxHealer.normalizeOptionPrefixes(badText);
  const normalizedHtml = normalized
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/w:p>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n');
  const cleanStr = aiDocxHealer.stripHtmlTags ? aiDocxHealer.stripHtmlTags(normalizedHtml) : normalizedHtml;
  const lines = cleanStr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  if (lines.length < 2) {
    return { questionText: badText.trim(), options: [], suggestedCorrectIdx: -1 };
  }

  // Find first option marker index
  let firstOptIdx = 1;
  for (let i = 1; i < lines.length; i++) {
    if (/^[#*+]?\s*(?:[A-Za-z][\)\.]|\d+[\)\.]|[•\-\*]|\[[xX ]\])\s*/.test(lines[i])) {
      firstOptIdx = i;
      break;
    }
  }

  const questionStem = lines
    .slice(0, firstOptIdx)
    .join(' ')
    .replace(/^\s*(?:savol\s*\d+\s*(?:\.(?!\d)|[\:\)\-])\s*|№\s*\d+(?:\.(?!\d)|[\)\.])?\s*|\d+(?:\.(?!\d)|[\)\:])\s+)/i, '')
    .trim();

  const rawOpts = lines.slice(firstOptIdx);
  let suggestedCorrectIdx = -1;
  const markedIndices = [];

  const options = rawOpts.map((line, idx) => {
    let isCorrect = /^[#*+]|\[[xX]\]/.test(line);
    let clean = line.replace(/^[#*+]?\s*(\[[xX ]\]\s*)?(?:[A-Za-z0-9][\)\.\-]|[•\-\*])\s*/, '').trim();
    if (/^[#*+]/.test(clean)) {
      isCorrect = true;
      clean = clean.replace(/^[#*+]\s*/, '').trim();
    }
    if (isCorrect) {
      markedIndices.push(idx);
    }
    return {
      index: idx,
      raw: line,
      text: clean || line,
      cleanText: clean || line,
      isCorrect,
    };
  });

  // DOC-02: Multiple correct markers are ambiguous and require manual review
  const isAmbiguous = markedIndices.length > 1;
  if (isAmbiguous) {
    suggestedCorrectIdx = -1;
    options.forEach((o) => { o.isCorrect = false; });
  } else if (markedIndices.length === 1) {
    suggestedCorrectIdx = markedIndices[0];
  } else {
    const fmt = aiDocxHealer.detectFormattedKey(badText);
    if (fmt.correctIndex >= 0 && fmt.correctIndex < options.length && !fmt.ambiguous) {
      suggestedCorrectIdx = fmt.correctIndex;
      if (options[suggestedCorrectIdx]) {
        options[suggestedCorrectIdx].isCorrect = true;
      }
    }
  }

  return {
    questionText: questionStem,
    options,
    suggestedCorrectIdx,
    ...(isAmbiguous ? { isAmbiguous: true } : {}),
  };
}

module.exports = {
  QUESTION_STATUS,
  MAX_DOCX_QUESTIONS,
  SHELF_FOLDER_MIN_LEN,
  SHELF_FOLDER_MAX_LEN,
  SHELF_FOLDER_MAX_BYTES,
  validateShelfFolderName,
  enforceQuestionLimit,
  SubjectSchema,
  BlockNameSchema,
  validateSubject,
  validateBlockName,
  escapeMarkdown,
  sanitizeQuizQuestions,
  sanitizeQuizQuestionsWithReport,
  validateQuizQuestion,
  extractQuestionCandidates,
};