'use strict';

/**
 * Centralized file processing, payload, and runtime resource budget policy.
 * Addresses Audit SEC-07 and Section 18 (512 MiB RAM / 0.2 vCPU target).
 */
const RESOURCE_POLICY = Object.freeze({
  // File & upload limits
  MAX_DOCX_FILE_BYTES: 10 * 1024 * 1024,          // 10 MiB
  MAX_DOCX_UNCOMPRESSED_BYTES: 20 * 1024 * 1024,  // 20 MiB
  MAX_DOCX_QUESTIONS: 300,
  MAX_IMAGE_UPLOAD_BYTES: 10 * 1024 * 1024,       // 10 MiB
  MAX_GZIP_DECOMPRESSED_BYTES: 64 * 1024 * 1024,  // 64 MiB

  // AI & widget payload limits
  MAX_AI_INPUT_CHARS: 20000,
  MAX_WIDGET_PAYLOAD_BYTES: 64 * 1024,            // 64 KiB
  MAX_INLINE_WIDGET_COMPRESSED_BYTES: 4096,       // Telegram Bot API 10.4 limit

  // 512 MiB container memory & latency SLO budgets
  CONTAINER_MEMORY_LIMIT_MIB: 512,
  NORMAL_RSS_BUDGET_MIB: 330,
  TARGET_WORKING_SET_MIB: 370,
  PEAK_RSS_BUDGET_MIB: 420,
  EVENT_LOOP_P95_BUDGET_MS: 50,
  EVENT_LOOP_P99_BUDGET_MS: 150,
});

module.exports = {
  RESOURCE_POLICY,
};
