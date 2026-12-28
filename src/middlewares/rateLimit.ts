import type { Request, RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import { RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';
import { logger } from '../config/logger.js';
import { Errors } from '../utils/errors.js';

export interface RateLimitOptions {
  keyPrefix: string;
  points: number;
  durationSeconds: number;
  /** Defaults to the client IP (requires a correct `trust proxy` setting behind a load balancer). */
  key?: (req: Request) => string;
  /**
   * When Redis is unavailable: true lets requests through (general traffic), false rejects them
   * (use for sensitive endpoints such as OTP or login).
   */
  failOpen?: boolean;
}

export function rateLimit(redis: Redis, options: RateLimitOptions): RequestHandler {
  const limiter = new RateLimiterRedis({
    storeClient: redis,
    keyPrefix: `rl:${options.keyPrefix}`,
    points: options.points,
    duration: options.durationSeconds,
    rejectIfRedisNotReady: true,
  });
  const keyOf = options.key ?? ((req: Request) => req.ip ?? 'unknown');
  const failOpen = options.failOpen ?? true;

  return async (req, res, next) => {
    try {
      const result = await limiter.consume(keyOf(req));
      res.setHeader('RateLimit-Limit', String(options.points));
      res.setHeader('RateLimit-Remaining', String(result.remainingPoints));
      next();
    } catch (err) {
      if (err instanceof RateLimiterRes) {
        const retryAfter = Math.max(1, Math.ceil(err.msBeforeNext / 1000));
        res.setHeader('Retry-After', String(retryAfter));
        next(Errors.rateLimited(retryAfter));
        return;
      }
      logger.warn({ err, limiter: options.keyPrefix }, 'Rate limiter store unavailable');
      if (failOpen) next();
      else next(Errors.serviceUnavailable());
    }
  };
}
