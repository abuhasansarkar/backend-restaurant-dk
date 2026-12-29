import { Writable } from 'node:stream';
import express from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  OUTBOX_MAX_BACKOFF_MS,
  outboxBackoffMs,
  publishWithTimeout,
} from '../../src/jobs/outbox-relay.job.js';
import { originAllowed } from '../../src/realtime/socket.js';
import { httpLogger, redactUrl } from '../../src/middlewares/httpLogger.js';
import type { OutboxRow } from '../../src/models/platform.js';
import { outboxAlerts } from '../../src/services/outbox.service.js';
import { outboxListQuery, outboxParams } from '../../src/validators/admin.validators.js';

describe('F30 A · outbox backoff and alerts', () => {
  it('2^attempts seconds ± 20 %, capped at 15 minutes', () => {
    expect(outboxBackoffMs(1, () => 0.5)).toBe(2000);
    expect(outboxBackoffMs(1, () => 0)).toBe(1600);
    expect(outboxBackoffMs(1, () => 1)).toBe(2400);
    expect(outboxBackoffMs(5, () => 0.5)).toBe(32_000);
    expect(outboxBackoffMs(30, () => 0.5)).toBe(OUTBOX_MAX_BACKOFF_MS);
    expect(outboxBackoffMs(30, () => 1)).toBe(OUTBOX_MAX_BACKOFF_MS * 1.2);
  });

  it('a publish past its timeout rejects and aborts; a quick one passes', async () => {
    const event = { id: 1 } as OutboxRow;
    let aborted = false;
    await expect(
      publishWithTimeout(
        (_e, signal) => new Promise(() => signal.addEventListener('abort', () => (aborted = true))),
        event,
        20,
      ),
    ).rejects.toThrow('timed out after 20 ms');
    expect(aborted).toBe(true);
    await expect(publishWithTimeout(async () => undefined, event, 20)).resolves.toBeUndefined();
  });

  it('alerts: pending older than a minute, any dead event', () => {
    expect(outboxAlerts({ oldestPendingAgeS: 60, deadCount: 0, publishFailures1m: 9 })).toEqual([]);
    expect(outboxAlerts({ oldestPendingAgeS: 61, deadCount: 1, publishFailures1m: 0 })).toEqual([
      'outbox_backlog',
      'outbox_dead',
    ]);
  });

  it('the admin list query is strict', () => {
    expect(outboxListQuery.parse({})).toEqual({ status: 'dead', limit: 50 });
    expect(outboxListQuery.safeParse({ status: 'lost' }).success).toBe(false);
    expect(outboxListQuery.safeParse({ limit: '101' }).success).toBe(false);
    expect(outboxListQuery.safeParse({ extra: '1' }).success).toBe(false);
    expect(outboxParams.safeParse({ id: '0' }).success).toBe(false);
    expect(outboxParams.parse({ id: '42' })).toEqual({ id: 42 });
  });
});

describe('F30 C · HTTP log redaction', () => {
  it('admin URLs lose the whole query; elsewhere personal keys are blanked', () => {
    expect(redactUrl('/api/v1/admin/search?q=%2B4561234567')).toBe(
      '/api/v1/admin/search?[redacted]',
    );
    expect(redactUrl('/api/v1/admin/customers?email=a%40b.dk&limit=10')).toBe(
      '/api/v1/admin/customers?[redacted]',
    );
    expect(redactUrl('/api/v1/admin/metrics/live')).toBe('/api/v1/admin/metrics/live');
    expect(redactUrl('/api/v1/auth/verify-email?token=abc123&lang=da')).toBe(
      '/api/v1/auth/verify-email?token=[redacted]&lang=da',
    );
    expect(redactUrl('/api/v1/x?Phone=4561234567&name=Ann&code=123456&page=2')).toBe(
      '/api/v1/x?Phone=[redacted]&name=[redacted]&code=[redacted]&page=2',
    );
    // Encoded key names are caught too; an undecodable key is blanked whole.
    expect(redactUrl('/api/v1/x?%65mail=a%40b.dk')).toBe('/api/v1/x?%65mail=[redacted]');
    expect(redactUrl('/api/v1/x?%E0%A4%A=1')).toBe('/api/v1/x?[redacted]');
    // Unchanged: no query, harmless keys.
    expect(redactUrl('/api/v1/cuisines?lang=en')).toBe('/api/v1/cuisines?lang=en');
  });

  it('the request log line carries the redacted URL only', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const logger = pino({ level: 'info' }, sink);
    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { requestId: string }).requestId = 'req-1';
      next();
    });
    app.use(httpLogger(logger));
    app.get(/.*/, (_req, res) => {
      res.json({ ok: true });
    });
    await request(app).get('/api/v1/admin/search?q=ann%40example.dk');
    await request(app).get('/api/v1/auth/reset?token=secret-token&lang=da');
    const text = lines.join('');
    expect(text).not.toContain('ann%40example.dk');
    expect(text).not.toContain('secret-token');
    const urls = lines.map((l) => (JSON.parse(l) as { req: { url: string } }).req.url);
    expect(urls).toEqual([
      '/api/v1/admin/search?[redacted]',
      '/api/v1/auth/reset?token=[redacted]&lang=da',
    ]);
  });
});

describe('live connection origin', () => {
  const sites = ['https://restaurant.example'];
  it.each([
    [undefined, 'api.example', true],
    ['https://restaurant.example', 'api.example', true],
    ['https://api.example', 'api.example', true],
    ['http://10.0.2.2:4000', '10.0.2.2:4000', true],
    ['http://10.0.2.2:3000', '10.0.2.2:4000', false],
    ['https://evil.example', 'api.example', false],
    ['https://api.example.evil.example', 'api.example', false],
    ['null', 'api.example', false],
    ['https://evil.example', undefined, false],
  ])('origin %s on host %s: %s', (origin, host, ok) => {
    expect(originAllowed(origin, host, sites)).toBe(ok);
  });
});
