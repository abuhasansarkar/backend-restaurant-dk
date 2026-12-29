import { eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  OUTBOX_BATCH_FAILURE_LIMIT,
  OUTBOX_CLAIM_SECONDS,
  OUTBOX_MAX_ATTEMPTS,
  relayOutboxBatch,
  type PublishFn,
} from '../../src/jobs/outbox-relay.job.js';
import { auditLogs } from '../../src/models/audit.js';
import { outbox, type OutboxRow } from '../../src/models/platform.js';
import { adminUsers, type AdminRole } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { enqueueEvent, outboxMetrics } from '../../src/services/outbox.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures } from '../helpers/order-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

/* F30 A: claim → publish outside the transaction (with a timeout) → mark; dead events and replay. */

let infra: TestInfra;
let app: Express;
let memberships: MembershipService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
  const access = createAccessService({ db: infra.deps.db, redis: infra.deps.redis });
  memberships = createMembershipService({ db: infra.deps.db, access });
});

afterAll(async () => {
  await infra?.stop();
});

beforeEach(async () => {
  await infra.deps.db.execute(sql`truncate table outbox restart identity`);
});

const fx = createOrderFixtures(() => ({ infra, app, memberships }), tokens);
const db = () => infra.deps.db;

async function events(list: [aggregateId: string, n: number][]) {
  for (const [aggregateId, n] of list) {
    await enqueueEvent(db(), {
      aggregate: 'restaurant_order',
      aggregateId,
      eventType: 'order.updated',
      payload: { n },
    });
  }
}

/** A clock `s` seconds ahead (past any backoff or claim). */
const ahead = (s: number) => () => new Date(Date.now() + s * 1000);

/** Runs the relay until a round publishes nothing. */
async function drain(publish: PublishFn, now = ahead(3600)) {
  let total = 0;
  for (let i = 0; i < 50; i++) {
    const r = await relayOutboxBatch(db(), publish, { now });
    total += r.published;
    if (r.claimed === 0) break;
  }
  return total;
}

describe('outbox relay · failures', () => {
  it('queue down: events pile up, the batch stops early, then everything drains in order', async () => {
    await events([
      ['a', 1],
      ['b', 1],
      ['c', 1],
      ['d', 1],
      ['a', 2],
      ['b', 2],
    ]);
    let calls = 0;
    const down: PublishFn = async () => {
      calls++;
      throw new Error('ECONNREFUSED redis');
    };
    // Slightly ahead: the events were written in this very millisecond, by the database's clock.
    const r = await relayOutboxBatch(db(), down, { now: ahead(0.1) });
    // Heads of a, b, c, d are due; after 3 failures the rest is released untouched.
    expect(r).toMatchObject({ claimed: 4, published: 0, failed: OUTBOX_BATCH_FAILURE_LIMIT });
    expect(calls).toBe(OUTBOX_BATCH_FAILURE_LIMIT);
    const rows = await db().select().from(outbox).orderBy(outbox.id);
    expect(rows.every((e) => e.status === 'pending' && e.claimedUntil === null)).toBe(true);
    expect(rows.filter((e) => e.attempts === 1).every((e) => e.nextAttemptAt > new Date())).toBe(
      true,
    );
    expect(await outboxMetrics(db())).toMatchObject({ deadCount: 0, publishFailures1m: 3 });

    const seen: string[] = [];
    const up: PublishFn = async (e) => {
      seen.push(`${e.aggregateId}${e.payload.n as number}`);
    };
    expect(await drain(up)).toBe(6);
    // Per aggregate, in order (a1 before a2, b1 before b2).
    expect(seen.indexOf('a1')).toBeLessThan(seen.indexOf('a2'));
    expect(seen.indexOf('b1')).toBeLessThan(seen.indexOf('b2'));
    expect(new Set(seen).size).toBe(6);
    expect(await outboxMetrics(db(), ahead(3600)())).toMatchObject({ oldestPendingAgeS: 0 });
  });

  it('a poison event: other aggregates continue, its own waits; at the limit it is dead', async () => {
    await events([
      ['poison', 1],
      ['poison', 2],
      ['fine', 1],
      ['fine', 2],
    ]);
    const seen: string[] = [];
    const publish: PublishFn = async (e) => {
      if (e.aggregateId === 'poison') throw new Error('cannot serialise');
      seen.push(`${e.aggregateId}${e.payload.n as number}`);
    };
    // The poison head fails; "fine" goes through in order.
    await drain(publish);
    expect(seen).toEqual(['fine1', 'fine2']);
    const [head] = await db().select().from(outbox).where(eq(outbox.id, 1));
    // One attempt so far: it now waits for its backoff, while "fine" went on.
    expect(head!.attempts).toBe(1);
    expect(head!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 3600_000);

    // The last attempt makes it dead; the next event of its aggregate still waits.
    await db()
      .update(outbox)
      .set({ attempts: OUTBOX_MAX_ATTEMPTS - 1, nextAttemptAt: new Date(0) })
      .where(eq(outbox.id, 1));
    const r = await relayOutboxBatch(db(), publish, { now: ahead(3600) });
    expect(r).toMatchObject({ failed: 1, dead: 1 });
    const rows = await db().select().from(outbox).orderBy(outbox.id);
    expect(rows[0]).toMatchObject({ status: 'dead', attempts: OUTBOX_MAX_ATTEMPTS });
    expect(rows[0]!.deadAt).not.toBeNull();
    expect(rows[1]).toMatchObject({ status: 'pending', attempts: 0 });
    expect(await drain(async () => undefined)).toBe(0);
    expect((await outboxMetrics(db())).deadCount).toBe(1);
  });

  it('a relay that dies mid-batch: its claim expires and another relay publishes (at least once)', async () => {
    await events([['x', 1]]);
    // Relay A claimed the event, then died (the claim is in the future, nobody marks it).
    const claimedUntil = new Date(Date.now() + OUTBOX_CLAIM_SECONDS * 1000);
    await db().update(outbox).set({ claimedUntil }).where(eq(outbox.id, 1));
    const seen: number[] = [];
    const publish: PublishFn = async (e) => {
      seen.push(e.id);
    };
    expect((await relayOutboxBatch(db(), publish)).claimed).toBe(0);
    const afterClaim = () => new Date(claimedUntil.getTime() + 1000);
    expect((await relayOutboxBatch(db(), publish, { now: afterClaim })).published).toBe(1);
    expect(seen).toEqual([1]);
  });

  it('a publish that hangs times out, its signal aborts, and it counts as a failure', async () => {
    await events([['slow', 1]]);
    let aborted = false;
    const hang: PublishFn = (_e: OutboxRow, signal) =>
      new Promise<void>(() => {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
      });
    // PostgreSQL defaultNow() has microsecond precision and the test host uses
    // millisecond Date values. Make the row eligible before testing the real timeout.
    const [pending] = await db().select({ due: outbox.nextAttemptAt }).from(outbox);
    const now = () => new Date(pending!.due.getTime() + 1);
    const r = await relayOutboxBatch(db(), hang, { timeoutMs: 50, now });
    expect(r).toMatchObject({ claimed: 1, published: 0, failed: 1 });
    expect(aborted).toBe(true);
    const [row] = await db().select().from(outbox);
    expect(row!.lastError).toContain('timed out');
    expect(row!.status).toBe('pending');
  });
});

describe('outbox · admin', () => {
  async function admin(role: AdminRole) {
    const u = await fx.user(`outbox-${role}`);
    await db().insert(adminUsers).values({ userId: u.id, role, totpSecretEnc: 'test' });
    const bearer = `Bearer ${await tokens.signAccess({
      userId: u.id,
      sessionId: uuidv7(),
      mfa: true,
      adminRole: role,
    })}`;
    return {
      id: u.id,
      call: (method: 'get' | 'post', path: string, body?: object) => {
        const r = request(app)[method](`/api/v1/admin${path}`).set('Authorization', bearer);
        return body ? r.send(body) : r;
      },
    };
  }

  it('lists dead events and replays one with a reason (super, audited); metrics show them', async () => {
    const superA = await admin('super');
    const support = await admin('support');
    await events([
      ['z', 1],
      ['z', 2],
    ]);
    await db()
      .update(outbox)
      .set({
        status: 'dead',
        deadAt: new Date(),
        attempts: OUTBOX_MAX_ATTEMPTS,
        lastError: 'boom',
      })
      .where(eq(outbox.id, 1));

    expect((await support.call('get', '/outbox')).status).toBe(403);
    const list = await superA.call('get', '/outbox');
    expect(list.status).toBe(200);
    expect(list.headers['cache-control']).toBe('private, no-store');
    expect(list.body.items.map((e: { id: number }) => e.id)).toEqual([1]);
    expect(list.body.items[0]).toMatchObject({ status: 'dead', lastError: 'boom', attempts: 10 });
    const pending = await superA.call('get', '/outbox?status=pending&limit=1');
    expect(pending.body).toMatchObject({ items: [{ id: 2 }], nextBefore: null });
    expect((await superA.call('get', '/outbox?status=lost')).status).toBe(400);

    const live = await superA.call('get', '/metrics/live');
    expect(live.body.outbox).toMatchObject({ deadCount: 1 });

    expect((await superA.call('post', '/outbox/1/replay', {})).status).toBe(400);
    const replayed = await superA.call('post', '/outbox/1/replay', {
      reason: 'Serializer fixed in 1.4.2',
    });
    expect(replayed.status, JSON.stringify(replayed.body)).toBe(200);
    expect(replayed.body).toMatchObject({ status: 'pending', attempts: 0, deadAt: null });
    expect(
      (await superA.call('post', '/outbox/1/replay', { reason: 'Again please' })).body.code,
    ).toBe('OUTBOX_NOT_DEAD');
    expect(
      (await superA.call('post', '/outbox/999/replay', { reason: 'Missing one' })).status,
    ).toBe(404);
    const [entry] = await db()
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'outbox.replayed'));
    expect(entry).toMatchObject({ entityId: '1', reason: 'Serializer fixed in 1.4.2' });

    // Back in line: both events of the aggregate go out, in order.
    const seen: number[] = [];
    await drain(async (e) => {
      seen.push(e.payload.n as number);
    });
    expect(seen).toEqual([1, 2]);
  });
});
