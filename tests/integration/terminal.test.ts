import { randomInt } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PAYMENT_EVENTS } from '../../src/config/payments.js';
import { handlePosEvent } from '../../src/jobs/handlers/pos-events.handler.js';
import {
  SANDBOX_SIGNATURE_HEADER,
  signSandboxPayload,
  TerminalProviders,
  type TerminalProvider,
} from '../../src/integrations/pos/terminal-provider.js';
import { auditLogs } from '../../src/models/audit.js';
import { posDevices } from '../../src/models/onboarding.js';
import { payments } from '../../src/models/orders.js';
import { paymentMatches, posCredentials, terminalTransactions } from '../../src/models/pos.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import {
  autoMatchRestaurant,
  createTerminalService,
  runTerminalImport,
} from '../../src/services/terminal.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures, type Shop } from '../helpers/order-fixtures.js';
import {
  startTestInfra,
  testConfig,
  TEST_POS_SECRET,
  type TestInfra,
} from '../helpers/test-app.js';

let infra: TestInfra;
let app: Express;
let memberships: MembershipService;
const tokens = createTokenService(testConfig().auth.accessTokenSecret);
const key = testConfig().auth.encryptionKey;

beforeAll(async () => {
  infra = await startTestInfra();
  app = infra.makeApp();
  const access = createAccessService({ db: infra.deps.db, redis: infra.deps.redis });
  memberships = createMembershipService({ db: infra.deps.db, access });
});

afterAll(async () => {
  await infra?.stop();
});

const fx = createOrderFixtures(() => ({ infra, app, memberships }), tokens);
type Role = 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver';
let seq = 0;

const as = (bearer: string) => (method: 'get' | 'post', path: string, body?: object) => {
  const r = request(app)[method](`/api/v1/merchant${path}`).set('Authorization', bearer);
  return body ? r.send(body) : r;
};
const queue = (s: Shop, role: Role = 'manager') => {
  const call = as(s.staff[role].bearer);
  return (method: 'get' | 'post', path = '', body?: object) =>
    call(method, `/restaurants/${s.id}/terminal-transactions${path}`, body);
};

async function device(
  s: Shop,
  over: Partial<typeof posDevices.$inferInsert> = {},
): Promise<typeof posDevices.$inferSelect> {
  const [d] = await infra.deps.db
    .insert(posDevices)
    .values({
      merchantId: s.merchantId,
      provider: 'default',
      serialNo: `SN-TEST-${Date.now()}-${seq++}`,
      invoiceNo: `INV-${seq}`,
      status: 'verified',
      matchResult: 'match',
      ...over,
    })
    .returning();
  return d!;
}

/** A shop with a connected terminal (via the API). */
async function connectedShop() {
  const s = await fx.shop();
  const d = await device(s);
  const terminalId = `TID-${randomInt(1e6, 9e6)}`;
  const res = await as(s.staff.owner.bearer)('post', `/pos-devices/${d.id}/connect`, {
    terminalId,
    restaurantId: s.id,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { s, device: d, terminalId };
}

function webhook(body: unknown, opts: { secret?: string; provider?: string; at?: Date } = {}) {
  const raw = JSON.stringify(body);
  return request(app)
    .post(`/api/v1/webhooks/pos/${opts.provider ?? 'default'}`)
    .set('Content-Type', 'application/json')
    .set(SANDBOX_SIGNATURE_HEADER, signSandboxPayload(opts.secret ?? TEST_POS_SECRET, raw, opts.at))
    .send(raw);
}

const terminalTx = (terminalId: string, over: Record<string, unknown> = {}) => ({
  id: `tx-${Date.now()}-${seq++}`,
  terminalId,
  amountOre: 10000,
  method: 'card',
  status: 'approved',
  occurredAt: new Date().toISOString(),
  maskedPan: '**** **** **** 4242',
  ...over,
});

/** A pickup order paid at the counter (by terminal unless `collections` say otherwise). */
async function paidPickup(s: Shop, body: object = { method: 'terminal', amountOre: 10000 }) {
  const c = await fx.customer();
  const o = await fx.placeOrder(s, c, 'pickup');
  expect(
    (await s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 })).status,
  ).toBe(200);
  await fx.markReady(s, o.id);
  const paid = await s.api('post', `/${o.id}/mark-paid`, 'cashier', body);
  expect(paid.status, JSON.stringify(paid.body)).toBe(200);
  const payment = await fx.paymentOf(o.id);
  const order = await fx.orderRow(o.id);
  return { orderId: o.id, orderNumber: order.orderNumber, paymentId: payment!.id };
}

const txRow = async (providerTxId: string) =>
  (
    await infra.deps.db
      .select()
      .from(terminalTransactions)
      .where(eq(terminalTransactions.providerTxId, providerTxId))
  )[0]!;
const matchOf = async (txId: string) =>
  (
    await infra.deps.db
      .select()
      .from(paymentMatches)
      .where(eq(paymentMatches.terminalTransactionId, txId))
  )[0];

describe('POS · connecting a terminal', () => {
  it('owner only, verified terminals of a supported provider, one terminal id per device', async () => {
    const s = await fx.shop();
    const d = await device(s);
    const owner = as(s.staff.owner.bearer);
    const path = `/pos-devices/${d.id}/connect`;

    expect((await as(s.staff.manager.bearer)('post', path, { terminalId: 'T-1' })).status).toBe(
      403,
    );
    const noRestaurant = await owner('post', path, { terminalId: 'T-1' });
    expect(noRestaurant.body.code).toBe('POS_DEVICE_NO_RESTAURANT');
    const pending = await device(s, { status: 'pending' });
    expect(
      (
        await owner('post', `/pos-devices/${pending.id}/connect`, {
          terminalId: 'T-1',
          restaurantId: s.id,
        })
      ).body.code,
    ).toBe('POS_DEVICE_NOT_VERIFIED');
    const nets = await device(s, { provider: 'nets' });
    expect(
      (
        await owner('post', `/pos-devices/${nets.id}/connect`, {
          terminalId: 'T-1',
          restaurantId: s.id,
        })
      ).body.code,
    ).toBe('POS_PROVIDER_UNSUPPORTED');
    const badKey = await owner('post', path, {
      terminalId: 'T-1',
      restaurantId: s.id,
      credentials: { apiKey: 'invalid' },
    });
    expect(badKey.status).toBe(400);
    expect(badKey.body.code).toBe('POS_CREDENTIALS_INVALID');

    const terminalId = `TID-${randomInt(1e6, 9e6)}`;
    const ok = await owner('post', path, {
      terminalId,
      restaurantId: s.id,
      credentials: { apiKey: 'very-secret-api-key' },
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ id: d.id, terminalId, connected: true, restaurantId: s.id });

    // Credentials are encrypted at rest and never in the audit log.
    const [cred] = await infra.deps.db
      .select()
      .from(posCredentials)
      .where(eq(posCredentials.merchantId, s.merchantId));
    expect(cred!.dataEnc).toBeTruthy();
    expect(cred!.dataEnc).not.toContain('very-secret-api-key');
    const audit = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.action, 'pos.connected'), eq(auditLogs.entityId, d.id)));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toContain('very-secret-api-key');

    // The same terminal id on another device: refused.
    const other = await device(s);
    expect(
      (await owner('post', `/pos-devices/${other.id}/connect`, { terminalId, restaurantId: s.id }))
        .body.code,
    ).toBe('TERMINAL_ID_TAKEN');
    // Another merchant's terminal: not found.
    const s2 = await fx.shop();
    expect(
      (
        await as(s2.staff.owner.bearer)('post', path, {
          terminalId: 'T-2',
          restaurantId: s2.id,
        })
      ).status,
    ).toBe(404);
    const list = await owner('get', '/pos-devices');
    expect(list.body.items.find((x: { id: string }) => x.id === d.id).connected).toBe(true);
  });
});

describe('POS · webhooks', () => {
  it('checks the signature, ignores unknown terminals, stores a transaction once', async () => {
    const { s, terminalId } = await connectedShop();
    const t = terminalTx(terminalId, { amountOre: 777 });

    expect((await webhook({ transactions: [t] }, { secret: 'wrong-secret-0000' })).status).toBe(
      401,
    );
    expect(
      (await webhook({ transactions: [t] }, { at: new Date(Date.now() - 10 * 60_000) })).status,
    ).toBe(401);
    expect((await webhook({ transactions: [t] }, { provider: 'nets' })).status).toBe(404);

    const first = await webhook({ transactions: [t, terminalTx('UNKNOWN-TERMINAL')] });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toEqual({ received: 2, stored: 1, updated: 0, ignored: 1, matched: 0 });
    const again = await webhook({ transactions: [t] });
    expect(again.body).toMatchObject({ stored: 0, updated: 0 });
    const rows = await infra.deps.db
      .select()
      .from(terminalTransactions)
      .where(eq(terminalTransactions.providerTxId, t.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      restaurantId: s.id,
      merchantId: s.merchantId,
      amountOre: 777,
      maskedPan: '•••• 4242',
      source: 'webhook',
    });
  });
});

describe('POS · automatic matching', () => {
  it('same amount within ±10 minutes of the recorded terminal payment (heuristic)', async () => {
    const { s, terminalId } = await connectedShop();
    const p = await paidPickup(s);
    const t = terminalTx(terminalId);
    const res = await webhook({ transactions: [t] });
    expect(res.body.matched).toBe(1);
    const m = await matchOf((await txRow(t.id)).id);
    expect(m).toMatchObject({ paymentId: p.paymentId, matchType: 'heuristic', matchedBy: null });

    const list = await queue(s)('get', '?matched=true');
    expect(list.status).toBe(200);
    expect(list.body.items[0]).toMatchObject({
      providerTxId: t.id,
      match: { orderId: p.orderId, orderNumber: p.orderNumber, type: 'heuristic' },
    });
    // The amount on the payment is untouched.
    const [pay] = await infra.deps.db.select().from(payments).where(eq(payments.id, p.paymentId));
    expect(pay!.amountPaidOre).toBe(10000);
  });

  it('too far in time: waits; the order number as reference matches exactly', async () => {
    const { s, terminalId } = await connectedShop();
    const p = await paidPickup(s);
    const late = terminalTx(terminalId, {
      occurredAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    });
    expect((await webhook({ transactions: [late] })).body.matched).toBe(0);
    const ref = terminalTx(terminalId, {
      occurredAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      reference: p.orderNumber,
    });
    // Paid 100 kr once: the earlier unmatched transaction must not take the amount first.
    await infra.deps.db
      .update(terminalTransactions)
      .set({ autoMatchDisabled: true })
      .where(eq(terminalTransactions.providerTxId, late.id));
    expect((await webhook({ transactions: [ref] })).body.matched).toBe(1);
    expect(await matchOf((await txRow(ref.id)).id)).toMatchObject({
      paymentId: p.paymentId,
      matchType: 'exact',
    });
  });

  it('the receipt reference staff typed matches exactly', async () => {
    const { s, terminalId } = await connectedShop();
    const p = await paidPickup(s, {
      method: 'terminal',
      amountOre: 10000,
      terminalRef: 'RCPT-555',
    });
    const t = terminalTx(terminalId, {
      reference: 'RCPT-555',
      occurredAt: new Date(Date.now() - 5 * 3_600_000).toISOString(),
    });
    expect((await webhook({ transactions: [t] })).body.matched).toBe(1);
    expect((await matchOf((await txRow(t.id)).id))!.matchType).toBe('exact');
    expect((await matchOf((await txRow(t.id)).id))!.paymentId).toBe(p.paymentId);
  });

  it('split terminal payments: two transactions confirm one payment', async () => {
    const { s, terminalId } = await connectedShop();
    const p = await paidPickup(s, {
      collections: [
        { method: 'terminal', amountOre: 6000 },
        { method: 'terminal', amountOre: 4000 },
      ],
    });
    const a = terminalTx(terminalId, { amountOre: 6000 });
    const b = terminalTx(terminalId, { amountOre: 4000 });
    expect((await webhook({ transactions: [a, b] })).body.matched).toBe(2);
    expect((await matchOf((await txRow(a.id)).id))!.paymentId).toBe(p.paymentId);
    expect((await matchOf((await txRow(b.id)).id))!.paymentId).toBe(p.paymentId);
  });

  it('runs after a terminal payment is recorded (payment.paid)', async () => {
    const { s, terminalId } = await connectedShop();
    // The transaction arrives first …
    const t = terminalTx(terminalId);
    expect((await webhook({ transactions: [t] })).body.matched).toBe(0);
    // … then staff record the payment; the event handler matches it.
    const p = await paidPickup(s);
    await handlePosEvent(
      {
        outboxId: 0,
        aggregate: 'payment',
        aggregateId: p.paymentId,
        eventType: PAYMENT_EVENTS.paid,
        payload: { restaurantId: s.id, method: 'terminal', paymentId: p.paymentId },
        occurredAt: new Date().toISOString(),
      },
      { db: infra.deps.db },
    );
    expect((await matchOf((await txRow(t.id)).id))!.paymentId).toBe(p.paymentId);
  });
});

describe('POS · the manual queue', () => {
  it('suggests, matches, refuses wrong matches, unmatches for good', async () => {
    const { s, terminalId } = await connectedShop();
    // Two orders of the same amount at the same time: ambiguous, so nothing is matched.
    const p1 = await paidPickup(s);
    const p2 = await paidPickup(s);
    const cash = await paidPickup(s, { method: 'cash', amountOre: 10000 });
    const t = terminalTx(terminalId);
    expect((await webhook({ transactions: [t] })).body.matched).toBe(0);

    const open = await queue(s)('get', '?matched=false');
    expect(open.status).toBe(200);
    const item = open.body.items.find((x: { providerTxId: string }) => x.providerTxId === t.id);
    expect(item.match).toBeNull();
    expect(item.suggestions.map((x: { orderId: string }) => x.orderId).sort()).toEqual(
      [p1.orderId, p2.orderId].sort(),
    );

    expect((await queue(s, 'cashier')('get')).status).toBe(403);
    expect(
      (await queue(s, 'cashier')('post', `/${item.id}/match`, { orderId: p1.orderId })).status,
    ).toBe(403);
    expect((await queue(s)('post', `/${item.id}/match`, {})).status).toBe(400);
    const notTerminal = await queue(s)('post', `/${item.id}/match`, { orderId: cash.orderId });
    expect(notTerminal.body.code).toBe('PAYMENT_NOT_TERMINAL');

    const matched = await queue(s)('post', `/${item.id}/match`, { orderId: p1.orderId });
    expect(matched.status, JSON.stringify(matched.body)).toBe(200);
    expect(matched.body.match).toMatchObject({
      paymentId: p1.paymentId,
      type: 'manual',
      matchedBy: s.staff.manager.id,
    });
    const twice = await queue(s)('post', `/${item.id}/match`, { orderId: p2.orderId });
    expect(twice.body.code).toBe('TERMINAL_TX_MATCHED');

    // A second 100 kr transaction for p1 would be more than its terminal payment.
    const extra = terminalTx(terminalId, {
      occurredAt: new Date(Date.now() - 6 * 3_600_000).toISOString(),
    });
    await webhook({ transactions: [extra] });
    const exceeds = await queue(s)('post', `/${(await txRow(extra.id)).id}/match`, {
      paymentId: p1.paymentId,
    });
    expect(exceeds.body).toMatchObject({ code: 'MATCH_EXCEEDS_TERMINAL_AMOUNT', openOre: 0 });

    const undone = await queue(s, 'owner')('post', `/${item.id}/unmatch`);
    expect(undone.status).toBe(200);
    expect(undone.body).toMatchObject({ match: null, autoMatch: false });
    expect((await queue(s)('post', `/${item.id}/unmatch`)).body.code).toBe(
      'TERMINAL_TX_NOT_MATCHED',
    );
    // The matcher leaves it alone now, even with only one candidate left.
    await infra.deps.db
      .update(terminalTransactions)
      .set({ restaurantId: s.id })
      .where(eq(terminalTransactions.id, item.id));
    await autoMatchRestaurant(infra.deps.db, s.id);
    expect(await matchOf(item.id)).toBeUndefined();
    const audit = await infra.deps.db
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(eq(auditLogs.entityId, item.id));
    expect(audit.map((a) => a.action).sort()).toEqual(['terminal.matched', 'terminal.unmatched']);

    // Another restaurant cannot see or match it.
    const other = await fx.shop();
    expect(
      (
        await as(other.staff.manager.bearer)(
          'post',
          `/restaurants/${other.id}/terminal-transactions/${item.id}/match`,
          { orderId: p1.orderId },
        )
      ).status,
    ).toBe(404);
  });

  it('F30: a manual match and its audit entry commit together', async () => {
    const { s, terminalId } = await connectedShop();
    // Ambiguous (two equal payments), so it waits in the manual queue.
    const p1 = await paidPickup(s);
    await paidPickup(s);
    const t = terminalTx(terminalId);
    expect((await webhook({ transactions: [t] })).body.matched).toBe(0);
    const row = await txRow(t.id);

    const service = createTerminalService({
      db: infra.deps.db,
      providers: infra.deps.pos,
      encryptionKey: key,
    });
    // An actor id that is not a uuid makes the audit insert fail inside the transaction.
    await expect(
      service.match(
        s.id,
        row.id,
        { orderId: p1.orderId },
        { actorUserId: 'not-a-uuid', actorRole: 'manager' },
      ),
    ).rejects.toThrow();
    expect(await matchOf(row.id)).toBeUndefined();

    const ok = await service.match(
      s.id,
      row.id,
      { orderId: p1.orderId },
      { actorUserId: s.staff.manager.id, actorRole: 'manager' },
    );
    expect(ok.matchRow.paymentId).toBe(p1.paymentId);
    expect(await matchOf(row.id)).toBeDefined();
  });

  it('refunds and declines', async () => {
    const { s, terminalId } = await connectedShop();
    const p = await paidPickup(s);
    const t = terminalTx(terminalId);
    expect((await webhook({ transactions: [t] })).body.matched).toBe(1);
    // Refunded on the terminal later: the transaction changes and the payment is flagged.
    const refunded = await webhook({ transactions: [{ ...t, status: 'refunded' }] });
    expect(refunded.body).toMatchObject({ stored: 0, updated: 1 });
    expect((await txRow(t.id)).status).toBe('refunded');
    const [pay] = await infra.deps.db.select().from(payments).where(eq(payments.id, p.paymentId));
    expect(pay!.needsReview).toBe(true);

    const declined = terminalTx(terminalId, { status: 'declined' });
    await webhook({ transactions: [declined] });
    const res = await queue(s)('post', `/${(await txRow(declined.id)).id}/match`, {
      orderId: p.orderId,
    });
    expect(res.body).toMatchObject({
      status: 409,
      code: 'TERMINAL_TX_NOT_MATCHABLE',
      currentStatus: 'declined',
    });
  });
});

describe('POS · import job', () => {
  it('imports from the cursor, stores once, matches, records failures per merchant', async () => {
    const { s, terminalId } = await connectedShop();
    const p = await paidPickup(s);
    const sandbox = infra.deps.posSandbox;
    sandbox.add({
      providerTxId: `imp-${Date.now()}`,
      terminalId,
      amountOre: 10000,
      currency: 'DKK',
      method: 'mobilepay',
      status: 'approved',
      occurredAt: new Date(),
    });
    const first = await runTerminalImport(infra.deps.db, infra.deps.pos, key);
    expect(first.stored).toBeGreaterThanOrEqual(1);
    expect(first.matched).toBeGreaterThanOrEqual(1);
    const [cred] = await infra.deps.db
      .select()
      .from(posCredentials)
      .where(eq(posCredentials.merchantId, s.merchantId));
    expect(cred!.importedUntil).not.toBeNull();
    expect(cred!.lastError).toBeNull();
    const list = await queue(s)('get', '?matched=true');
    expect(list.body.items[0]).toMatchObject({
      source: 'import',
      method: 'mobilepay',
      match: { paymentId: p.paymentId },
    });

    const second = await runTerminalImport(infra.deps.db, infra.deps.pos, key);
    expect(second.stored).toBe(0);

    const broken: TerminalProvider = {
      name: 'default',
      listTransactions: () => Promise.reject(new Error('vendor down')),
      verifyWebhook: () => null,
    };
    const failed = await runTerminalImport(infra.deps.db, new TerminalProviders([broken]), key);
    expect(failed.failed).toBeGreaterThanOrEqual(1);
    const [after] = await infra.deps.db
      .select()
      .from(posCredentials)
      .where(eq(posCredentials.merchantId, s.merchantId));
    expect(after!.lastError).toBe('vendor down');
  });
});
