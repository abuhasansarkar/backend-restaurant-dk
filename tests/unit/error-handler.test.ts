import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { errorHandler, notFoundHandler } from '../../src/middlewares/errorHandler.js';
import { requestId } from '../../src/middlewares/requestId.js';
import { validate } from '../../src/middlewares/validate.js';
import { AppError, getPgErrorCode } from '../../src/utils/errors.js';

function buildApp() {
  const app = express();
  app.use(requestId());
  app.use(express.json({ limit: '1kb' }));
  app.get('/app-error', () => {
    throw new AppError('ITEM_SOLD_OUT', 422, 'Item is sold out', { itemId: 'abc' });
  });
  app.get('/state-conflict', () => {
    throw new AppError('ORDER_NOT_READY', 409, 'Not ready', { status: 'accepted', version: 2 });
  });
  app.post(
    '/validated',
    validate({ body: z.object({ name: z.string().min(2), qty: z.number().int().positive() }) }),
    (req, res) => {
      res.json(req.valid.body);
    },
  );
  app.get('/unique', () => {
    throw Object.assign(new Error('dup'), { code: '23505' });
  });
  app.get('/wrapped-pg', () => {
    throw new Error('query failed', { cause: { code: '40P01' } });
  });
  app.get('/async-crash', async () => {
    await Promise.resolve();
    throw new Error('secret internal detail');
  });
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

describe('error handler', () => {
  const app = buildApp();

  it('maps AppError to problem details with code, detail, extras and request id', async () => {
    const res = await request(app).get('/app-error').set('x-request-id', 'test-request-123');
    expect(res.status).toBe(422);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(res.body).toMatchObject({
      status: 422,
      code: 'ITEM_SOLD_OUT',
      detail: 'Item is sold out',
      itemId: 'abc',
      requestId: 'test-request-123',
    });
  });

  it('keeps the HTTP status when the details carry a status of their own', async () => {
    const res = await request(app).get('/state-conflict');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ status: 409, currentStatus: 'accepted', version: 2 });
  });

  it('maps ZodError to 400 VALIDATION_FAILED with field paths', async () => {
    const res = await request(app).post('/validated').send({ name: 'a', qty: 0 });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.errors.map((e: { path: string }) => e.path).sort()).toEqual(['name', 'qty']);
  });

  it('passes parsed values through on success', async () => {
    const res = await request(app).post('/validated').send({ name: 'Pizza', qty: 2, extra: 'x' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: 'Pizza', qty: 2 });
  });

  it('maps malformed JSON and oversized bodies', async () => {
    const bad = await request(app)
      .post('/validated')
      .set('content-type', 'application/json')
      .send('{"name":');
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVALID_JSON');

    const big = await request(app)
      .post('/validated')
      .send({ name: 'x'.repeat(5000), qty: 1 });
    expect(big.status).toBe(413);
    expect(big.body.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('maps Postgres unique violations and deadlocks', async () => {
    expect((await request(app).get('/unique')).body.code).toBe('CONFLICT');
    const deadlock = await request(app).get('/wrapped-pg');
    expect(deadlock.status).toBe(503);
  });

  it('hides internal details for unexpected (async) errors', async () => {
    const res = await request(app).get('/async-crash');
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('INTERNAL');
    expect(JSON.stringify(res.body)).not.toContain('secret internal detail');
  });

  it('returns 404 problem for unknown routes and generates a request id', async () => {
    const res = await request(app).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('ignores malformed incoming request ids', async () => {
    const res = await request(app).get('/nope').set('x-request-id', 'bad id!');
    expect(res.headers['x-request-id']).not.toBe('bad id!');
  });
});

describe('getPgErrorCode', () => {
  it('reads direct and nested codes, ignores non-pg codes', () => {
    expect(getPgErrorCode({ code: '23505' })).toBe('23505');
    expect(getPgErrorCode({ cause: { code: '40001' } })).toBe('40001');
    expect(getPgErrorCode({ code: 'ECONNREFUSED' })).toBeUndefined();
    expect(getPgErrorCode(null)).toBeUndefined();
  });
});
