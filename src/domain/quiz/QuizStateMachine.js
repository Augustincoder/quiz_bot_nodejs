'use strict';

const crypto = require('crypto');
const { TTLMap } = require('../../core/utils');

const QUIZ_STATES = Object.freeze({
  PREPARING: 'PREPARING',
  SENDING: 'SENDING',
  ACTIVE: 'ACTIVE',
  TRANSITIONING: 'TRANSITIONING',
  PAUSED: 'PAUSED',
  FINISHING: 'FINISHING',
  FINISHED: 'FINISHED',
  CANCELLED: 'CANCELLED',
});

/**
 * Generates a compact 10-char hex attempt ID suitable for Telegram callback_data (<= 64 bytes).
 */
function generateAttemptId() {
  return crypto.randomBytes(5).toString('hex');
}

/**
 * Generates a compact 8-char hex operation ID for pending saves and async prep guards.
 */
function generateOpId() {
  return crypto.randomBytes(4).toString('hex');
}

/**
 * Ensures every question object carries a stable questionId without mutating the source array.
 */
function ensureQuestionIds(questions) {
  if (!Array.isArray(questions)) return [];
  return questions.map((q, index) => {
    if (!q || typeof q !== 'object') return q;
    const existingId = q.questionId || q.id;
    if (existingId != null && String(existingId).trim() !== '') {
      return q.questionId ? q : { ...q, questionId: String(existingId) };
    }
    return { ...q, questionId: `q_${index}` };
  });
}

/**
 * Creates canonical tracking fields attached to every new quiz session.
 */
function createQuizSessionFields(overrides = {}) {
  const now = typeof overrides.now === 'number' ? overrides.now : Date.now();
  return {
    attemptId: overrides.attemptId || generateAttemptId(),
    revision: typeof overrides.revision === 'number' ? overrides.revision : 1,
    activeElapsedMs: typeof overrides.activeElapsedMs === 'number' ? overrides.activeElapsedMs : 0,
    segmentStartedAt: overrides.segmentStartedAt !== undefined ? overrides.segmentStartedAt : now,
    pausedAt: overrides.pausedAt ?? null,
    technicalSkipped: typeof overrides.technicalSkipped === 'number' ? overrides.technicalSkipped : 0,
    technicalErrors: Array.isArray(overrides.technicalErrors) ? overrides.technicalErrors : [],
    completedBlocksCount: typeof overrides.completedBlocksCount === 'number' ? overrides.completedBlocksCount : 0,
    finishReason: overrides.finishReason ?? null,
    sourceType: overrides.sourceType || (overrides.isUgc ? 'ugc' : 'official'),
  };
}

/**
 * Increments a session's monotonic revision counter.
 */
function bumpRevision(session) {
  if (!session || typeof session !== 'object') return 0;
  session.revision = (Number(session.revision) || 0) + 1;
  return session.revision;
}

/**
 * Transitions session timing into paused state, banking active elapsed time so paused duration
 * is never counted toward total test duration (Q-06).
 */
function pauseSessionTiming(session, now = Date.now()) {
  if (!session || typeof session !== 'object') return session;
  if (session.status !== 'paused' && typeof session.segmentStartedAt === 'number' && session.segmentStartedAt > 0) {
    session.activeElapsedMs = (Number(session.activeElapsedMs) || 0) + Math.max(0, now - session.segmentStartedAt);
    session.segmentStartedAt = null;
  }
  session.pausedAt = now;
  session.status = 'paused';
  session.questionState = QUIZ_STATES.PAUSED;
  bumpRevision(session);
  return session;
}

/**
 * Resumes session timing from pause without including the paused interval (Q-06).
 */
function resumeSessionTiming(session, now = Date.now()) {
  if (!session || typeof session !== 'object') return session;
  session.status = 'running';
  session.pausedAt = null;
  session.segmentStartedAt = now;
  session.consecutiveTimeouts = 0;
  bumpRevision(session);
  return session;
}

/**
 * Computes active elapsed quiz time in whole seconds, excluding paused durations (Q-06).
 * Falls back to wall-clock startTime only for legacy sessions missing activeElapsedMs/segmentStartedAt.
 */
function computeActiveElapsedSeconds(session, now = Date.now()) {
  if (!session || typeof session !== 'object') return 0;
  const hasActiveTracking = typeof session.activeElapsedMs === 'number' || session.segmentStartedAt !== undefined;
  if (!hasActiveTracking) {
    return Math.floor(Math.max(0, now - (session.startTime || now)) / 1000);
  }
  let totalMs = Number(session.activeElapsedMs) || 0;
  if (session.status !== 'paused' && typeof session.segmentStartedAt === 'number' && session.segmentStartedAt > 0) {
    totalMs += Math.max(0, now - session.segmentStartedAt);
  }
  return Math.floor(Math.max(0, totalMs) / 1000);
}

/**
 * Validates whether a poll answer may be processed for the given session (BUG-007, Q-16).
 */
function canProcessPollAnswer(session, { attemptId = null, pollId = null, expectedIdx = null } = {}) {
  if (!session || typeof session !== 'object') return false;
  if (session.finished || session.isFinished) return false;
  if (session.status === 'paused') return false;
  if (session.questionState === QUIZ_STATES.TRANSITIONING || session.questionState === QUIZ_STATES.FINISHED || session.questionState === QUIZ_STATES.CANCELLED) {
    return false;
  }
  if (pollId != null && session.pollId !== pollId) return false;
  if (attemptId && session.attemptId && session.attemptId !== attemptId) return false;
  if (expectedIdx != null && session.qIdx !== expectedIdx) return false;
  return true;
}

/**
 * Validates whether a timeout event may transition the given session (BUG-007, Q-16).
 */
function canProcessTimeout(session, { attemptId = null, pollId = null, expectedIdx = null } = {}) {
  if (!canProcessPollAnswer(session, { attemptId, pollId, expectedIdx })) return false;
  if (expectedIdx != null && session.transitionLock === expectedIdx) return false;
  return true;
}

/**
 * Strictly checks whether a history record belongs to a target subject without allowing
 * `undefined === undefined` or `null === null` false matches (Q-21).
 */
function matchesSubjectRecord(record, target) {
  if (!record || typeof record !== 'object' || !target || typeof target !== 'object') {
    return false;
  }

  const hasTargetSource = target.sourceType != null && String(target.sourceType).trim() !== '';
  const hasRecordSource = record.sourceType != null && String(record.sourceType).trim() !== '';
  if (hasTargetSource && hasRecordSource && String(record.sourceType) !== String(target.sourceType)) {
    return false;
  }

  const hasTargetId = target.subjectId != null && String(target.subjectId).trim() !== '';
  const hasRecordId = record.subjectId != null && String(record.subjectId).trim() !== '';
  if (hasTargetId && hasRecordId) {
    return String(record.subjectId) === String(target.subjectId);
  }

  const targetKey = target.subjectKey != null ? String(target.subjectKey).trim() : '';
  const recordKey = record.subjectKey != null ? String(record.subjectKey).trim() : '';
  const recordSubj = record.subject != null ? String(record.subject).trim() : '';
  const targetTitle = target.title != null ? String(target.title).trim() : '';

  if (targetKey && recordKey && targetKey === recordKey) {
    return true;
  }

  if (targetKey && recordSubj && recordSubj === targetKey) {
    return true;
  }

  if (targetTitle && recordSubj && recordSubj === targetTitle) {
    return true;
  }

  return false;
}

/**
 * Bounded tracker for async quiz preparation operations (e.g. AI adaptive quiz generation)
 * so navigating away (/start, /menu, back_to_main) cancels obsolete in-flight results (Q-20).
 */
class QuizOperationTracker {
  constructor(ttlMs = 10 * 60 * 1000, maxSize = 2000) {
    this._ops = new TTLMap(ttlMs, maxSize);
  }

  startOperation(key) {
    const k = String(key);
    const opId = generateOpId();
    this._ops.set(k, opId);
    return opId;
  }

  isOperationCurrent(key, opId) {
    if (!opId) return false;
    return this._ops.get(String(key)) === opId;
  }

  cancelOperations(key) {
    this._ops.delete(String(key));
  }

  clearOperation(key, opId) {
    const k = String(key);
    if (this._ops.get(k) === opId) {
      this._ops.delete(k);
    }
  }
}

const quizOpTracker = new QuizOperationTracker();

module.exports = {
  QUIZ_STATES,
  generateAttemptId,
  generateOpId,
  ensureQuestionIds,
  createQuizSessionFields,
  bumpRevision,
  pauseSessionTiming,
  resumeSessionTiming,
  computeActiveElapsedSeconds,
  canProcessPollAnswer,
  canProcessTimeout,
  matchesSubjectRecord,
  QuizOperationTracker,
  quizOpTracker,
};
