import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

const VALID_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** Accepts a well-formed incoming `x-request-id` (from the load balancer / frontend) or creates one. */
export function requestId(): RequestHandler {
  return (req, res, next) => {
    const incoming = req.get('x-request-id');
    req.requestId = incoming && VALID_ID.test(incoming) ? incoming : randomUUID();
    req.valid = {};
    res.setHeader('x-request-id', req.requestId);
    next();
  };
}
