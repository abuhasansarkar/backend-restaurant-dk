import { and, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request, { type Response } from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REVIEW_EVENTS } from '../../src/config/reviews.js';
import { menuItems } from '../../src/models/menu.js';
import { restaurantOrders } from '../../src/models/orders.js';
import { outbox } from '../../src/models/platform.js';
import { favorites, restaurantRatingStats, reviews } from '../../src/models/reviews.js';
import { adminUsers, users } from '../../src/models/users.js';
import { createAccessService } from '../../src/services/access.service.js';
import {
  createMembershipService,
  type MembershipService,
} from '../../src/services/membership.service.js';
import { anonymiseUser } from '../../src/services/privacy.service.js';
import { refreshRatingStats } from '../../src/services/review.service.js';
import { createTokenService } from '../../src/services/token.service.js';
import { createOrderFixtures, type Shop } from '../helpers/order-fixtures.js';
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
const { shop, customer, placeOrder, orderRow } = fx;
type Customer = Awaited<ReturnType<typeof customer>>;
type Role = 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver';

/** A customer client with JSON helpers for the F23 routes (Bearer, no cookies). */
function as(bearer: string) {
  return (method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => {
    const r = request(app)[method](`/api/v1${path}`).set('Authorization', bearer);
    return body ? r.send(body) : r;
  };
}

async function completedPickup(s: Shop, c: Customer) {
  const o = await placeOrder(s, c, 'pickup');
  expect(
    (await s.api('post', `/${o.id}/accept`, 'kitchen', { prepMinutes: 10, version: 1 })).status,
  ).toBe(200);
  await fx.markReady(s, o.id);
  const paid = await s.api('post', `/${o.id}/mark-paid`, 'cashier', {
    method: 'cash',
    amountOre: 10000,
  });
  expect(paid.status, JSON.stringify(paid.body)).toBe(200);
  const { version } = await orderRow(o.id);
  expect(
    (await s.api('post', `/${o.id}/status`, 'cashier', { to: 'picked_up', version })).status,
  ).toBe(200);
  expect((await orderRow(o.id)).status).toBe('completed');
  return o;
}

const merchant = (s: Shop, role: Role) => {
  const call = as(s.staff[role].bearer);
  return (method: 'get' | 'post', path = '', body?: object) =>
    call(method, `/merchant/restaurants/${s.id}/reviews${path}`, body);
};

async function admin(role: 'super' | 'support' = 'support') {
  const u = await fx.user(`admin-${role}`);
  await infra.deps.db.insert(adminUsers).values({ userId: u.id, role, totpSecretEnc: 'test' });
  return as(await fx.bearerFor(u.id, role));
}

async function setName(userId: string, firstName: string, lastName: string) {
  await infra.deps.db.update(users).set({ firstName, lastName }).where(eq(users.id, userId));
}

describe('reviews · writing', () => {
  it('only the customer of a completed order, once, within 14 days; editable for 48 h', async () => {
    const s = await shop();
    const c = await customer();
    const me = as(await fx.bearerFor(c.user.id));
    await setName(c.user.id, 'Anna', 'Jensen');

    // Not completed yet.
    const open = await placeOrder(s, c, 'pickup');
    const early = await me('post', `/orders/${open.id}/review`, { rating: 5 });
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('REVIEW_NOT_ALLOWED');

    const o = await completedPickup(s, c);
    // Someone else's order: not found.
    const other = await customer();
    expect(
      (await as(await fx.bearerFor(other.user.id))('post', `/orders/${o.id}/review`, { rating: 5 }))
        .status,
    ).toBe(404);
    // Signed out.
    expect(
      (await request(app).post(`/api/v1/orders/${o.id}/review`).send({ rating: 5 })).status,
    ).toBe(401);

    const created = await me('post', `/orders/${o.id}/review`, {
      rating: 4,
      comment: 'Lækker og varm',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      rating: 4,
      status: 'published',
      flags: [],
      orderId: o.id,
    });
    const again = await me('post', `/orders/${o.id}/review`, { rating: 1 });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('REVIEW_EXISTS');

    // A published review is an event for the restaurant's managers.
    const events = await infra.deps.db
      .select()
      .from(outbox)
      .where(
        and(eq(outbox.eventType, REVIEW_EVENTS.published), eq(outbox.aggregateId, created.body.id)),
      );
    expect(events).toHaveLength(1);

    const edited = await me('patch', `/reviews/${created.body.id}`, { rating: 5 });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ rating: 5, comment: 'Lækker og varm' });
    expect(edited.body.editedAt).not.toBeNull();
    // Someone else cannot edit it.
    expect(
      (
        await as(await fx.bearerFor(other.user.id))('patch', `/reviews/${created.body.id}`, {
          rating: 1,
        })
      ).status,
    ).toBe(404);

    // After 48 h: closed.
    await infra.deps.db
      .update(reviews)
      .set({ createdAt: new Date(Date.now() - 49 * 3_600_000) })
      .where(eq(reviews.id, created.body.id));
    const late = await me('patch', `/reviews/${created.body.id}`, { rating: 1 });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('REVIEW_EDIT_CLOSED');

    // A second order completed 15 days ago: the window is closed.
    const old = await completedPickup(s, c);
    await infra.deps.db
      .update(restaurantOrders)
      .set({ completedAt: new Date(Date.now() - 15 * 86_400_000) })
      .where(eq(restaurantOrders.id, old.id));
    const tooLate = await me('post', `/orders/${old.id}/review`, { rating: 3 });
    expect(tooLate.status).toBe(409);
    expect(tooLate.body.code).toBe('REVIEW_WINDOW_CLOSED');

    const mine = await me('get', '/me/reviews');
    expect(mine.body.items.map((r: { id: string }) => r.id)).toEqual([created.body.id]);

    // Public view: first name and initial, no ids of the customer or the order.
    const pub = await request(app).get(`/api/v1/restaurants/${s.slug}/reviews`);
    expect(pub.status).toBe(200);
    expect(pub.body.items).toHaveLength(1);
    expect(pub.body.items[0]).toEqual({
      id: created.body.id,
      rating: 5,
      comment: 'Lækker og varm',
      author: 'Anna J.',
      createdAt: expect.any(String),
      edited: true,
      reply: null,
    });
    expect(pub.body.rating).toBeNull(); // below 5 reviews
  });

  it('comments with contact details or profanity wait for an admin', async () => {
    const s = await shop();
    const c = await customer();
    const o = await completedPickup(s, c);
    const res = await as(await fx.bearerFor(c.user.id))('post', `/orders/${o.id}/review`, {
      rating: 1,
      comment: 'Ring på 12 34 56 78, det var lort',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'pending', flags: ['phone', 'profanity'] });

    // Not public, not shown to the restaurant, not counted, no event yet.
    const pub = await request(app).get(`/api/v1/restaurants/${s.slug}/reviews`);
    expect(pub.body.items).toEqual([]);
    expect((await merchant(s, 'manager')('get')).body.items).toEqual([]);
    const evts = await infra.deps.db
      .select()
      .from(outbox)
      .where(eq(outbox.aggregateId, res.body.id));
    expect(evts).toEqual([]);

    // The author fixes the text: published at once.
    const fixed = await as(await fx.bearerFor(c.user.id))('patch', `/reviews/${res.body.id}`, {
      comment: 'Kold mad desværre',
    });
    expect(fixed.body).toMatchObject({ status: 'published', flags: [] });
    const after = await infra.deps.db
      .select()
      .from(outbox)
      .where(eq(outbox.aggregateId, res.body.id));
    expect(after.map((e) => e.eventType)).toEqual([REVIEW_EVENTS.published]);
  });
});

describe('reviews · restaurant reply (and nothing else)', () => {
  it('owners and managers reply once (editable); other roles and other restaurants cannot', async () => {
    const s = await shop();
    const otherShop = await shop();
    const c = await customer();
    const o = await completedPickup(s, c);
    const { body: review } = await as(await fx.bearerFor(c.user.id))(
      'post',
      `/orders/${o.id}/review`,
      {
        rating: 2,
        comment: 'Ventede længe',
      },
    );

    expect((await merchant(s, 'cashier')('get')).status).toBe(403);
    expect(
      (await merchant(s, 'cashier')('post', `/${review.id}/reply`, { reply: 'x' })).status,
    ).toBe(403);
    // Another restaurant's manager: the review does not exist there.
    const foreign = await as(otherShop.staff.manager.bearer)(
      'post',
      `/merchant/restaurants/${otherShop.id}/reviews/${review.id}/reply`,
      { reply: 'Hej' },
    );
    expect(foreign.status).toBe(404);

    const list = await merchant(s, 'manager')('get');
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.stats).toEqual({ count: 1, average: 2, shownFrom: 5 });

    const first = await merchant(s, 'manager')('post', `/${review.id}/reply`, {
      reply: 'Undskyld ventetiden',
    });
    expect(first.status).toBe(200);
    expect(first.body.reply.text).toBe('Undskyld ventetiden');
    const second = await merchant(s, 'owner')('post', `/${review.id}/reply`, {
      reply: 'Undskyld ventetiden – vi har fået flere kokke',
    });
    expect(second.status).toBe(200);
    const [row] = await infra.deps.db.select().from(reviews).where(eq(reviews.id, review.id));
    expect(row).toMatchObject({
      reply: 'Undskyld ventetiden – vi har fået flere kokke',
      replyBy: s.staff.owner.id,
      rating: 2,
      comment: 'Ventede længe',
      status: 'published',
    });

    // There is no merchant route to change or remove the review itself.
    for (const method of ['patch', 'delete'] as const) {
      const r = await as(s.staff.owner.bearer)(
        method,
        `/merchant/restaurants/${s.id}/reviews/${review.id}`,
        { rating: 5 },
      );
      expect(r.status).toBe(404);
    }
    const pub = await request(app).get(`/api/v1/restaurants/${s.slug}/reviews`);
    expect(pub.body.items[0].reply.text).toBe('Undskyld ventetiden – vi har fået flere kokke');
  });
});

describe('reviews · reports and moderation', () => {
  it('reports keep the review visible; an admin hides or publishes it with a reason', async () => {
    const s = await shop();
    const c = await customer();
    const o = await completedPickup(s, c);
    const { body: review } = await as(await fx.bearerFor(c.user.id))(
      'post',
      `/orders/${o.id}/review`,
      {
        rating: 1,
        comment: 'Elendigt',
      },
    );

    // Staff of the restaurant may report (marked as staff); once per person.
    const rep = await as(s.staff.manager.bearer)('post', `/reviews/${review.id}/report`, {
      reason: 'fake',
      note: 'Vi har ingen ordre med den kommentar',
    });
    expect(rep.status).toBe(204);
    const dup = await as(s.staff.manager.bearer)('post', `/reviews/${review.id}/report`, {
      reason: 'spam',
    });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('ALREADY_REPORTED');
    const pub = await request(app).get(`/api/v1/restaurants/${s.slug}/reviews`);
    expect(pub.body.items).toHaveLength(1);

    const support = await admin('support');
    const queue = await support('get', '/admin/reviews?status=reported');
    expect(queue.status).toBe(200);
    expect(queue.body.items.map((r: { id: string }) => r.id)).toContain(review.id);
    const one = await support('get', `/admin/reviews/${review.id}`);
    expect(one.body.reports).toEqual([
      expect.objectContaining({ reporterType: 'staff', reason: 'fake', resolvedAt: null }),
    ]);

    // A customer without admin rights cannot moderate.
    expect(
      (
        await as(await fx.bearerFor(c.user.id))('post', `/admin/reviews/${review.id}/hide`, {
          reason: 'Falsk',
        })
      ).status,
    ).toBe(403);
    expect((await support('post', `/admin/reviews/${review.id}/hide`, {})).status).toBe(400);

    const hidden = await support('post', `/admin/reviews/${review.id}/hide`, {
      reason: 'Ikke en rigtig oplevelse',
    });
    expect(hidden.status).toBe(200);
    expect(hidden.body.status).toBe('hidden');
    expect(hidden.body.moderation.reason).toBe('Ikke en rigtig oplevelse');
    expect(hidden.body.reports[0].resolvedAt).not.toBeNull();

    expect((await request(app).get(`/api/v1/restaurants/${s.slug}/reviews`)).body.items).toEqual(
      [],
    );
    // The author cannot edit it; the restaurant cannot reply; nobody can report it.
    const edit = await as(await fx.bearerFor(c.user.id))('patch', `/reviews/${review.id}`, {
      rating: 2,
    });
    expect(edit.body.code).toBe('REVIEW_LOCKED');
    const reply = await merchant(s, 'manager')('post', `/${review.id}/reply`, { reply: 'Tak' });
    expect(reply.body.code).toBe('REVIEW_NOT_VISIBLE');
    expect(
      (
        await as(await fx.bearerFor(c.user.id))('post', `/reviews/${review.id}/report`, {
          reason: 'spam',
        })
      ).status,
    ).toBe(404);
    // The restaurant sees that it is hidden.
    expect((await merchant(s, 'manager')('get')).body.items[0].status).toBe('hidden');

    // Published again: back in public.
    const back = await support('post', `/admin/reviews/${review.id}/publish`, {
      reason: 'Kunden dokumenterede ordren',
    });
    expect(back.body.status).toBe('published');
    expect(
      (await request(app).get(`/api/v1/restaurants/${s.slug}/reviews`)).body.items,
    ).toHaveLength(1);
  });

  it('an admin publishes a held review', async () => {
    const s = await shop();
    const c = await customer();
    const o = await completedPickup(s, c);
    const { body: review } = await as(await fx.bearerFor(c.user.id))(
      'post',
      `/orders/${o.id}/review`,
      {
        rating: 5,
        comment: 'Se mere på www.madblog.dk',
      },
    );
    expect(review.status).toBe('pending');
    const support = await admin('support');
    const queue = await support('get', `/admin/reviews?status=pending&restaurantId=${s.id}`);
    expect(queue.body.items.map((r: { id: string }) => r.id)).toEqual([review.id]);
    const pub = await support('post', `/admin/reviews/${review.id}/publish`, {
      reason: 'Madblog, ikke reklame',
    });
    expect(pub.status).toBe(200);
    const evts = await infra.deps.db.select().from(outbox).where(eq(outbox.aggregateId, review.id));
    expect(evts.map((e) => e.eventType)).toEqual([REVIEW_EVENTS.published]);
  });
});

describe('reviews · rating', () => {
  it('is shown from 5 visible reviews of the last 12 months', async () => {
    const s = await shop(`Bedømt ${Date.now()}`);
    const c = await customer();
    const me = as(await fx.bearerFor(c.user.id));
    const ratings = [5, 4, 4, 3];
    const ids: string[] = [];
    for (const rating of ratings) {
      const o = await completedPickup(s, c);
      ids.push((await me('post', `/orders/${o.id}/review`, { rating })).body.id);
    }
    const detail = async () => (await request(app).get(`/api/v1/restaurants/${s.slug}`)).body;
    expect((await detail()).rating).toBeNull();

    const o5 = await completedPickup(s, c);
    const fifth = await me('post', `/orders/${o5.id}/review`, { rating: 5 });
    expect(fifth.status).toBe(201);
    expect((await detail()).rating).toEqual({ average: 4.2, count: 5 });
    const list = await request(app).get(`/api/v1/restaurants/${s.slug}/reviews?limit=2`);
    expect(list.body.rating).toEqual({ average: 4.2, count: 5 });
    expect(list.body.items).toHaveLength(2);
    // Paging: every review once, also when they share a microsecond.
    await infra.deps.db
      .update(reviews)
      .set({ createdAt: sql`date_trunc('second', now()) + interval '123456 microseconds'` })
      .where(eq(reviews.restaurantId, s.id));
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const page: Response = await request(app).get(
        `/api/v1/restaurants/${s.slug}/reviews?limit=2${cursor && `&cursor=${cursor}`}`,
      );
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((r: { id: string }) => r.id));
      cursor = page.body.nextCursor;
    }
    expect([...seen].sort()).toEqual([...ids, fifth.body.id].sort());

    // The discovery card carries it too.
    const cards = await request(app).get('/api/v1/restaurants').query({
      lat: fx.HOME.location.lat,
      lng: fx.HOME.location.lng,
      mode: 'pickup',
      q: 'Bedømt',
    });
    expect(cards.status, JSON.stringify(cards.body)).toBe(200);
    const card = cards.body.items.find((x: { id: string }) => x.id === s.id);
    expect(card.rating).toEqual({ average: 4.2, count: 5 });

    // A hidden review stops counting: below the minimum again.
    const support = await admin('support');
    await support('post', `/admin/reviews/${ids[0]}/hide`, { reason: 'Test af skjul' });
    expect((await detail()).rating).toBeNull();
    await support('post', `/admin/reviews/${ids[0]}/publish`, { reason: 'Test af visning' });

    // Older than 12 months: drops out at the next recount.
    await infra.deps.db
      .update(reviews)
      .set({ createdAt: new Date(Date.now() - 400 * 86_400_000) })
      .where(eq(reviews.id, ids[3]!));
    await refreshRatingStats(infra.deps.db, s.id);
    const [stats] = await infra.deps.db
      .select()
      .from(restaurantRatingStats)
      .where(eq(restaurantRatingStats.restaurantId, s.id));
    expect(stats).toMatchObject({ reviewCount: 4, ratingSum: 18 });
    expect((await detail()).rating).toBeNull();
  });
});

describe('favourites', () => {
  it('add (idempotent), list with rating, remove', async () => {
    const s = await shop();
    const c = await customer();
    const me = as(await fx.bearerFor(c.user.id));
    const added = await me('post', '/me/favorites', { restaurantId: s.id });
    expect(added.status).toBe(201);
    expect(added.body.items).toEqual([
      expect.objectContaining({
        restaurantId: s.id,
        slug: s.slug,
        rating: null,
        logo: null,
        cover: null,
      }),
    ]);
    expect((await me('post', '/me/favorites', { restaurantId: s.id })).status).toBe(200);
    expect(
      (await me('post', '/me/favorites', { restaurantId: '0190a8b2-7c1d-7e3f-8a4b-123456789abc' }))
        .status,
    ).toBe(404);
    expect((await me('get', '/me/favorites')).body.items).toHaveLength(1);
    expect((await me('delete', `/me/favorites/${s.id}`)).status).toBe(204);
    expect((await me('get', '/me/favorites')).body.items).toEqual([]);
    expect((await request(app).get('/api/v1/me/favorites')).status).toBe(401);
  });
});

describe('re-order', () => {
  it('copies the lines into the cart; items that cannot be ordered are listed', async () => {
    const s = await shop();
    const c = await customer();
    const db = infra.deps.db;
    const [extra] = await db
      .insert(menuItems)
      .values({
        restaurantId: s.id,
        categoryId: s.dish.categoryId,
        nameDa: 'Tiramisu',
        basePriceOre: 4500,
        allergensDeclaredAt: new Date(),
      })
      .returning();
    // An order with the dish and the dessert.
    await c.call('get', '/cart');
    expect((await c.call('post', '/cart/items', { itemId: extra!.id, qty: 2 })).status).toBe(201);
    const o = await completedPickup(s, c);

    // The dessert is gone from the menu now.
    await db.update(menuItems).set({ isAvailable: false }).where(eq(menuItems.id, extra!.id));
    const res = await as(await fx.bearerFor(c.user.id))('post', `/orders/${o.id}/reorder`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.reorder.added).toBe(1);
    expect(res.body.reorder.skipped).toEqual([
      { itemId: extra!.id, name: 'Tiramisu', qty: 2, code: expect.any(String) },
    ]);
    const cart = await c.call('get', '/cart');
    const items = cart.body.groups.flatMap((g: { lines: { itemId: string }[] }) => g.lines);
    expect(items.map((i: { itemId: string }) => i.itemId)).toEqual([s.dish.id]);

    // Someone else's order: not found.
    const other = await customer();
    expect(
      (await as(await fx.bearerFor(other.user.id))('post', `/orders/${o.id}/reorder`)).status,
    ).toBe(404);
    expect((await request(app).post(`/api/v1/orders/${o.id}/reorder`)).status).toBe(401);
  });
});

describe('reviews · deleted accounts (F22)', () => {
  it('stay public as "Anonym kunde"; favourites go', async () => {
    const s = await shop();
    const c = await customer();
    await setName(c.user.id, 'Bo', 'Hansen');
    const o = await completedPickup(s, c);
    await as(await fx.bearerFor(c.user.id))('post', `/orders/${o.id}/review`, {
      rating: 4,
      comment: 'Fin',
    });
    await as(await fx.bearerFor(c.user.id))('post', '/me/favorites', { restaurantId: s.id });

    await infra.deps.db.update(users).set({ status: 'deleted' }).where(eq(users.id, c.user.id));
    expect(await anonymiseUser(infra.deps.db, c.user.id, new Date())).toBe(true);

    const pub = await request(app).get(`/api/v1/restaurants/${s.slug}/reviews`);
    expect(pub.body.items[0]).toMatchObject({ author: 'Anonym kunde', comment: 'Fin', rating: 4 });
    expect(JSON.stringify(pub.body)).not.toContain('Hansen');
    expect(
      await infra.deps.db.select().from(favorites).where(eq(favorites.userId, c.user.id)),
    ).toEqual([]);
  });
});
