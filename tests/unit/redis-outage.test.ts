import express, { type ErrorRequestHandler } from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApiRedis } from '../../src/config/redis.js';
import { rateLimit } from '../../src/middlewares/rateLimit.js';
import type { AppError } from '../../src/utils/errors.js';

// Nothing listens on port 1: Redis is down.
const redis = createApiRedis('redis://127.0.0.1:1', 'outage-test');
afterAll(() => redis.disconnect());

const app = express();
const limit = { points: 5, durationSeconds: 60 };
app.get('/open', rateLimit(redis, { keyPrefix: 'open', ...limit }), (_req, res) => {
  res.json({ ok: true });
});
app.get(
  '/closed',
  rateLimit(redis, { keyPrefix: 'closed', ...limit, failOpen: false }),
  (_req, res) => {
    res.json({ ok: true });
  },
);
app.use(((err: AppError, _req, res, _next) => {
  res.status(err.status).json({ code: err.code });
}) satisfies ErrorRequestHandler);

describe('while Redis is down', () => {
  it('general traffic passes and sensitive endpoints answer 503, without waiting', async () => {
    const started = Date.now();
    expect((await request(app).get('/open')).status).toBe(200);
    expect((await request(app).get('/closed')).status).toBe(503);
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('cache commands fail at once, so callers can fall back', async () => {
    const started = Date.now();
    await expect(redis.get('x')).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
