import { eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { groupOrderParticipants, groupOrders } from '../../src/models/cart.js';
import { orderItems } from '../../src/models/orders.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures, type Client, type Shop } from '../helpers/order-fixtures.js';
import { startTestInfra, testConfig, type TestInfra } from '../helpers/test-app.js';

/** F39: several people add food to one cart with a link. */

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
  await infra.deps.redis.flushall();
});

const fx = createOrderFixtures(() => ({ infra, app, memberships }), tokens);

const link = (
  method: 'get' | 'post' | 'patch' | 'delete',
  token: string,
  path = '',
  key?: string,
  body?: object,
) => {
  let r = request(app)[method](`/api/v1/group-orders/${token}${path}`);
  if (key) r = r.set('X-Group-Key', key);
  return body ? r.send(body) : r;
};

async function started(s: Shop, c: Client, hostName = 'Mette') {
  await c.call('get', '/cart');
  const res = await c.call('post', `/cart/restaurants/${s.id}/group`, { hostName });
  expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
  return res.body.groupOrders[0].token as string;
}

async function joined(token: string, name: string) {
  const res = await link('post', token, '/join', undefined, { name });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { key: string; me: { id: string } };
}

describe('group order', () => {
  it('host shares, others add food, the host checks out and every line has a name', async () => {
    const s = await fx.shop();
    const host = await fx.customer();
    const token = await started(s, host);
    expect(token.length).toBeGreaterThanOrEqual(16);
    // Starting again keeps the link.
    expect(await started(s, host)).toBe(token);
    await host.call('post', '/cart/items', { itemId: s.dish.id, note: 'Hemmelig note' });

    const anna = await joined(token, 'Anna');
    const bo = await joined(token, 'Bo');
    for (const [who, qty] of [
      [anna, 1],
      [bo, 2],
    ] as const) {
      const add = await link('post', token, '/items', who.key, { itemId: s.dish.id, qty });
      expect(add.status, JSON.stringify(add.body)).toBe(201);
    }
    const seen = await link('get', token, '', anna.key);
    expect(seen.body).toMatchObject({ hostName: 'Mette', status: 'open', subtotalOre: 40000 });
    expect(seen.body.lines).toHaveLength(3);
    // The host's note, phone and address stay private.
    expect(JSON.stringify(seen.body)).not.toContain('Hemmelig');
    expect(JSON.stringify(seen.body)).not.toMatch(/phone|address|keyHash/i);

    const cart = await host.call('get', '/cart');
    const names = (cart.body.groups[0].lines as { forName: string | null }[]).map((l) => l.forName);
    expect(names).toHaveLength(3);
    expect(new Set(names)).toEqual(new Set([null, 'Anna', 'Bo'])); // null: the host's own

    // The same dish of two people is not merged; the host's order carries all.
    const placed = await host.call(
      'post',
      '/checkouts',
      { groups: [{ restaurantId: s.id, fulfilment: 'pickup', paymentMethod: 'pay_at_pickup' }] },
      { 'Idempotency-Key': `group-${uuidv7()}` },
    );
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    const orderId = placed.body.orders[0].id as string;
    expect((await fx.orderRow(orderId)).totalOre).toBe(40000);
    const rows = await infra.deps.db
      .select()
      .from(orderItems)
      .where(eq(orderItems.restaurantOrderId, orderId));
    expect(rows.map((r) => [r.forName, r.qty]).sort()).toEqual([
      ['Anna', 1],
      ['Bo', 2],
      ['Mette', 1],
    ]);
    // Ordered: the link is dead.
    expect((await link('get', token, '', anna.key)).status).toBe(404);
    expect((await link('post', token, '/items', anna.key, { itemId: s.dish.id })).status).toBe(404);
  });

  it('people change only their own food, only of this restaurant, only with their key', async () => {
    const s = await fx.shop();
    const other = await fx.shop();
    const host = await fx.customer();
    const token = await started(s, host);
    const anna = await joined(token, 'Anna');
    const bo = await joined(token, 'Bo');
    const add = await link('post', token, '/items', anna.key, { itemId: s.dish.id });
    const lineId = add.body.lines[0].id as string;

    expect((await link('patch', token, `/items/${lineId}`, bo.key, { qty: 5 })).status).toBe(404);
    expect((await link('delete', token, `/items/${lineId}`, bo.key)).status).toBe(404);
    const noKey = await link('post', token, '/items', undefined, { itemId: s.dish.id });
    expect([noKey.status, noKey.body.code]).toEqual([403, 'GROUP_KEY_INVALID']);
    expect(
      (await link('post', token, '/items', 'x'.repeat(32), { itemId: s.dish.id })).status,
    ).toBe(403);
    const foreign = await link('post', token, '/items', anna.key, { itemId: other.dish.id });
    expect([foreign.status, foreign.body.code]).toEqual([409, 'GROUP_WRONG_RESTAURANT']);
    expect((await host.call('get', '/cart')).body.groups).toHaveLength(1);

    const more = await link('patch', token, `/items/${lineId}`, anna.key, { qty: 3 });
    expect(more.body.lines[0].qty).toBe(3);
    expect((await link('delete', token, `/items/${lineId}`, anna.key)).body.lines).toEqual([]);
    expect((await link('get', 'a'.repeat(22))).status).toBe(404);
    expect((await link('get', 'kort')).status).toBe(400);
  });

  it('names are unique, a locked list refuses, and the host can remove people or end it', async () => {
    const s = await fx.shop();
    const host = fx.client();
    const token = await started(s, host); // no account needed
    const anna = await joined(token, 'Anna');
    for (const name of ['anna', 'METTE']) {
      const res = await link('post', token, '/join', undefined, { name });
      expect([res.status, res.body.code]).toEqual([409, 'GROUP_NAME_TAKEN']);
    }
    expect((await link('post', token, '/join', undefined, { name: ' ' })).status).toBe(400);
    await link('post', token, '/items', anna.key, { itemId: s.dish.id });

    const path = `/cart/restaurants/${s.id}/group`;
    const locked = await host.call('patch', path, { status: 'locked' });
    expect(locked.body.groupOrders[0].status).toBe('locked');
    const refused = await link('post', token, '/items', anna.key, { itemId: s.dish.id });
    expect([refused.status, refused.body.code]).toEqual([409, 'GROUP_ORDER_LOCKED']);
    expect((await link('post', token, '/join', undefined, { name: 'Bo' })).status).toBe(409);
    await host.call('patch', path, { status: 'open' });

    const removed = await host.call('delete', `${path}/participants/${anna.me.id}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.groupOrders[0].participants).toEqual([]);
    expect(JSON.stringify(removed.body.groups)).not.toContain('Anna');
    expect((await link('post', token, '/items', anna.key, { itemId: s.dish.id })).status).toBe(403);

    // A stranger cannot touch the host's group.
    const stranger = await fx.customer();
    await stranger.call('get', '/cart');
    expect((await stranger.call('delete', path)).status).toBe(404);

    const cara = await joined(token, 'Cara');
    await link('post', token, '/items', cara.key, { itemId: s.dish.id });
    await host.call('post', '/cart/items', { itemId: s.dish.id });
    const ended = await host.call('delete', path);
    expect(ended.body.groupOrders).toEqual([]);
    // Only the host's own food is left.
    expect(ended.body.groups[0].lines).toHaveLength(1);
    expect((await link('get', token)).status).toBe(404);
  });

  it('two people joining with one name at the same moment: one gets it; the 31st is refused', async () => {
    const s = await fx.shop();
    const token = await started(s, await fx.customer());
    const both = await Promise.all(
      [1, 2].map(() => link('post', token, '/join', undefined, { name: 'Dan' })),
    );
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const [g] = await infra.deps.db.select().from(groupOrders).where(eq(groupOrders.token, token));
    await infra.deps.db.insert(groupOrderParticipants).values(
      Array.from({ length: 29 }, (_, i) => ({
        groupId: g!.id,
        name: `P${i}`,
        keyHash: `hash-${i}-${token}`,
      })),
    );
    const full = await link('post', token, '/join', undefined, { name: 'Sidste' });
    expect([full.status, full.body.code]).toEqual([409, 'GROUP_ORDER_FULL']);
  });

  it('a guest host who signs in keeps the group and everybody’s food', async () => {
    const s = await fx.shop();
    const host = fx.client();
    const token = await started(s, host);
    const anna = await joined(token, 'Anna');
    await link('post', token, '/items', anna.key, { itemId: s.dish.id });
    const u = await fx.user('host', true);
    const cookies = [...host.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const merged = await request(app)
      .post('/api/v1/cart/merge')
      .set('Cookie', cookies)
      .set('x-csrf-token', host.jar.get('rdk_csrf') ?? '')
      .set('Authorization', await fx.bearerFor(u.id));
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect(merged.body.groupOrders[0]).toMatchObject({ token });
    expect(merged.body.groups[0].lines).toMatchObject([{ forName: 'Anna' }]);
    expect((await link('post', token, '/items', anna.key, { itemId: s.dish.id })).status).toBe(201);
  });
});
