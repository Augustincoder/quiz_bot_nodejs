'use strict';
const winston = require('winston');
const errorReporter = require('../services/errorReporterService');
const { createWinstonSanitizeFormat } = require('./logSanitizer');
const sanitizeLogFormat = createWinstonSanitizeFormat(winston);

class TelegramErrorTransport extends winston.Transport {
  constructor(opts) {
    super(opts);
    this.level = 'error';
  }

  log(info, callback) {
    setImmediate(() => {
      this.emit('logged', info);
    });

    if (info.level === 'error') {
      try {
        const errMsg = info.message || info;
        errorReporter.report(errMsg, info).catch(() => {});
      } catch {
        // Safe silence to prevent transport crashes
      }
    }

    if (typeof callback === 'function') {
      callback();
    }
  }
}

const isProd = process.env.NODE_ENV === 'production';

const transports = [
  new winston.transports.Console({
    format: isProd
      ? winston.format.json()
      : winston.format.combine(winston.format.colorize(), winston.format.simple()),
  }),
  new TelegramErrorTransport(),
];

if (process.env.ENABLE_FILE_LOGS === 'true') {
  transports.push(
    new winston.transports.File({
      filename: 'logs/error.log',
      level: 'error',
      maxsize: 10 * 1024 * 1024, // 10 MB per file
      maxFiles: 5,
      tailable: true,
    }),
    new winston.transports.File({
      filename: 'logs/combined.log',
      maxsize: 10 * 1024 * 1024, // 10 MB per file
      maxFiles: 5,
      tailable: true,
    })
  );
}

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    sanitizeLogFormat(),
    winston.format.json()
  ),
  transports,
});

module.exports = logger;