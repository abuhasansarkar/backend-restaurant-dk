import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  FAVORITES_MAX,
  PROFANITY,
  RATING_MIN_REVIEWS,
  RATING_WINDOW_DAYS,
  REVIEW_EDIT_HOURS,
  REVIEW_EVENTS,
  REVIEW_PAGE_SIZE,
  REVIEW_WINDOW_DAYS,
} from '../config/reviews.js';
import { merchantMemberships, restaurants } from '../models/merchants.js';
import { orderItemModifiers, orderItems, restaurantOrders } from '../models/orders.js';
import type { CartLineInput } from './cart.service.js';
import {
  favorites,
  restaurantRatingStats,
  reviewReports,
  reviews,
  VISIBLE_REVIEW_STATUSES,
  type ReportReason,
  type Review,
  type ReviewFlag,
  type ReviewStatus,
} from '../models/reviews.js';
import { adminUsers, users } from '../models/users.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors, getPgErrorCode } from '../utils/errors.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { attachedMedia } from './media.service.js';
import { enqueueEvent } from './outbox.service.js';

/*
 * Reviews & favourites (F23). Verified purchase: one review per completed restaurant order, by
 * its customer, within 14 days. Restaurants can reply, never edit, hide or delete; only admins
 * change a review's status, with a reason (DSA notice and action ⚖️).
 */

export const ReviewErrors = {
  notCompleted: () =>
    new AppError('REVIEW_NOT_ALLOWED', 409, 'Only a completed order can be reviewed'),
  windowClosed: () =>
    new AppError(
      'REVIEW_WINDOW_CLOSED',
      409,
      `Reviews are possible for ${REVIEW_WINDOW_DAYS} days after the order`,
    ),
  exists: () => new AppError('REVIEW_EXISTS', 409, 'This order already has a review'),
  editClosed: () =>
    new AppError(
      'REVIEW_EDIT_CLOSED',
      409,
      `A review can be changed for ${REVIEW_EDIT_HOURS} hours after it was written`,
    ),
  locked: () => new AppError('REVIEW_LOCKED', 409, 'This review was removed by moderation'),
  notVisible: () => new AppError('REVIEW_NOT_VISIBLE', 409, 'The review is not public'),
  alreadyReported: () =>
    new AppError('ALREADY_REPORTED', 409, 'You have already reported this review'),
  favoritesLimit: () =>
    new AppError('LIMIT_REACHED', 409, `At most ${FAVORITES_MAX} favourites`, {
      max: FAVORITES_MAX,
    }),
};

const VISIBLE: ReviewStatus[] = [...VISIBLE_REVIEW_STATUSES];

// ---------- pure helpers ----------

const PHONE = /(?:\+|00)?\d(?:[\s.-]?\d){7,}/;
const EMAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
const LINK = /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:dk|com|net|org|io|se|no|de)\b/i;
const WORDS = new RegExp(`(?:^|[^\\p{L}])(?:${PROFANITY.join('|')})(?=$|[^\\p{L}])`, 'iu');

/** Why a comment needs a human look before it is public (phone, email, link, profanity). */
export function autoFlags(comment: string | null | undefined): ReviewFlag[] {
  if (!comment) return [];
  const flags: ReviewFlag[] = [];
  if (PHONE.test(comment)) flags.push('phone');
  if (EMAIL.test(comment)) flags.push('email');
  if (LINK.test(comment)) flags.push('link');
  if (WORDS.test(comment)) flags.push('profanity');
  return flags;
}

/** "Anna J." — or "Anonym kunde" when the account was deleted (F22). */
export function authorName(u: {
  firstName: string | null;
  lastName: string | null;
  status: string;
}): string {
  if (u.status === 'deleted' || !u.firstName) return 'Anonym kunde';
  const initial = u.lastName?.trim()[0];
  return initial ? `${u.firstName} ${initial.toUpperCase()}.` : u.firstName;
}

/** The public rating: null until enough reviews (F23 §3). */
export function ratingView(stats: { reviewCount: number; ratingSum: number } | null | undefined) {
  if (!stats || stats.reviewCount < RATING_MIN_REVIEWS) return null;
  return {
    average: Math.round((stats.ratingSum / stats.reviewCount) * 10) / 10,
    count: stats.reviewCount,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const encodeReviewCursor = (r: { createdAt: Date; id: string }) =>
  Buffer.from(`${r.createdAt.toISOString()}|${r.id}`).toString('base64url');
export function decodeReviewCursor(cursor: string): { at: Date; id: string } | null {
  const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  const date = new Date(at ?? '');
  return id && UUID.test(id) && !Number.isNaN(date.getTime()) ? { at: date, id } : null;
}

// ---------- stats ----------

/** Recounts one restaurant's rating (visible reviews of the last 12 months). */
export async function refreshRatingStats(db: DbOrTx, restaurantId: string, now = new Date()) {
  const since = new Date(now.getTime() - RATING_WINDOW_DAYS * 86_400_000);
  const [row] = await db
    .select({
      n: sql<number>`count(*)::int`,
      sum: sql<number>`coalesce(sum(${reviews.rating}), 0)::int`,
    })
    .from(reviews)
    .where(
      and(
        eq(reviews.restaurantId, restaurantId),
        inArray(reviews.status, VISIBLE),
        gte(reviews.createdAt, since),
      ),
    );
  await db
    .insert(restaurantRatingStats)
    .values({ restaurantId, reviewCount: row!.n, ratingSum: row!.sum, updatedAt: now })
    .onConflictDoUpdate({
      target: restaurantRatingStats.restaurantId,
      set: { reviewCount: row!.n, ratingSum: row!.sum, updatedAt: now },
    });
}

/** Hourly: the 12-month window moves, so every restaurant with reviews is recounted. */
export async function refreshAllRatingStats(db: Db, now = new Date()) {
  const ids = await db.selectDistinct({ id: reviews.restaurantId }).from(reviews);
  for (const { id } of ids) await refreshRatingStats(db, id, now);
  return ids.length;
}

/** Public ratings for these restaurants (null below the minimum). */
export async function ratingsFor(db: DbOrTx, ids: string[]) {
  const out = new Map<string, ReturnType<typeof ratingView>>();
  if (!ids.length) return out;
  const rows = await db
    .select()
    .from(restaurantRatingStats)
    .where(inArray(restaurantRatingStats.restaurantId, ids));
  for (const r of rows) out.set(r.restaurantId, ratingView(r));
  return out;
}

// ---------- the service ----------

export interface ReviewWithAuthor {
  review: Review;
  author: string;
}

export function createReviewService({ db }: { db: Db }) {
  async function own(userId: string, id: string) {
    const [row] = await db
      .select()
      .from(reviews)
      .where(and(eq(reviews.id, id), eq(reviews.customerUserId, userId)))
      .limit(1);
    if (!row) throw Errors.notFound('Review');
    return row;
  }

  async function publishedEvent(tx: DbOrTx, r: Review) {
    await enqueueEvent(tx, {
      aggregate: 'review',
      aggregateId: r.id,
      eventType: REVIEW_EVENTS.published,
      payload: { reviewId: r.id, restaurantId: r.restaurantId, rating: r.rating },
    });
  }

  async function withAuthors(rows: Review[]): Promise<ReviewWithAuthor[]> {
    if (!rows.length) return [];
    const people = await db
      .select({
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        status: users.status,
      })
      .from(users)
      .where(
        inArray(
          users.id,
          rows.map((r) => r.customerUserId),
        ),
      );
    const byId = new Map(people.map((p) => [p.id, p]));
    return rows.map((review) => {
      const p = byId.get(review.customerUserId);
      return { review, author: p ? authorName(p) : 'Anonym kunde' };
    });
  }

  async function page(where: SQL, cursor: string | undefined, limit: number) {
    const after = cursor ? decodeReviewCursor(cursor) : null;
    const rows = await db
      .select()
      .from(reviews)
      .where(
        after
          ? and(
              where,
              or(
                lt(reviews.createdAt, after.at),
                and(eq(reviews.createdAt, after.at), lt(reviews.id, after.id)),
              ),
            )
          : where,
      )
      .orderBy(desc(reviews.createdAt), desc(reviews.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit);
    return {
      items: await withAuthors(items),
      nextCursor: rows.length > limit ? encodeReviewCursor(items.at(-1)!) : null,
    };
  }

  async function statsOf(restaurantId: string) {
    const [s] = await db
      .select()
      .from(restaurantRatingStats)
      .where(eq(restaurantRatingStats.restaurantId, restaurantId));
    return s ?? null;
  }

  return {
    /** POST /orders/:orderId/review (the order's customer, completed, within 14 days). */
    async create(
      userId: string,
      orderId: string,
      body: { rating: number; comment?: string | undefined },
      now = new Date(),
    ): Promise<Review> {
      const [order] = await db
        .select()
        .from(restaurantOrders)
        .where(and(eq(restaurantOrders.id, orderId), eq(restaurantOrders.customerId, userId)))
        .limit(1);
      if (!order) throw Errors.notFound('Order');
      if (order.status !== 'completed' || !order.completedAt) throw ReviewErrors.notCompleted();
      if (now.getTime() - order.completedAt.getTime() > REVIEW_WINDOW_DAYS * 86_400_000) {
        throw ReviewErrors.windowClosed();
      }
      const comment = body.comment?.trim() || null;
      const flags = autoFlags(comment);
      try {
        return await db.transaction(async (tx) => {
          const [review] = await tx
            .insert(reviews)
            .values({
              restaurantOrderId: order.id,
              restaurantId: order.restaurantId,
              customerUserId: userId,
              rating: body.rating,
              comment,
              flags,
              status: flags.length ? 'pending' : 'published',
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          if (review!.status === 'published') {
            await refreshRatingStats(tx, order.restaurantId, now);
            await publishedEvent(tx, review!);
          }
          return review!;
        });
      } catch (err) {
        if (getPgErrorCode(err) === '23505') throw ReviewErrors.exists();
        throw err;
      }
    },

    /** PATCH /reviews/:id: the author, within 48 h; checked again, so it may wait for an admin. */
    async update(
      userId: string,
      id: string,
      body: { rating?: number | undefined; comment?: string | null | undefined },
      now = new Date(),
    ): Promise<Review> {
      const before = await own(userId, id);
      if (before.status === 'hidden') throw ReviewErrors.locked();
      if (now.getTime() - before.createdAt.getTime() > REVIEW_EDIT_HOURS * 3_600_000) {
        throw ReviewErrors.editClosed();
      }
      const comment = body.comment === undefined ? before.comment : body.comment?.trim() || null;
      const flags = autoFlags(comment);
      const status: ReviewStatus = flags.length
        ? 'pending'
        : before.status === 'pending'
          ? 'published'
          : before.status;
      return db.transaction(async (tx) => {
        const [after] = await tx
          .update(reviews)
          .set({
            rating: body.rating ?? before.rating,
            comment,
            flags,
            status,
            editedAt: now,
            updatedAt: now,
          })
          .where(eq(reviews.id, id))
          .returning();
        await refreshRatingStats(tx, before.restaurantId, now);
        if (before.status === 'pending' && status === 'published') {
          await publishedEvent(tx, after!);
        }
        return after!;
      });
    },

    /** The customer's own reviews (any status), newest first. */
    async mine(userId: string) {
      return db
        .select()
        .from(reviews)
        .where(eq(reviews.customerUserId, userId))
        .orderBy(desc(reviews.createdAt))
        .limit(100);
    },

    /** GET /restaurants/:slug/reviews: visible reviews, newest first, and the rating. */
    async publicList(
      slug: string,
      query: { cursor?: string | undefined; limit?: number | undefined },
    ) {
      const [restaurant] = await db
        .select({ id: restaurants.id })
        .from(restaurants)
        .where(
          and(
            eq(restaurants.slug, slug.toLowerCase()),
            inArray(restaurants.status, ['live', 'paused']),
          ),
        )
        .limit(1);
      if (!restaurant) throw Errors.notFound('Restaurant');
      const result = await page(
        and(eq(reviews.restaurantId, restaurant.id), inArray(reviews.status, VISIBLE))!,
        query.cursor,
        query.limit ?? REVIEW_PAGE_SIZE,
      );
      return { ...result, rating: ratingView(await statsOf(restaurant.id)) };
    },

    /** POST /reviews/:id/report: any signed-in user, once per review. */
    async report(
      userId: string,
      id: string,
      body: { reason: ReportReason; note?: string | undefined },
    ) {
      const [review] = await db.select().from(reviews).where(eq(reviews.id, id)).limit(1);
      if (!review || !VISIBLE.includes(review.status)) throw Errors.notFound('Review');
      const [admin] = await db
        .select({ id: adminUsers.userId })
        .from(adminUsers)
        .where(eq(adminUsers.userId, userId));
      const [staff] = admin
        ? []
        : await db
            .select({ id: merchantMemberships.id })
            .from(merchantMemberships)
            .innerJoin(restaurants, eq(restaurants.merchantId, merchantMemberships.merchantId))
            .where(
              and(
                eq(merchantMemberships.userId, userId),
                eq(merchantMemberships.status, 'active'),
                eq(restaurants.id, review.restaurantId),
              ),
            )
            .limit(1);
      await db.transaction(async (tx) => {
        const inserted = await tx
          .insert(reviewReports)
          .values({
            reviewId: id,
            reporterUserId: userId,
            reporterType: admin ? 'admin' : staff ? 'staff' : 'customer',
            reason: body.reason,
            note: body.note?.trim() || null,
          })
          .onConflictDoNothing()
          .returning({ id: reviewReports.id });
        if (!inserted.length) throw ReviewErrors.alreadyReported();
        if (review.status === 'published') {
          await tx
            .update(reviews)
            .set({ status: 'reported', updatedAt: new Date() })
            .where(eq(reviews.id, id));
        }
      });
    },

    // ---------- merchant ----------

    /** The restaurant's reviews (public and hidden ones; never those waiting for the check). */
    async merchantList(
      restaurantId: string,
      query: {
        cursor?: string | undefined;
        limit?: number | undefined;
        rating?: number[] | undefined;
        unanswered?: boolean | undefined;
      },
    ) {
      const result = await page(
        and(
          eq(reviews.restaurantId, restaurantId),
          inArray(reviews.status, [...VISIBLE, 'hidden']),
          query.rating?.length ? inArray(reviews.rating, query.rating) : undefined,
          query.unanswered === undefined
            ? undefined
            : query.unanswered
              ? isNull(reviews.reply)
              : isNotNull(reviews.reply),
        )!,
        query.cursor,
        query.limit ?? REVIEW_PAGE_SIZE,
      );
      const stats = await statsOf(restaurantId);
      return {
        ...result,
        rating: ratingView(stats),
        stats: {
          count: stats?.reviewCount ?? 0,
          average: stats?.reviewCount
            ? Math.round((stats.ratingSum / stats.reviewCount) * 10) / 10
            : null,
          shownFrom: RATING_MIN_REVIEWS,
        },
      };
    },

    /** One public reply per review (writing it again edits it). Nothing else is changeable. */
    async reply(
      restaurantId: string,
      id: string,
      text: string,
      ctx: AuditContext,
      now = new Date(),
    ): Promise<ReviewWithAuthor> {
      const [review] = await db
        .select()
        .from(reviews)
        .where(and(eq(reviews.id, id), eq(reviews.restaurantId, restaurantId)))
        .limit(1);
      if (!review || review.status === 'pending') throw Errors.notFound('Review');
      if (review.status === 'hidden') throw ReviewErrors.notVisible();
      const updated = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(reviews)
          .set({ reply: text.trim(), replyBy: ctx.actorUserId ?? null, repliedAt: now })
          .where(eq(reviews.id, id))
          .returning();
        await recordAudit(tx, ctx, {
          action: review.reply ? 'review.reply_edited' : 'review.replied',
          entity: 'review',
          entityId: id,
          restaurantId,
          before: review.reply ? { reply: review.reply } : null,
          after: { reply: row!.reply },
        });
        return row!;
      });
      return (await withAuthors([updated]))[0]!;
    },

    // ---------- admin ----------

    async adminList(query: {
      status?: ReviewStatus | undefined;
      restaurantId?: string | undefined;
      cursor?: string | undefined;
    }) {
      const where: SQL[] = [];
      if (query.status) where.push(eq(reviews.status, query.status));
      if (query.restaurantId) where.push(eq(reviews.restaurantId, query.restaurantId));
      return page(where.length ? and(...where)! : sql`true`, query.cursor, 50);
    },

    async adminGet(id: string) {
      const [review] = await db.select().from(reviews).where(eq(reviews.id, id)).limit(1);
      if (!review) throw Errors.notFound('Review');
      const reports = await db
        .select()
        .from(reviewReports)
        .where(eq(reviewReports.reviewId, id))
        .orderBy(desc(reviewReports.createdAt));
      return { ...(await withAuthors([review]))[0]!, reports };
    },

    /** Publish or hide, with a reason; open reports are resolved. */
    async moderate(
      id: string,
      decision: 'publish' | 'hide',
      reason: string,
      ctx: AuditContext,
      now = new Date(),
    ) {
      return db.transaction(async (tx) => {
        const [before] = await tx
          .select()
          .from(reviews)
          .where(eq(reviews.id, id))
          .limit(1)
          .for('update');
        if (!before) throw Errors.notFound('Review');
        const status: ReviewStatus = decision === 'publish' ? 'published' : 'hidden';
        const [after] = await tx
          .update(reviews)
          .set({
            status,
            moderationReason: reason,
            moderatedBy: ctx.actorUserId ?? null,
            moderatedAt: now,
            updatedAt: now,
          })
          .where(eq(reviews.id, id))
          .returning();
        await tx
          .update(reviewReports)
          .set({ resolvedAt: now })
          .where(and(eq(reviewReports.reviewId, id), sql`${reviewReports.resolvedAt} is null`));
        await refreshRatingStats(tx, before.restaurantId, now);
        if (before.status === 'pending' && status === 'published') {
          await publishedEvent(tx, after!);
        }
        await recordAudit(tx, ctx, {
          action: decision === 'publish' ? 'admin.review_published' : 'admin.review_hidden',
          entity: 'review',
          entityId: id,
          restaurantId: before.restaurantId,
          before: { status: before.status },
          after: { status },
          reason,
        });
        return after!;
      });
    },

    // ---------- favourites ----------

    async favorites(userId: string) {
      const rows = await db
        .select({ restaurant: restaurants, addedAt: favorites.createdAt })
        .from(favorites)
        .innerJoin(restaurants, eq(restaurants.id, favorites.restaurantId))
        .where(eq(favorites.userId, userId))
        .orderBy(desc(favorites.createdAt));
      const ids = rows.map((r) => r.restaurant.id);
      const [ratings, logos, covers] = await Promise.all([
        ratingsFor(db, ids),
        attachedMedia(db, 'restaurant_logo', ids),
        attachedMedia(db, 'restaurant_cover', ids),
      ]);
      return rows.map((r) => ({
        ...r,
        rating: ratings.get(r.restaurant.id) ?? null,
        logo: logos.get(r.restaurant.id) ?? null,
        cover: covers.get(r.restaurant.id) ?? null,
      }));
    },

    /** Idempotent. Only restaurants customers can see. */
    async addFavorite(userId: string, restaurantId: string) {
      const [restaurant] = await db
        .select({ id: restaurants.id })
        .from(restaurants)
        .where(
          and(eq(restaurants.id, restaurantId), inArray(restaurants.status, ['live', 'paused'])),
        )
        .limit(1);
      if (!restaurant) throw Errors.notFound('Restaurant');
      const [n] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(favorites)
        .where(eq(favorites.userId, userId));
      const inserted = await db
        .insert(favorites)
        .values({ userId, restaurantId })
        .onConflictDoNothing()
        .returning();
      if (inserted.length && n!.n >= FAVORITES_MAX) {
        await db
          .delete(favorites)
          .where(and(eq(favorites.userId, userId), eq(favorites.restaurantId, restaurantId)));
        throw ReviewErrors.favoritesLimit();
      }
      return inserted.length > 0;
    },

    async removeFavorite(userId: string, restaurantId: string) {
      await db
        .delete(favorites)
        .where(and(eq(favorites.userId, userId), eq(favorites.restaurantId, restaurantId)));
    },

    // ---------- re-order ----------

    /** The lines of one of the customer's orders, as cart lines (F12 checks them again). */
    async reorderLines(userId: string, orderId: string) {
      const [order] = await db
        .select({ id: restaurantOrders.id })
        .from(restaurantOrders)
        .where(and(eq(restaurantOrders.id, orderId), eq(restaurantOrders.customerId, userId)))
        .limit(1);
      if (!order) throw Errors.notFound('Order');
      const items = await db
        .select()
        .from(orderItems)
        .where(eq(orderItems.restaurantOrderId, order.id))
        .orderBy(orderItems.sort);
      const mods = items.length
        ? await db
            .select()
            .from(orderItemModifiers)
            .where(
              inArray(
                orderItemModifiers.orderItemId,
                items.map((i) => i.id),
              ),
            )
        : [];
      return items.map((i): CartLineInput & { name: string } =>
        i.combo
          ? {
              // F28: the same parts again (checked against today's combo).
              comboId: i.combo.comboId,
              choices: i.combo.components.map((c) => ({
                slotId: c.slotId,
                choiceId: c.choiceId,
                qty: c.qty,
              })),
              name: i.nameDa,
              qty: i.qty,
              note: i.note,
            }
          : {
              itemId: i.itemId!,
              name: i.nameDa,
              variantId: i.variant?.id ?? null,
              optionIds: mods.filter((m) => m.orderItemId === i.id).map((m) => m.optionId),
              qty: i.qty,
              note: i.note,
            },
      );
    },
  };
}

export type ReviewService = ReturnType<typeof createReviewService>;
