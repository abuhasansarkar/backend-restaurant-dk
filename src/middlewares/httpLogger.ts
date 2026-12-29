import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Request } from 'express';
import { pinoHttp } from 'pino-http';
import type { Logger } from '../config/logger.js';
import { serializeError } from '../utils/redact-error.js';

/**
 * Address lookups, delivery quotes, discovery, restaurant pages with a point and search carry what
 * people type and where they are (F09 §8, F10, F11): log the path only. Exported for tests.
 */
const LOCATION_QUERY =
  /^\/api\/v1\/(addresses\/|restaurants\?|restaurants\/[^/?]+(\/delivery)?\?|search\?)/;

/** F30 C: admin search and lists filter by phone, email, names and order numbers: path only. */
const ADMIN_PREFIX = '/api/v1/admin/';

/** F30 C: query keys whose values may identify a person or grant access, anywhere else. */
export const REDACTED_QUERY_KEYS = new Set(['q', 'email', 'phone', 'name', 'token', 'code']);

export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const path = url.slice(0, q);
  if (LOCATION_QUERY.test(url) || url.startsWith(ADMIN_PREFIX)) return `${path}?[redacted]`;
  // Keep the query's shape (useful when debugging), never the sensitive values.
  const parts = url
    .slice(q + 1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      const raw = eq < 0 ? pair : pair.slice(0, eq);
      let key: string;
      try {
        key = decodeURIComponent(raw.replace(/\+/g, ' '));
      } catch {
        return '[redacted]'; // not decodable: do not guess
      }
      return REDACTED_QUERY_KEYS.has(key.toLowerCase()) ? `${raw}=[redacted]` : pair;
    });
  return `${path}?${parts.join('&')}`;
}

/** Request logging: one line per request with id, method, url, status and duration. Never the body. */
export function httpLogger(logger: Logger) {
  return pinoHttp({
    logger,
    genReqId: (req: IncomingMessage) => (req as Request).requestId,
    autoLogging: {
      ignore: (req: IncomingMessage) => (req.url ?? '').startsWith('/health'),
    },
    customLogLevel: (_req: IncomingMessage, res: ServerResponse, err?: Error) => {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    serializers: {
      err: serializeError,
      req: (req: { id: string; method: string; url: string }) => ({
        id: req.id,
        method: req.method,
        url: redactUrl(req.url),
      }),
    },
  });
}
