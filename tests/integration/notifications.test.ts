import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleNotificationEvent } from '../../src/jobs/handlers/notification-events.handler.js';
import type { SmsMessage, SmsProvider } from '../../src/integrations/sms/sms-provider.js';
import { auditLogs } from '../../src/models/audit.js';
import { notifications, pushSubscriptions } from '../../src/models/notifications.js';
import { checkouts } from '../../src/models/orders.js';
import { outbox } from '../../src/models/platform.js';
import { users } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { createNotifier, pushKeyForUser } from '../../src/services/notification.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures, type Client, type Shop } from '../helpers/order-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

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

const fx = createOrderFixtures(() => ({ infra, app, memberships }), tokens);
const { shop, customer, client, placeOrder, orderRow, bearerFor, user, phone } = fx;

/** An SMS provider that can be told to fail (provider outage). */
class FlakySms implements SmsProvider {
  readonly name = 'flaky';
  readonly sent: SmsMessage[] = [];
  failing = false;
  async send(m: SmsMessage) {
    if (this.failing) throw new Error('provider down');
    this.sent.push(m);
  }
}

const legalFooter = ['Restaurant DK ApS', 'CVR 12345678', 'Testvej 1, 1000 København K'];
let sms: FlakySms;
let lastOutbox = 0;

const notifier = () =>
  createNotifier({
    db: infra.deps.db,
    mailer: infra.deps.mailer,
    sms,
    push: infra.deps.push,
    realtime: null,
    legalFooter,
  });

/** Runs every outbox event since the last call through the notification handler (inline). */
async function drain(times = 1) {
  const rows = await infra.deps.db
    .select()
    .from(outbox)
    .where(gt(outbox.id, lastOutbox))
    .orderBy(asc(outbox.id));
  const deps = { db: infra.deps.db, notifier: notifier(), appPublicUrl: 'https://app.test' };
  for (let i = 0; i < times; i++) {
    for (const e of rows) {
      await handleNotificationEvent(
        {
          outboxId: e.id,
          aggregate: e.aggregate,
          aggregateId: e.aggregateId,
          eventType: e.eventType,
          payload: e.payload,
          occurredAt: e.createdAt.toISOString(),
        },
        deps,
      );
    }
  }
  if (rows.length) lastOutbox = rows.at(-1)!.id;
  return rows;
}

const messagesFor = async (userIdOrNull: string | null, recipients: string[] = []) =>
  infra.deps.db
    .select()
    .from(notifications)
    .where(
      userIdOrNull
        ? eq(notifications.userId, userIdOrNull)
        : inArray(notifications.recipient, recipients),
    )
    .orderBy(asc(notifications.createdAt), asc(notifications.channel));

const summary = (rows: { templateKey: string; channel: string; status: string }[]) =>
  rows.map((r) => `${r.templateKey}:${r.channel}:${r.status}`).sort();

let endpointSeq = 0;
const subscription = () => ({
  endpoint: `https://push.example.test/send/${Date.now()}-${endpointSeq++}`,
  keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
});

async function subscribe(c: Client) {
  const res = await c.call('post', '/me/push-subscriptions', subscription());
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function verifiedCustomer(locale: 'da' | 'en' = 'da') {
  const c = await customer();
  await infra.deps.db
    .update(users)
    .set({ emailVerifiedAt: new Date(), locale })
    .where(eq(users.id, c.user.id));
  return c;
}

async function accept(s: Shop, orderId: string) {
  const res = await s.api('post', `/${orderId}/accept`, 'kitchen', { prepMinutes: 10, version: 1 });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

describe('notifications · customer journey', () => {
  beforeAll(async () => {
    sms = new FlakySms();
    await drain(); // skip events of earlier fixtures
  });

  it('checks the current browser keys and owner without moving a subscription', async () => {
    const a = await verifiedCustomer(),
      b = await verifiedCustomer();
    const input = subscription(),
      path = '/me/push-subscriptions';
    const saved = await a.call('post', path, input);
    expect(saved.status).toBe(201);
    const check = (who: Client, body = input) => who.call('post', path + '/status', body);
    expect((await check(b)).body).toEqual({ id: null });
    expect(
      (await check(a, { ...input, keys: { ...input.keys, auth: 'b'.repeat(22) } })).body,
    ).toEqual({ id: null });
    expect((await check(a)).body).toEqual({ id: saved.body.id });
    await b.call('post', path, input);
    expect((await check(a)).body).toEqual({ id: null });
    expect((await check(b)).body).toEqual({ id: saved.body.id });
  });

  it('pickup: confirmation, accepted (SMS without push), ready, receipt; a retry sends nothing twice', async () => {
    const s = await shop('Pizzeria Notif');
    const c = await verifiedCustomer();
    const mails = infra.deps.mailer.sent.length;
    const o = await placeOrder(s, c, 'pickup');
    await accept(s, o.id);
    await fx.markReady(s, o.id);
    const paid = await s.api('post', `/${o.id}/mark-paid`, 'cashier', {
      method: 'cash',
      amountOre: 12000,
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    await drain(2); // every event twice: the retry must not send again

    expect(summary(await messagesFor(c.user.id))).toEqual([
      'checkout.confirmation:email:sent',
      'checkout.confirmation:in_app:sent',
      'order.accepted:in_app:sent',
      'order.accepted:push:skipped', // no browser subscribed …
      'order.accepted:sms:sent', // … so the key event also goes by SMS
      'order.ready:in_app:sent',
      'order.ready:push:skipped',
      'order.ready:sms:sent',
      'order.receipt:email:sent',
      'order.receipt:in_app:sent',
    ]);

    const toCustomer = sms.sent.filter((m) => m.to === c.user.phoneE164);
    expect(toCustomer).toHaveLength(2);
    const { orderNumber } = await orderRow(o.id);
    expect(toCustomer[0]!.text).toMatch(
      new RegExp(
        `^Pizzeria Notif har accepteret din ordre ${orderNumber}\\. Forventet kl\\. \\d\\d:\\d\\d\\.`,
      ),
    );
    expect(toCustomer[1]!.text).toContain('klar til afhentning hos Pizzeria Notif');

    const mail = infra.deps.mailer.sent.slice(mails).filter((m) => m.to === c.user.email);
    expect(mail.map((m) => m.subject)).toEqual([
      'Tak for din bestilling',
      `Kvittering for ordre ${orderNumber}`,
    ]);
    expect(mail[0]!.text).toContain(`${orderNumber} · Pizzeria Notif · Afhentning · 100,00`);
    expect(mail[0]!.text).toContain('Du betaler ved afhentning.');
    expect(mail[0]!.text).toContain(`https://app.test/orders/${o.checkoutId}`);
    expect(mail[1]!.text).toContain('1 × Ret – 100,00');
    expect(mail[1]!.text).toContain('120,00'); // paid, incl. tip
    expect(mail[1]!.text).toContain('(kontant)');
    expect(mail[1]!.text).toContain('CVR 12345678'); // legal footer
    expect(mail[1]!.html).toContain('Testvej 1, 1000 København K');

    // Staff: a push for the new order to owner, manager, cashier, kitchen (not the driver).
    const staffRows = await infra.deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.templateKey, 'staff.order_placed'));
    const mine = staffRows.filter((r) =>
      [s.staff.owner, s.staff.manager, s.staff.cashier, s.staff.kitchen, s.staff.driver]
        .map((u) => pushKeyForUser(u.id))
        .includes(r.recipient),
    );
    expect(mine.map((r) => r.userId).sort()).toEqual(
      [s.staff.owner.id, s.staff.manager.id, s.staff.cashier.id, s.staff.kitchen.id].sort(),
    );
  });

  it('with push: accepted goes by push only; a gone browser is removed', async () => {
    const s = await shop('Push Kebab');
    const c = await verifiedCustomer('en');
    expect((await request(app).get('/api/v1/push/public-key')).body).toEqual({
      publicKey: 'test-public-key',
    });
    await subscribe(c);
    const goneId = await subscribe(c);
    const [gone] = await infra.deps.db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.id, goneId));
    infra.deps.push.goneEndpoints.add(gone!.endpoint);
    const pushes = infra.deps.push.sent.length;

    const o = await placeOrder(s, c, 'pickup');
    await accept(s, o.id);
    await drain();

    expect(summary(await messagesFor(c.user.id))).toEqual([
      'checkout.confirmation:email:sent',
      'checkout.confirmation:in_app:sent',
      'order.accepted:in_app:sent',
      'order.accepted:push:sent',
    ]);
    const { orderNumber } = await orderRow(o.id);
    const sentPush = infra.deps.push.sent
      .slice(pushes)
      .filter((p) => p.payload.title === 'Order accepted');
    expect(sentPush).toHaveLength(1);
    expect(sentPush[0]!.payload).toMatchObject({
      body: expect.stringContaining(`accepted order ${orderNumber}`),
      url: `/orders/${o.checkoutId}`,
    });
    expect(
      await infra.deps.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.id, goneId)),
    ).toEqual([]);
    expect(sms.sent.filter((m) => m.to === c.user.phoneE164)).toEqual([]);
  });

  it('in-app list (rendered, newest first), unread count, read by ids or all; owner only', async () => {
    const s = await shop('Bell Burger');
    const c = await verifiedCustomer();
    const o = await placeOrder(s, c, 'pickup');
    await accept(s, o.id);
    await drain();

    const list = await c.call('get', '/me/notifications');
    expect(list.status).toBe(200);
    expect(list.body.unread).toBe(2);
    expect(list.body.items.map((i: { type: string }) => i.type)).toEqual([
      'order.accepted',
      'checkout.confirmation',
    ]);
    expect(list.body.items[0]).toMatchObject({
      title: 'Ordre accepteret',
      body: expect.stringContaining('Bell Burger har accepteret ordre'),
      url: `/orders/${o.checkoutId}`,
      readAt: null,
    });

    // Someone else cannot mark them read.
    const other = await customer();
    const foreign = await other.call('post', '/me/notifications/read', {
      ids: [list.body.items[0].id],
    });
    expect(foreign.body).toEqual({ updated: 0, unread: 0 });

    const one = await c.call('post', '/me/notifications/read', { ids: [list.body.items[0].id] });
    expect(one.body).toEqual({ updated: 1, unread: 1 });
    const all = await c.call('post', '/me/notifications/read', { all: true });
    expect(all.body).toEqual({ updated: 1, unread: 0 });
    expect((await request(app).get('/api/v1/me/notifications')).status).toBe(401);
  });

  it('in-app list: the next page starts right after the last one, also within one microsecond', async () => {
    const c = await customer();
    // One statement: all rows share the same microsecond.
    const rows = await infra.deps.db
      .insert(notifications)
      .values(
        Array.from({ length: 35 }, (_, i) => ({
          eventKey: `test:paging-${i}`,
          userId: c.user.id,
          recipient: `user:${c.user.id}`,
          channel: 'in_app' as const,
          templateKey: 'order.accepted',
          locale: 'da' as const,
          payload: {},
          status: 'sent' as const,
          createdAt: sql`date_trunc('second', now()) + interval '123456 microseconds'`,
        })),
      )
      .returning({ id: notifications.id });
    const first = await c.call('get', '/me/notifications');
    expect(first.body.items).toHaveLength(30);
    const second = await c.call('get', `/me/notifications?cursor=${first.body.nextCursor}`);
    expect(second.body.nextCursor).toBeNull();
    const seen = [...first.body.items, ...second.body.items].map((n: { id: string }) => n.id);
    expect(seen.sort()).toEqual(rows.map((r) => r.id).sort());
  });

  it('guest: language from the checkout, SMS only (no email, no in-app); push by guest cookie', async () => {
    const s = await shop('Guest Sushi');
    const guestPhone = phone();
    const g = client({ guestPhone });
    await g.call('get', '/cart');
    expect((await g.call('post', '/cart/items', { itemId: s.dish.id })).status).toBe(201);
    const placed = await g.call(
      'post',
      '/checkouts',
      {
        contact: { name: 'Guest Person' },
        locale: 'en',
        groups: [{ restaurantId: s.id, fulfilment: 'pickup', paymentMethod: 'pay_at_pickup' }],
      },
      { 'Idempotency-Key': `notif-guest-${Date.now()}` },
    );
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const [checkout] = await infra.deps.db
      .select()
      .from(checkouts)
      .where(eq(checkouts.id, placed.body.id));
    expect(checkout!.locale).toBe('en');

    const subId = await subscribe(g);
    const [sub] = await infra.deps.db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.id, subId));
    expect(sub!.userId).toBeNull();
    expect(sub!.guestKey).toMatch(/^[0-9a-f]{64}$/);
    expect(sub!.guestKey).not.toContain(guestPhone.slice(1));

    const orderId = placed.body.orders[0].id as string;
    const rej = await s.api('post', `/${orderId}/reject`, 'manager', {
      reason: 'too_busy',
      version: 1,
    });
    expect(rej.status, JSON.stringify(rej.body)).toBe(200);
    await drain();

    const rows = await infra.deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.recipient, guestPhone));
    expect(summary(rows)).toEqual(['order.rejected:sms:sent']);
    expect(
      infra.deps.push.sent.some(
        (m) => m.target.endpoint === sub!.endpoint && m.payload.title === 'Order declined',
      ),
    ).toBe(true);
    const text = sms.sent.find((m) => m.to === guestPhone)!.text;
    expect(text).toMatch(
      /^Sorry, Guest Sushi could not take your order .+ \(too busy right now\)\./,
    );

    // The guest's own subscription can be removed with the guest cookie only.
    expect((await g.call('post', '/me/notifications/read', { all: true })).status).toBe(401);
    const del = await request(app)
      .delete(`/api/v1/me/push-subscriptions/${subId}`)
      .set('Authorization', await bearerFor((await user('stranger')).id));
    expect(del.status).toBe(404);
  });

  it('pushes one delivery confirmation after the order auto-completes', async () => {
    const s = await shop('Delivered Grill');
    const { o, c } = await fx.acceptedDelivery(s, { ready: true });
    await subscribe(c);
    const task = await fx.onTheRoad(s, o.id);
    const done = await fx.driverApi(s.staff.driver.bearer)('post', '/tasks/' + task + '/complete', {
      method: 'cash',
      collectedAmountOre: 13000,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    await drain();
    expect(
      summary(await messagesFor(c.user.id)).filter((x) => x.startsWith('order.delivered')),
    ).toEqual(['order.delivered:push:sent']);
  });

  it('driver gets the assignment by push and in-app; a failed delivery: customer SMS, managers push', async () => {
    const s = await shop('Driver Diner');
    const driverClient = client({ bearer: s.staff.driver.bearer });
    await subscribe(driverClient);
    const managerClient = client({ bearer: s.staff.manager.bearer });
    await subscribe(managerClient);
    const pushes = infra.deps.push.sent.length;

    const { o, c } = await fx.acceptedDelivery(s, { ready: true });
    const taskId = await fx.onTheRoad(s, o.id);
    const failed = await fx.driverApi(s.staff.driver.bearer)('post', `/tasks/${taskId}/fail`, {
      reason: 'no_answer',
    });
    expect(failed.status, JSON.stringify(failed.body)).toBe(200);
    await drain();

    const { orderNumber } = await orderRow(o.id);
    expect(
      infra.deps.push.sent.slice(pushes).some((p) => p.payload.url === '/delivery/task/' + taskId),
    ).toBe(true);
    const titles = infra.deps.push.sent.slice(pushes).map((p) => p.payload.title);
    expect(titles).toContain('Ny levering');
    expect(titles).toContain('Levering mislykkedes');
    expect(summary(await messagesFor(s.staff.driver.id))).toEqual([
      'driver.delivery_assigned:in_app:sent',
      'driver.delivery_assigned:push:sent',
    ]);
    const customerSms = sms.sent.filter((m) => m.to === c.user.phoneE164).map((m) => m.text);
    expect(customerSms.some((t) => t.includes('er på vej'))).toBe(true);
    expect(customerSms.at(-1)).toContain(`Vi kunne ikke levere ordre ${orderNumber}`);
  });

  it('provider outage: the message is stored as failed and sent on the next attempt, once', async () => {
    const s = await shop('Outage Grill');
    const c = await customer();
    const o = await placeOrder(s, c, 'pickup');
    await accept(s, o.id);
    sms.failing = true;
    const events = await drain();
    const [failedRow] = await infra.deps.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.recipient, c.user.phoneE164!), eq(notifications.channel, 'sms')));
    expect(failedRow).toMatchObject({ status: 'failed', attempts: 1, error: 'provider down' });

    sms.failing = false;
    const accepted = events.find((e) => e.eventType === 'order.updated')!;
    const n = notifier();
    for (let i = 0; i < 2; i++) {
      await handleNotificationEvent(
        {
          outboxId: accepted.id,
          aggregate: accepted.aggregate,
          aggregateId: accepted.aggregateId,
          eventType: accepted.eventType,
          payload: accepted.payload,
          occurredAt: accepted.createdAt.toISOString(),
        },
        { db: infra.deps.db, notifier: n, appPublicUrl: 'https://app.test' },
      );
    }
    const [after] = await infra.deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.id, failedRow!.id));
    expect(after).toMatchObject({ status: 'sent', attempts: 2, error: null });
    expect(sms.sent.filter((m) => m.to === c.user.phoneE164)).toHaveLength(1);
  });
});

describe('notifications · admin templates', () => {
  it('sends the admin push template only to their own subscribed browser', async () => {
    const admin = await user('push-admin', true);
    const auth = await bearerFor(admin.id, 'super');
    const path = '/api/v1/admin/notification-templates/order.delivered/push/en/test';
    const input = subscription();
    await request(app)
      .post('/api/v1/me/push-subscriptions')
      .set('Authorization', auth)
      .send(input)
      .expect(201);
    const start = infra.deps.push.sent.length;
    const result = await request(app).post(path).set('Authorization', auth).expect(200);
    expect(result.body.status).toBe('sent');
    expect(infra.deps.push.sent.slice(start).map((m) => m.target.endpoint)).toEqual([
      input.endpoint,
    ]);
    const metrics = await request(app)
      .get('/api/v1/admin/metrics/push')
      .set('Authorization', auth)
      .expect(200);
    expect(metrics.body.used).toBeGreaterThan(0);
    expect(metrics.body.sent).toBeGreaterThan(0);
  });

  it('list, view, save (validated, audited), used for the next message, preview, test send, reset', async () => {
    const admin = await user('notif-admin', true);
    const auth = await bearerFor(admin.id, 'super');
    const path = '/api/v1/admin/notification-templates/order.ready/sms/da';

    const forbidden = await request(app)
      .get('/api/v1/admin/notification-templates')
      .set('Authorization', await bearerFor(admin.id));
    expect(forbidden.status).toBe(403);

    const list = await request(app)
      .get('/api/v1/admin/notification-templates')
      .set('Authorization', auth);
    expect(list.status).toBe(200);
    expect(list.body.items.find((t: { key: string }) => t.key === 'order.ready')).toMatchObject({
      variables: ['orderNumber', 'restaurant'],
    });

    const view = await request(app).get(path).set('Authorization', auth);
    expect(view.body).toMatchObject({ override: null, default: { body: expect.any(String) } });
    expect(
      (
        await request(app)
          .get('/api/v1/admin/notification-templates/nope/sms/da')
          .set('Authorization', auth)
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .get('/api/v1/admin/notification-templates/order.ready/email/da')
          .set('Authorization', auth)
      ).status,
    ).toBe(404);

    const bad = await request(app)
      .put(path)
      .set('Authorization', auth)
      .send({ body: 'Klar: {{orderNumber}} {{password}}' });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({
      code: 'TEMPLATE_INVALID',
      errors: ['Unknown variables: password'],
    });

    const preview = await request(app)
      .post(`${path}/preview`)
      .set('Authorization', auth)
      .send({ body: 'Hentes nu: {{orderNumber}} hos {{restaurant}}' });
    expect(preview.body).toMatchObject({
      body: 'Hentes nu: DP-1042 hos Pizzeria Roma Vesterbro',
      sms: { chars: 46, unicode: false },
      errors: [],
    });

    const saved = await request(app)
      .put(path)
      .set('Authorization', auth)
      .send({ body: 'Hentes nu: {{orderNumber}} hos {{restaurant}}' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.override).toMatchObject({ version: 1, active: true });
    const [audit] = await infra.deps.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'notification_template.saved'));
    expect(audit).toMatchObject({ entityId: 'order.ready/sms/da', actorUserId: admin.id });

    // The next message uses the override.
    sms = new FlakySms();
    await drain();
    const s = await shop('Override Ost');
    const c = await customer();
    const o = await placeOrder(s, c, 'pickup');
    await accept(s, o.id);
    await fx.markReady(s, o.id);
    await drain();
    const { orderNumber } = await orderRow(o.id);
    expect(sms.sent.find((m) => m.to === c.user.phoneE164)?.text).toBeDefined();
    expect(sms.sent.map((m) => m.text)).toContain(`Hentes nu: ${orderNumber} hos Override Ost`);

    // Test send: to the admin's own verified phone, through the API's provider.
    const before = infra.deps.sms.sent.length;
    const test = await request(app).post(`${path}/test`).set('Authorization', auth);
    expect(test.status, JSON.stringify(test.body)).toBe(200);
    expect(test.body).toMatchObject({ status: 'sent', channel: 'sms' });
    expect(infra.deps.sms.sent.slice(before)).toEqual([
      expect.objectContaining({
        to: admin.phoneE164,
        text: 'Hentes nu: DP-1042 hos Pizzeria Roma Vesterbro',
      }),
    ]);
    const noEmail = await request(app)
      .post('/api/v1/admin/notification-templates/order.receipt/email/da/test')
      .set('Authorization', auth);
    expect(noEmail.status).toBe(409);
    expect(noEmail.body.code).toBe('NO_TEST_RECIPIENT');

    const reset = await request(app).delete(path).set('Authorization', auth);
    expect(reset.body.override).toBeNull();
  });
});
