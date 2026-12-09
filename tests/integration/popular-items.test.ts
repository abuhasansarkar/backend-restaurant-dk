import { eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { POPULAR_MIN_ORDERS } from '../../src/config/menu.js';
import { restaurantOrders } from '../../src/models/orders.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures } from '../helpers/order-fixtures.js';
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

const menuOf = (slug: string) => request(app).get(`/api/v1/restaurants/${slug}/menu`);

describe('public menu · popular items', () => {
  it('lists items from accepted orders once they reach the minimum, never rejected ones', async () => {
    const s = await fx.shop('Popular Pizza');

    // No sales yet: the field is absent, so the response is unchanged.
    expect((await menuOf(s.slug)).body).not.toHaveProperty('popular');

    for (let i = 0; i < POPULAR_MIN_ORDERS; i++) {
      const o = await fx.placeOrder(s, await fx.customer(), 'pickup');
      if (i === 0) {
        // A rejected order does not count.
        const rej = await s.api('post', `/${o.id}/reject`, 'manager', {
          reason: 'too_busy',
          version: 1,
        });
        expect(rej.status, JSON.stringify(rej.body)).toBe(200);
      } else {
        const acc = await s.api('post', `/${o.id}/accept`, 'manager', {
          prepMinutes: 10,
          version: 1,
        });
        expect(acc.status, JSON.stringify(acc.body)).toBe(200);
      }
    }
    await infra.deps.redis.del(`menu:popular:v1:${s.id}`);
    // Two accepted orders: below the minimum.
    expect((await menuOf(s.slug)).body).not.toHaveProperty('popular');

    const o = await fx.placeOrder(s, await fx.customer(), 'pickup');
    await s.api('post', `/${o.id}/accept`, 'manager', { prepMinutes: 10, version: 1 });
    // Cached for an hour: the earlier (empty) answer stands until the cache expires.
    expect((await menuOf(s.slug)).body).not.toHaveProperty('popular');
    await infra.deps.redis.del(`menu:popular:v1:${s.id}`);
    const res = await menuOf(s.slug);
    expect(res.status).toBe(200);
    expect(res.body.popular).toEqual([s.dish.id]);

    // Orders older than the window drop out.
    await infra.deps.db
      .update(restaurantOrders)
      .set({ createdAt: new Date(Date.now() - 40 * 86_400_000) })
      .where(eq(restaurantOrders.restaurantId, s.id));
    await infra.deps.redis.del(`menu:popular:v1:${s.id}`);
    expect((await menuOf(s.slug)).body).not.toHaveProperty('popular');
  });
});
