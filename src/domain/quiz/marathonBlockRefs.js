'use strict';

/**
 * Compact Marathon Block References & Mistake Records (RAM-003, RAM-004)
 *
 * Avoids cloning 40+ full question arrays into every Redis session JSON.
 * Stores lightweight metadata refs and lazily loads block questions on transition.
 * Fully backward-compatible: if a block already has inline `questions`, uses it directly.
 */

function toMarathonBlockRef(block) {
  if (!block || typeof block !== 'object') return null;
  const questionCount = Array.isArray(block.questions)
    ? block.questions.length
    : (Number.isInteger(block.questionCount) ? block.questionCount : 0);

  return {
    id: block.id ?? null,
    test_id: block.test_id ?? null,
    block_name: block.block_name || 'Blok',
    subject_id: block.subject_id ?? null,
    subject: block.subject || null,
    creator_id: block.creator_id ?? null,
    is_ugc: Boolean(block.is_ugc || (typeof block.test_id === 'string' && block.test_id.startsWith('ugc_'))),
    questionCount,
  };
}

function toMarathonBlockRefs(blocks) {
  if (!Array.isArray(blocks)) return [];
  return blocks.map(toMarathonBlockRef).filter(Boolean);
}

async function loadMarathonBlockQuestions(blockRef, options = {}) {
  if (!blockRef || typeof blockRef !== 'object') return [];
  // Backward compatibility: inline questions (legacy sessions or unit tests)
  if (Array.isArray(blockRef.questions) && blockRef.questions.length > 0) {
    return blockRef.questions;
  }

  const dbService = options.dbService || require('../../services/dbService');
  const rawId = blockRef.id || blockRef.test_id;
  if (!rawId) return [];

  const strId = String(rawId);
  const cleanId = strId.startsWith('ugc_') ? strId.slice(4) : strId;

  // Try UGC DB test lookup
  if (blockRef.is_ugc || strId.startsWith('ugc_') || /^\d+$/.test(cleanId)) {
    try {
      const test = await dbService.getUserTest(cleanId);
      if (test && Array.isArray(test.questions) && test.questions.length > 0) {
        return test.questions;
      }
    } catch {}
  }

  // Fallback for official file-based tests
  if (options.subjectKey && typeof options.loadOfficialTest === 'function') {
    try {
      const offTest = await options.loadOfficialTest(options.subjectKey, rawId);
      if (offTest && Array.isArray(offTest.questions) && offTest.questions.length > 0) {
        return offTest.questions;
      }
    } catch {}
  }

  return [];
}

/**
 * Compacts a mistake record to avoid duplicating full question/option text in Redis (RAM-004).
 */
function compactMistakeRecord({ qIdx, questionId = null, selectedIndex = -1, responseTimeMs = null }) {
  return {
    qIdx: Number.isInteger(qIdx) ? qIdx : 0,
    questionId: questionId ?? null,
    selectedIndex: Number.isInteger(selectedIndex) ? selectedIndex : -1,
    ...(Number.isFinite(responseTimeMs) ? { responseTimeMs: Math.max(0, Math.round(responseTimeMs)) } : {}),
  };
}

/**
 * Resolves a compact mistake record against `sessionQuestions` into display/DB format.
 * If the record is already a legacy full mistake object (has `.question`), returns it unchanged.
 */
function resolveMistakeRecord(record, sessionQuestions) {
  if (!record || typeof record !== 'object') return null;
  if (typeof record.question === 'string' && record.question.length > 0) {
    return record;
  }
  const q = Array.isArray(sessionQuestions) ? sessionQuestions[record.qIdx] : null;
  if (!q) return null;
  const opts = Array.isArray(q.options) ? q.options : [];
  return {
    question: q.question || '',
    correct_ans: opts[q.correct_index] || '',
    wrong_ans: (record.selectedIndex >= 0 && record.selectedIndex < opts.length)
      ? opts[record.selectedIndex]
      : "Belgilanmadi",
    options: opts,
    correct_index: q.correct_index,
    selected_index: record.selectedIndex,
    questionId: record.questionId || q.id || null,
    responseTimeMs: record.responseTimeMs ?? null,
  };
}

module.exports = {
  toMarathonBlockRef,
  toMarathonBlockRefs,
  loadMarathonBlockQuestions,
  compactMistakeRecord,
  resolveMistakeRecord,
};
