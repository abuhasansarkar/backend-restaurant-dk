import { pino } from 'pino';
import { serializeError } from '../utils/redact-error.js';

const isTest = process.env.NODE_ENV === 'test';
const isDev = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === undefined;

/**
 * Structured JSON logger. Rules (F01 §11): JSON lines with level + request id, no request bodies,
 * no PII. Sensitive headers are redacted.
 */
export const logger = pino({
  level: isTest ? 'silent' : (process.env.LOG_LEVEL ?? 'info'),
  base: { service: 'restaurant-dk-api' },
  serializers: { err: serializeError },
  redact: {
    paths: [
      'req.headers.cookie',
      'req.headers["x-cart-token"]',
      'req.headers["x-guest-token"]',
      'res.headers["x-cart-token"]',
      '*.refreshToken',
      '*.accessToken',
      'req.headers.authorization',
      'req.headers["x-csrf-token"]',
      'res.headers["set-cookie"]',
      '*.password',
      '*.token',
    ],
    censor: '[redacted]',
  },
  ...(isDev && !isTest
    ? {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'HH:MM:ss' },
        },
      }
    : {}),
});

export type Logger = typeof logger;
