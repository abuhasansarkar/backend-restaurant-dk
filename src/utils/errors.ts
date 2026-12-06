/**
 * Application error with a stable machine-readable `code`. The error handler converts it into an
 * RFC 9457 problem-details response. Codes are listed per feature in docs/backend/features.
 */
export class AppError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const Errors = {
  badRequest: (message = 'Bad request', details?: unknown) =>
    new AppError('BAD_REQUEST', 400, message, details),
  unauthorized: (message = 'Authentication required') => new AppError('UNAUTHORIZED', 401, message),
  forbidden: (message = 'Not allowed') => new AppError('FORBIDDEN', 403, message),
  notFound: (what = 'Resource') => new AppError('NOT_FOUND', 404, `${what} not found`),
  conflict: (message = 'Conflict', details?: unknown) =>
    new AppError('CONFLICT', 409, message, details),
  rateLimited: (retryAfterSeconds: number) =>
    new AppError('RATE_LIMITED', 429, 'Too many requests', { retryAfterSeconds }),
  serviceUnavailable: (message = 'Service temporarily unavailable') =>
    new AppError('SERVICE_UNAVAILABLE', 503, message),
};

/** Postgres error code (e.g. 23505 unique violation) from a pg error or a Drizzle-wrapped error. */
export function getPgErrorCode(err: unknown): string | undefined {
  for (let current: unknown = err, depth = 0; current && depth < 3; depth++) {
    if (typeof current === 'object' && current !== null) {
      const code = (current as { code?: unknown }).code;
      if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return undefined;
}

/** Name of the violated constraint/index (e.g. "merchants_cvr_uq") from a pg or Drizzle error. */
export function getPgConstraint(err: unknown): string | undefined {
  for (let current: unknown = err, depth = 0; current && depth < 3; depth++) {
    if (typeof current !== 'object' || current === null) break;
    const constraint = (current as { constraint?: unknown }).constraint;
    if (typeof constraint === 'string') return constraint;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export function getPgCodeAndConstraint(err: unknown) {
  return { code: getPgErrorCode(err), constraint: getPgConstraint(err) };
}
