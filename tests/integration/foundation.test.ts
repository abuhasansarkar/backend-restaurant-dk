import { sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool } from '../../src/config/db.js';
import { runMigrations } from '../../src/db/migrate.js';
import { relayOutboxBatch } from '../../src/jobs/outbox-relay.job.js';
import { outbox, type OutboxRow } from '../../src/models/platform.js';
import { enqueueEvent } from '../../src/services/outbox.service.js';
import { startTestInfra, type TestInfra } from '../helpers/test-app.js';

let infra: TestInfra;

beforeAll(async () => {
  infra = await startTestInfra();
});

afterAll(async () => {
  await infra?.stop();
});

describe('database foundation', () => {
  it('has PostGIS, citext and pg_trgm enabled', async () => {
    const result = await infra.deps.pool.query<{ extname: string }>(
      `select extname from pg_extension where extname in ('postgis','citext','pg_trgm','pgcrypto') order by extname`,
    );
    expect(result.rows.map((r) => r.extname)).toEqual(['citext', 'pg_trgm', 'pgcrypto', 'postgis']);

    const geo = await infra.deps.pool.query<{ covers: boolean }>(
      `select ST_Covers(ST_Buffer(ST_MakePoint(10.2039, 56.1629)::geography, 1000), ST_MakePoint(10.2100, 56.1629)::geography) as covers`,
    );
    expect(geo.rows[0]?.covers).toBe(true);
  });

  it('created the platform tables', async () => {
    const result = await infra.deps.pool.query<{ table_name: string }>(
      `select table_name from information_schema.tables where table_schema = 'public' and table_name in ('outbox','idempotency_keys','app_settings','feature_flags') order by table_name`,
    );
    expect(result.rows.map((r) => r.table_name)).toEqual([
      'app_settings',
      'feature_flags',
      'idempotency_keys',
      'outbox',
    ]);
  });
});

describe('health endpoints', () => {
  it('GET /health/live → 200', async () => {
    const res = await request(infra.makeApp()).get('/health/live');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('GET /health/ready → 200 when database and Redis are up', async () => {
    const res = await request(infra.makeApp()).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'ok',
      checks: { database: 'up', migrations: 'up', redis: 'up' },
    });
  });

  it('GET /health/ready → 503 when the database has no tables or misses a migration', async () => {
    const ready = async (pool: TestInfra['deps']['pool']) =>
      request(infra.makeApp({}, { pool })).get('/health/ready');
    const notMigrated = {
      status: 'degraded',
      checks: { database: 'up', migrations: 'down', redis: 'up' },
    };

    await infra.deps.pool.query('create database empty_db');
    const url = new URL(infra.pgContainer.getConnectionUri());
    url.pathname = '/empty_db';
    const empty = createPool(url.href, 2);
    try {
      const res = await ready(empty);
      expect(res.status).toBe(503);
      expect(res.body).toEqual(notMigrated);

      await runMigrations(createDb(empty));
      expect((await ready(empty)).status).toBe(200);
      await empty.query(
        'delete from drizzle.__drizzle_migrations where created_at = (select max(created_at) from drizzle.__drizzle_migrations)',
      );
      expect((await ready(empty)).body).toEqual(notMigrated);
    } finally {
      await empty.end();
    }
  });

  it('sets security headers and no x-powered-by', async () => {
    const res = await request(infra.makeApp()).get('/health/live');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeDefined();
  });

  it('allows only configured CORS origins', async () => {
    const app = infra.makeApp();
    const allowed = await request(app).get('/health/live').set('Origin', 'http://localhost:3000');
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    const denied = await request(app).get('/health/live').set('Origin', 'https://evil.example');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('API docs', () => {
  it('serves an OpenAPI 3.1 document when enabled', async () => {
    const res = await request(infra.makeApp()).get('/api/v1/openapi.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.1.0');
    expect(Object.keys(res.body.paths)).toEqual(
      expect.arrayContaining(['/health/live', '/health/ready']),
    );
    expect(res.body.components.schemas.Problem).toBeDefined();
  });

  it('does not expose docs when disabled', async () => {
    const res = await request(infra.makeApp({ apiDocsEnabled: false })).get('/api/v1/openapi.json');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });
});

describe('global API rate limit', () => {
  it('returns 429 RATE_LIMITED with Retry-After after the limit', async () => {
    await infra.deps.redis.flushall();
    const app = infra.makeApp({ rateLimit: { points: 3, durationSeconds: 60 } });
    for (let i = 0; i < 3; i++) {
      expect((await request(app).get('/api/v1/openapi.json')).status).toBe(200);
    }
    const limited = await request(app).get('/api/v1/openapi.json');
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('outbox relay', () => {
  // An event is due from the database's now() (microseconds, its own clock). Relaying in the very
  // same millisecond may find it "not due yet"; the worker would take it on its next round.
  const now = () => new Date(Date.now() + 100);
  beforeEach(async () => {
    await infra.deps.db.execute(sql`truncate table outbox restart identity`);
  });

  it('publishes events in order and marks them published exactly once', async () => {
    const { db } = infra.deps;
    await db.transaction(async (tx) => {
      for (const n of [1, 2, 3]) {
        await enqueueEvent(tx, {
          aggregate: 'restaurant_order',
          aggregateId: `order-${n}`,
          eventType: 'order.placed',
          payload: { n },
        });
      }
    });

    const seen: number[] = [];
    const publish = async (e: OutboxRow) => {
      seen.push(e.payload.n as number);
    };
    expect((await relayOutboxBatch(db, publish, { now })).published).toBe(3);
    expect((await relayOutboxBatch(db, publish, { now })).published).toBe(0);
    expect(seen).toEqual([1, 2, 3]);

    const rows = await db.select().from(outbox);
    expect(
      rows.every((r) => r.status === 'published' && r.publishedAt !== null && r.attempts === 1),
    ).toBe(true);
  });

  // F30 A: a failure now waits for its backoff, and only its own aggregate waits behind it.
  it('a failed event holds back its own aggregate, then retries after the backoff', async () => {
    const { db } = infra.deps;
    for (const n of [1, 2]) {
      await enqueueEvent(db, {
        aggregate: 'restaurant_order',
        aggregateId: 'order-x',
        eventType: 'order.updated',
        payload: { n },
      });
    }

    let fail = true;
    const seen: number[] = [];
    const publish = async (e: OutboxRow) => {
      if (fail) throw new Error('queue down');
      seen.push(e.payload.n as number);
    };

    expect((await relayOutboxBatch(db, publish, { now })).published).toBe(0);
    const [first] = await db.select().from(outbox).orderBy(outbox.id);
    expect(first?.attempts).toBe(1);
    expect(first?.lastError).toContain('queue down');

    fail = false;
    // Still in its backoff (2 s ± 20 %), and event 2 waits behind it.
    expect((await relayOutboxBatch(db, publish, { now })).published).toBe(0);
    const later = () => new Date(Date.now() + 60_000);
    expect((await relayOutboxBatch(db, publish, { now: later })).published).toBe(1);
    expect((await relayOutboxBatch(db, publish, { now: later })).published).toBe(1);
    expect(seen).toEqual([1, 2]);
  });

  it('is safe with concurrent relays (no double publishing)', async () => {
    const { db } = infra.deps;
    for (let n = 0; n < 50; n++) {
      await enqueueEvent(db, {
        aggregate: 'restaurant_order',
        aggregateId: `o-${n}`,
        eventType: 'order.placed',
        payload: { n },
      });
    }
    const seen: number[] = [];
    const publish = async (e: OutboxRow) => {
      await new Promise((r) => setTimeout(r, 1));
      seen.push(e.payload.n as number);
    };
    const results = await Promise.all([
      relayOutboxBatch(db, publish, { limit: 30, now }),
      relayOutboxBatch(db, publish, { limit: 30, now }),
      relayOutboxBatch(db, publish, { limit: 30, now }),
    ]);
    // Drain anything left
    while ((await relayOutboxBatch(db, publish, { now })).published > 0) {
      /* keep draining */
    }
    expect(results.reduce((a, b) => a + b.published, 0)).toBeLessThanOrEqual(50);
    expect(seen).toHaveLength(50);
    expect(new Set(seen).size).toBe(50);
  });
});
