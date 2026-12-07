import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IDEMPOTENCY_LEASE_SECONDS } from '../../src/config/checkout.js';
import { paymentTransactions, refunds } from '../../src/models/delivery.js';
import { checkouts, orderStatusHistory } from '../../src/models/orders.js';
import { idempotencyKeys } from '../../src/models/platform.js';
import { createAccessService } from '../../src/services/access.service.js';
import { createIdempotencyService } from '../../src/services/idempotency.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { enqueueEvent } from '../../src/services/outbox.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures } from '../helpers/order-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

/*
 * F30 B: a crash after the business commit and before the response is stored. The fault hook
 * throws at exactly that point (the request answers 500); the retry with the same key must get
 * the same answer as a replay, and the work must not run twice.
 */

let infra: TestInfra;
let app: Express;
let memberships: MembershipService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);
/** The route prefix to "crash" on once (null = no fault). */
let crashOn: string | null = null;

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp(
    {},
    {
      faults: {
        afterCommit: (route) => {
          if (crashOn && route.startsWith(crashOn)) {
            crashOn = null;
            throw new Error('simulated crash after commit');
          }
        },
      },
    },
  );
  const access = createAccessService({ db: infra.deps.db, redis: infra.deps.redis });
  memberships = createMembershipService({ db: infra.deps.db, access });
});

afterAll(async () => {
  await infra?.stop();
});

beforeEach(() => {
  crashOn = null;
});

const fx = createOrderFixtures(() => ({ infra, app, memberships }), tokens);
const db = () => infra.deps.db;
const key = () => `crash-${uuidv7()}`;

describe('idempotency · crash after commit', () => {
  it('checkout: the retry returns the placed checkout (201, replayed), never a second one', async () => {
    const s = await fx.shop('Crash Checkout');
    const c = await fx.customer();
    await c.call('get', '/cart');
    expect((await c.call('post', '/cart/items', { itemId: s.dish.id })).status).toBe(201);
    const body = {
      groups: [{ restaurantId: s.id, fulfilment: 'pickup', paymentMethod: 'pay_at_pickup' }],
    };
    const k = key();
    crashOn = 'POST /checkouts';
    const first = await c.call('post', '/checkouts', body, { 'Idempotency-Key': k });
    expect(first.status).toBe(500);

    const retry = await c.call('post', '/checkouts', body, { 'Idempotency-Key': k });
    expect(retry.status, JSON.stringify(retry.body)).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    const placed = await db().select().from(checkouts).where(eq(checkouts.idempotencyKey, k));
    expect(placed).toHaveLength(1);
    expect(retry.body.id).toBe(placed[0]!.id);

    // A third try is a plain stored replay; a different body with the key is still refused.
    const again = await c.call('post', '/checkouts', body, { 'Idempotency-Key': k });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(retry.body);
    const other = await c.call(
      'post',
      '/checkouts',
      { groups: [{ ...body.groups[0], note: 'different' }] },
      { 'Idempotency-Key': k },
    );
    expect(other.status).toBe(422);
  });

  it('order action: accept is answered from the order, and recorded once', async () => {
    const s = await fx.shop('Crash Accept');
    const o = await fx.placeOrder(s, await fx.customer(), 'pickup');
    const k = key();
    const accept = () =>
      s
        .api('post', `/${o.id}/accept`, 'manager', { prepMinutes: 10, version: 1 })
        .set('Idempotency-Key', k);
    crashOn = 'order.accept';
    expect((await accept()).status).toBe(500);
    const retry = await accept();
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.status).toBe('accepted');
    const history = await db()
      .select()
      .from(orderStatusHistory)
      .where(
        and(
          eq(orderStatusHistory.restaurantOrderId, o.id),
          eq(orderStatusHistory.toStatus, 'accepted'),
        ),
      );
    expect(history).toHaveLength(1);
  });

  it('payment actions: mark-paid and a refund are recorded once', async () => {
    const s = await fx.shop('Crash Pay');
    const o = await fx.placeOrder(s, await fx.customer(), 'pickup');
    expect(
      (await s.api('post', `/${o.id}/accept`, 'manager', { prepMinutes: 10, version: 1 })).status,
    ).toBe(200);
    const { amountDueOre } = await fx.paymentOf(o.id);

    const paidKey = key();
    const markPaid = () =>
      s
        .api('post', `/${o.id}/mark-paid`, 'cashier', { method: 'cash', amountOre: amountDueOre })
        .set('Idempotency-Key', paidKey);
    crashOn = 'payment.markPaid';
    expect((await markPaid()).status).toBe(500);
    const paid = await markPaid();
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.headers['idempotent-replayed']).toBe('true');
    const payment = await fx.paymentOf(o.id);
    expect(payment.status).toBe('paid');
    const collections = await db()
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.paymentId, payment.id));
    expect(collections.filter((t) => t.type === 'cash_collection')).toHaveLength(1);

    const refundKey = key();
    const refund = () =>
      s
        .api('post', `/${o.id}/refunds`, 'manager', { amountOre: 1000, reason: 'Cold food today' })
        .set('Idempotency-Key', refundKey);
    crashOn = 'payment.refund';
    expect((await refund()).status).toBe(500);
    const retry = await refund();
    expect(retry.status, JSON.stringify(retry.body)).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    const rows = await db().select().from(refunds).where(eq(refunds.restaurantOrderId, o.id));
    expect(rows).toHaveLength(1);
    expect(retry.body.refund.id).toBe(rows[0]!.id);
    expect((await fx.paymentOf(o.id)).amountRefundedOre).toBe(1000);
  });

  it('delivery step: the retry answers with the task as it is now', async () => {
    const s = await fx.shop('Crash Drive');
    const { o } = await fx.acceptedDelivery(s, { ready: true });
    const a = await fx.assign(s, o.id, s.staff.driver.id);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    const taskId = a.body.assignment.id as string;
    const d = fx.driverApi(s.staff.driver.bearer);
    const k = key();
    crashOn = 'delivery.accept';
    expect(
      (await d('post', `/tasks/${taskId}/accept`, undefined, { 'Idempotency-Key': k })).status,
    ).toBe(500);
    const retry = await d('post', `/tasks/${taskId}/accept`, undefined, { 'Idempotency-Key': k });
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.status).toBe('accepted');
  });
});

describe('idempotency · records', () => {
  const svc = () => createIdempotencyService({ db: db() });
  const input = (k: string) => ({ scope: 'u:test', key: k, route: 'test.op', requestHash: 'h1' });

  it('the business transaction stamps the record; an error after it keeps the record', async () => {
    const k = key();
    await expect(
      svc().run(input(k), async () => {
        await db().transaction((tx) =>
          enqueueEvent(tx, {
            aggregate: 'test',
            aggregateId: k,
            eventType: 'test.done',
            payload: {},
          }),
        );
        throw new Error('view failed after the commit');
      }),
    ).rejects.toThrow('view failed');
    const [row] = await db().select().from(idempotencyKeys).where(eq(idempotencyKeys.key, k));
    expect(row).toMatchObject({ status: 'in_progress', committedRef: `test:${k}` });
    expect(row!.committedAt).not.toBeNull();

    // Without a way to rebuild the answer the retry waits (409) rather than run the work again.
    let ran = 0;
    const work = async () => {
      ran++;
      return { status: 200, body: { ok: true } };
    };
    await expect(svc().run(input(k), work)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_IN_PROGRESS',
    });
    const recovered = await svc().run(input(k), work, {
      recover: async (r) => ({ status: 200, body: { rebuiltFrom: r.committedRef } }),
    });
    expect(recovered).toEqual({ status: 200, body: { rebuiltFrom: `test:${k}` }, replayed: true });
    expect(ran).toBe(0);
  });

  it('a rolled-back transaction leaves no stamp, and the failure frees the key', async () => {
    const k = key();
    await expect(
      svc().run(input(k), () =>
        db().transaction(async (tx) => {
          await enqueueEvent(tx, {
            aggregate: 'test',
            aggregateId: k,
            eventType: 't',
            payload: {},
          });
          throw new Error('business rule failed');
        }),
      ),
    ).rejects.toThrow('business rule failed');
    expect(await db().select().from(idempotencyKeys).where(eq(idempotencyKeys.key, k))).toEqual([]);
  });

  it('an unfinished record that never committed is taken over after its lease', async () => {
    const k = key();
    const now = new Date();
    await db()
      .insert(idempotencyKeys)
      .values({
        ...input(k),
        expiresAt: new Date(now.getTime() + 3600_000),
        createdAt: new Date(now.getTime() - 10_000),
      });
    const work = async () => ({ status: 201, body: { n: 1 } });
    await expect(svc().run(input(k), work)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_IN_PROGRESS',
    });
    const later = new Date(now.getTime() + IDEMPOTENCY_LEASE_SECONDS * 1000);
    expect(await svc().run(input(k), work, {}, later)).toEqual({
      status: 201,
      body: { n: 1 },
      replayed: false,
    });
  });
});
