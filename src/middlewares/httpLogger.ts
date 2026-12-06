import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Request } from 'express';
import { pinoHttp } from 'pino-http';
import type { Logger } from '../config/logger.js';

/**
 * Address lookups and delivery quotes carry what people type and where they are (F09 §8, F10):
 * log the path only. Exported for tests.
 */
const LOCATION_QUERY = /^\/api\/v1\/(addresses\/|restaurants\/[^/?]+\/delivery\?)/;

export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  return q >= 0 && LOCATION_QUERY.test(url) ? `${url.slice(0, q)}?[redacted]` : url;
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
      req: (req: { id: string; method: string; url: string }) => ({
        id: req.id,
        method: req.method,
        url: redactUrl(req.url),
      }),
    },
  });
}
