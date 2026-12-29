import * as Sentry from '@sentry/node';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError, getPgErrorCode } from '../utils/errors.js';

interface Problem {
  code: string;
  status: number;
  title: string;
  detail?: string;
  errors?: { path: string; message: string; code?: string }[];
  extra?: Record<string, unknown>;
}

const TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Content',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

function toProblem(err: unknown): Problem {
  if (err instanceof AppError) {
    let extra =
      err.details && typeof err.details === 'object' && !Array.isArray(err.details)
        ? (err.details as Record<string, unknown>)
        : err.details !== undefined
          ? { details: err.details }
          : undefined;
    // `status` in a problem document is the HTTP status; the state of the order, payment, … that
    // caused a conflict is sent as `currentStatus`.
    if (extra && 'status' in extra) {
      const { status: currentStatus, ...rest } = extra;
      extra = { ...rest, currentStatus };
    }
    return {
      code: err.code,
      status: err.status,
      title: TITLES[err.status] ?? 'Error',
      detail: err.message,
      ...(extra ? { extra } : {}),
    };
  }

  if (err instanceof ZodError) {
    return {
      code: 'VALIDATION_FAILED',
      status: 400,
      title: TITLES[400]!,
      detail: 'The request contains invalid fields',
      errors: err.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
        code: issue.code,
      })),
    };
  }

  // body-parser errors (malformed JSON, too large, wrong charset)
  if (typeof err === 'object' && err !== null && 'type' in err) {
    const type = (err as { type?: unknown }).type;
    if (type === 'entity.parse.failed') {
      return {
        code: 'INVALID_JSON',
        status: 400,
        title: TITLES[400]!,
        detail: 'Malformed JSON body',
      };
    }
    if (type === 'entity.too.large') {
      return {
        code: 'PAYLOAD_TOO_LARGE',
        status: 413,
        title: TITLES[413]!,
        detail: 'Request body too large',
      };
    }
    if (type === 'charset.unsupported' || type === 'encoding.unsupported') {
      return { code: 'UNSUPPORTED_ENCODING', status: 415, title: TITLES[415]! };
    }
  }

  const pgCode = getPgErrorCode(err);
  if (pgCode === '23505') {
    return {
      code: 'CONFLICT',
      status: 409,
      title: TITLES[409]!,
      detail: 'Resource already exists',
    };
  }
  if (pgCode === '40001' || pgCode === '40P01') {
    return {
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
      title: TITLES[503]!,
      detail: 'Temporary conflict, please retry',
    };
  }

  return { code: 'INTERNAL', status: 500, title: TITLES[500]! };
}

/**
 * Converts every error into RFC 9457 problem details with a stable `code` and the request id.
 * Never leaks stack traces or internal messages for unexpected errors.
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  const problem = toProblem(err);
  if (problem.status >= 500) {
    Sentry.captureException(err);
    // pino-http picks this up and logs it with the request line
    res.err = err instanceof Error ? err : new Error(String(err));
  }

  res
    .status(problem.status)
    .type('application/problem+json')
    .json({
      type: `urn:problem-type:${problem.code.toLowerCase().replaceAll('_', '-')}`,
      title: problem.title,
      status: problem.status,
      code: problem.code,
      ...(problem.detail ? { detail: problem.detail } : {}),
      ...(problem.errors ? { errors: problem.errors } : {}),
      ...problem.extra,
      requestId: req.requestId,
    });
};

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new AppError('NOT_FOUND', 404, `No route for ${req.method} ${req.path}`));
};
