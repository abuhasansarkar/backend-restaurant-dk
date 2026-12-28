import { pino } from 'pino';

/**
 * Database errors quote the query's parameters (Drizzle: "Failed query: … params: …") and the
 * conflicting row (Postgres `detail`): emails, phone numbers, token hashes. Logs and Sentry get
 * the query without them (F01 §11: no PII).
 */
const QUERY_PARAMS = /(\nparams: )[\s\S]*?(?=\n\s+at |\ncaused by: |$)/g;
const HIDDEN_FIELDS = ['params', 'parameters', 'detail', 'where', 'raw'] as const;

export function redactQueryParams(text: string): string {
  return text.replace(QUERY_PARAMS, '$1[redacted]');
}

/** pino `err` serializer; pino-http passes errors that are serialized already. */
export function serializeError(err: unknown): unknown {
  if (typeof err !== 'object' || err === null) return err;
  const source = err instanceof Error ? pino.stdSerializers.err(err) : err;
  const out: Record<string, unknown> = { ...source };
  for (const key of HIDDEN_FIELDS) delete out[key];
  if (typeof out.message === 'string') out.message = redactQueryParams(out.message);
  if (typeof out.stack === 'string') out.stack = redactQueryParams(out.stack);
  if (Array.isArray(out.aggregateErrors)) {
    out.aggregateErrors = out.aggregateErrors.map(serializeError);
  }
  return out;
}
