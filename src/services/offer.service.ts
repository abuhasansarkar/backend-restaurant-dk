import { and, count, desc, eq, gte, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { NOT_AN_ORDER_STATUSES } from '../config/coupons.js';
import type { Db } from '../config/db.js';
import { MAX_OPEN_OFFERS_PER_RESTAURANT } from '../config/offers.js';
import { itemVariants, menuItems } from '../models/menu.js';
import { restaurants } from '../models/merchants.js';
import { offerItems, offers, offerWindows, type Offer } from '../models/offers.js';
import { orderItems, restaurantOrders, visibleToRestaurant } from '../models/orders.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors } from '../utils/errors.js';
import { addDays, toCopenhagenParts } from '../utils/time.js';
import {
  offerIssues,
  type CreateOfferBody,
  type PreviewOfferBody,
  type UpdateOfferBody,
} from '../validators/offer.validators.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { concreteIntervals, SERVICES } from './hours.js';
import { bumpMenuVersion, MENU_EVENTS, type MenuScope } from './menu.service.js';
import { loadPriceBackground, loadTerms } from './offer-book.service.js';
import {
  beforePrice,
  discountedOre,
  periodAt,
  periodsOn,
  ranDuring,
  runTogether,
  type OfferBook,
  type OfferTerms,
} from './offer-price.js';
import { enqueueEvent } from './outbox.service.js';
import { loadHours } from './restaurant-profile.service.js';

/*
 * F42: a restaurant's timed offers. Prices follow the clock by themselves (`offer-price.ts`);
 * this is only the managing of them. Once an offer has begun, its price and items are fixed:
 * ⚖️ they are the evidence for later before prices. Copy it into a new offer to change them.
 */

export const OfferErrors = {
  versionConflict: (version: number) =>
    new AppError('VERSION_CONFLICT', 409, 'The offer was changed by someone else', { version }),
  limit: () =>
    new AppError(
      'OFFER_LIMIT',
      409,
      `A restaurant can have at most ${MAX_OPEN_OFFERS_PER_RESTAURANT} offers that are not over`,
    ),
  started: () =>
    new AppError(
      'OFFER_STARTED',
      409,
      'The offer has begun: its price, items and first day cannot change. Copy it to a new offer',
    ),
  ended: () =>
    new AppError('OFFER_ENDED', 409, 'The offer is over. Copy it to a new offer to run it again'),
  /** The offer would not lower these prices (or would give the item away). */
  notLower: (items: { itemId: string; variantId: string | null }[]) =>
    new AppError('OFFER_NOT_LOWER', 422, 'The offer price must be below the normal price', {
      items,
    }),
  invalid: (errors: { path: string; message: string }[]) =>
    new AppError('VALIDATION_FAILED', 400, 'The request contains invalid fields', { errors }),
};

/** What an offer does to one item, or to one of its sizes. */
export interface OfferLine {
  itemId: string;
  variantId: string | null;
  nameDa: string;
  nameEn: string | null;
  variantNameDa: string | null;
  variantNameEn: string | null;
  normalPriceOre: number;
  /** Null: the offer does not lower this price. */
  offerPriceOre: number | null;
}

export interface OfferStats {
  orders: number;
  qty: number;
  salesOre: number;
  /** What customers saved against the normal prices. */
  discountOre: number;
}

export interface OfferDetail {
  offer: Offer;
  terms: OfferTerms;
  lines: OfferLine[];
  stats: OfferStats;
}

export type OfferWarning =
  /** Another offer covers some of the items at the same time; the lowest price wins. */
  | { code: 'OVERLAPS'; offers: { id: string; nameDa: string; nameEn: string | null }[] }
  /** The restaurant is closed during the offer's hours on these days (of the first 14). */
  | { code: 'CLOSED'; dates: string[]; all: boolean }
  /** ⚖️ No before price may be shown for some items. */
  | { code: 'NO_BEFORE_PRICE'; reason: 'HISTORY' | 'NOT_LOWER'; itemIds: string[] }
  /** ⚖️ The before price disappears on this day although the offer goes on. */
  | { code: 'BEFORE_PRICE_ENDS'; date: string };

export interface OfferPreview {
  lines: (OfferLine & { beforePriceOre: number | null })[];
  /** The first hours the offer runs from now on; null = never. */
  first: { startsAt: Date; endsAt: Date } | null;
  warnings: OfferWarning[];
}

const CLOSED_CHECK_DAYS = 14;
const NO_STATS: OfferStats = { orders: 0, qty: 0, salesOre: 0, discountOre: 0 };

export type OfferStatus = 'running' | 'today' | 'scheduled' | 'paused' | 'ended';

export function offerStatus(o: OfferTerms, now: Date): OfferStatus {
  const period = periodAt(o, now);
  if (!period) return 'ended';
  if (o.stoppedAt !== null) return 'paused';
  if (period.running) return 'running';
  const day = (d: Date) => toCopenhagenParts(d).date;
  return day(new Date(period.start)) === day(now) ? 'today' : 'scheduled';
}

/** Has the offer set a price anyone could have seen? Then its price and items are fixed. */
export const offerBegun = (o: OfferTerms, now: Date) => {
  const ran = ranDuring(o);
  return ran !== null && ran.start <= now.getTime();
};

const rowKey = (r: { itemId: string; variantId?: string | null; priceOre?: number | null }) =>
  `${r.itemId}:${r.variantId ?? ''}:${r.priceOre ?? ''}`;
const sameItems = (a: Parameters<typeof rowKey>[0][], b: Parameters<typeof rowKey>[0][]) =>
  a.map(rowKey).sort().join() === b.map(rowKey).sort().join();

const audited = (d: Pick<OfferDetail, 'terms'>) => {
  const { id: _id, createdAt: _createdAt, stoppedAt, ...rest } = d.terms;
  return { ...rest, paused: stoppedAt !== null };
};

export function createOfferService({ db, redis }: { db: Db; redis: Redis }) {
  /** Locks the restaurant, runs the change, audits it and emits `menu.changed`; then bumps the cache. */
  async function change<T extends OfferDetail | null>(
    scope: MenuScope,
    ctx: AuditContext,
    run: (
      tx: DbOrTx,
    ) => Promise<{ result: T; action: string; entityId: string; before?: OfferDetail | null }>,
  ): Promise<T> {
    const result = await db.transaction(async (tx) => {
      const [restaurant] = await tx
        .select({ id: restaurants.id, slug: restaurants.slug })
        .from(restaurants)
        .where(
          and(eq(restaurants.id, scope.restaurantId), eq(restaurants.merchantId, scope.merchantId)),
        )
        .for('update');
      if (!restaurant) throw Errors.notFound('Restaurant');
      const out = await run(tx);
      await recordAudit(tx, ctx, {
        action: out.action,
        entity: 'offer',
        entityId: out.entityId,
        merchantId: scope.merchantId,
        restaurantId: scope.restaurantId,
        before: out.before ? audited(out.before) : null,
        after: out.result ? audited(out.result) : null,
      });
      await enqueueEvent(tx, {
        aggregate: 'restaurant',
        aggregateId: scope.restaurantId,
        eventType: MENU_EVENTS.changed,
        payload: {
          restaurantId: scope.restaurantId,
          merchantId: scope.merchantId,
          slug: restaurant.slug,
        },
      });
      return out.result;
    });
    await bumpMenuVersion(redis, scope.restaurantId);
    return result;
  }

  async function load(tx: DbOrTx, scope: MenuScope, id: string) {
    const [row] = await tx
      .select()
      .from(offers)
      .where(
        and(
          eq(offers.id, id),
          eq(offers.restaurantId, scope.restaurantId),
          isNull(offers.deletedAt),
        ),
      )
      .limit(1);
    if (!row) throw Errors.notFound('Offer');
    return row;
  }

  /** The restaurant's items (not deleted) with their sizes, for these offers. */
  async function menuOf(tx: DbOrTx, scope: MenuScope, itemIds: string[]) {
    if (!itemIds.length) return new Map<string, { item: MenuItemRow; sizes: VariantRow[] }>();
    const items = await tx
      .select()
      .from(menuItems)
      .where(
        and(
          inArray(menuItems.id, itemIds),
          eq(menuItems.restaurantId, scope.restaurantId),
          isNull(menuItems.deletedAt),
        ),
      );
    const sizes = await tx
      .select()
      .from(itemVariants)
      .where(inArray(itemVariants.itemId, itemIds))
      .orderBy(itemVariants.sort, itemVariants.createdAt);
    return new Map(
      items.map((item) => [item.id, { item, sizes: sizes.filter((v) => v.itemId === item.id) }]),
    );
  }

  /** One line per price the offer touches: per size for items with sizes. */
  function linesOf(terms: OfferTerms, menu: Awaited<ReturnType<typeof menuOf>>): OfferLine[] {
    return terms.items.flatMap((row): OfferLine[] => {
      const found = menu.get(row.itemId);
      if (!found) return []; // deleted since
      const { item, sizes } = found;
      const base = { itemId: item.id, nameDa: item.nameDa, nameEn: item.nameEn };
      if (!sizes.length) {
        return row.variantId
          ? []
          : [
              {
                ...base,
                variantId: null,
                variantNameDa: null,
                variantNameEn: null,
                normalPriceOre: item.basePriceOre,
                offerPriceOre: discountedOre(terms, item.id, null, item.basePriceOre),
              },
            ];
      }
      return sizes
        .filter((v) => (terms.kind === 'price' ? v.id === row.variantId : true))
        .map((v) => ({
          ...base,
          variantId: v.id,
          variantNameDa: v.nameDa,
          variantNameEn: v.nameEn,
          normalPriceOre: v.priceOre,
          offerPriceOre: discountedOre(terms, item.id, v.id, v.priceOre),
        }));
    });
  }

  async function statsOf(tx: DbOrTx, scope: MenuScope, ids: string[]) {
    if (!ids.length) return new Map<string, OfferStats>();
    const offerId = sql<string>`${orderItems.offer}->>'offerId'`;
    const rows = await tx
      .select({
        offerId,
        orders: sql<number>`count(distinct ${orderItems.restaurantOrderId})::int`,
        qty: sql<number>`sum(${orderItems.qty})::int`,
        salesOre: sql<string>`sum(${orderItems.lineTotalOre})::bigint`,
        discountOre: sql<string>`sum((${orderItems.normalUnitPriceOre} - ${orderItems.unitPriceOre}) * ${orderItems.qty})::bigint`,
      })
      .from(orderItems)
      .innerJoin(restaurantOrders, eq(restaurantOrders.id, orderItems.restaurantOrderId))
      .where(
        and(
          sql`${orderItems.offer} is not null`,
          inArray(offerId, ids),
          eq(restaurantOrders.restaurantId, scope.restaurantId),
          visibleToRestaurant(),
          notInArray(restaurantOrders.status, [...NOT_AN_ORDER_STATUSES]),
        ),
      )
      .groupBy(offerId);
    return new Map(
      rows.map((r) => [
        r.offerId,
        {
          orders: r.orders,
          qty: r.qty,
          salesOre: Number(r.salesOre),
          discountOre: Number(r.discountOre),
        },
      ]),
    );
  }

  async function details(tx: DbOrTx, scope: MenuScope, rows: Offer[]): Promise<OfferDetail[]> {
    const terms = await loadTerms(tx, rows);
    const menu = await menuOf(tx, scope, [
      ...new Set(terms.flatMap((t) => t.items.map((i) => i.itemId))),
    ]);
    const stats = await statsOf(
      tx,
      scope,
      rows.map((r) => r.id),
    );
    return rows.map((offer, i) => ({
      offer,
      terms: terms[i]!,
      lines: linesOf(terms[i]!, menu),
      stats: stats.get(offer.id) ?? NO_STATS,
    }));
  }

  const detail = async (tx: DbOrTx, scope: MenuScope, id: string) =>
    (await details(tx, scope, [await load(tx, scope, id)]))[0]!;

  /** Items that belong to this menu, named the way the kind of offer needs. */
  async function checkItems(tx: DbOrTx, scope: MenuScope, terms: OfferTerms) {
    const menu = await menuOf(tx, scope, [...new Set(terms.items.map((i) => i.itemId))]);
    const errors: { path: string; message: string }[] = [];
    terms.items.forEach((row, i) => {
      const found = menu.get(row.itemId);
      const path = `items.${i}`;
      if (!found) errors.push({ path: `${path}.itemId`, message: 'not on this menu' });
      else if (terms.kind !== 'price') return;
      else if (found.sizes.length && !found.sizes.some((v) => v.id === row.variantId)) {
        errors.push({ path: `${path}.variantId`, message: 'choose one of the item’s sizes' });
      } else if (!found.sizes.length && row.variantId) {
        errors.push({ path: `${path}.variantId`, message: 'the item has no sizes' });
      }
    });
    if (errors.length) throw OfferErrors.invalid(errors);
    return menu;
  }

  /** Everything a saved offer must meet beyond its form. */
  async function assertSavable(tx: DbOrTx, scope: MenuScope, terms: OfferTerms, now: Date) {
    const lines = linesOf(terms, await checkItems(tx, scope, terms));
    // An item may keep a size the offer cannot lower, but not all of them.
    const pointless = terms.items.filter(
      (row) =>
        !lines.some(
          (l) =>
            l.offerPriceOre !== null &&
            l.itemId === row.itemId &&
            (row.variantId === null || l.variantId === row.variantId),
        ),
    );
    if (pointless.length) {
      throw OfferErrors.notLower(pointless.map(({ itemId, variantId }) => ({ itemId, variantId })));
    }
    if (!periodAt(terms, now)) {
      throw OfferErrors.invalid([
        { path: 'endsOn', message: 'the offer would never run: check the days and hours' },
      ]);
    }
  }

  async function write(tx: DbOrTx, scope: MenuScope, terms: OfferTerms) {
    await tx.delete(offerWindows).where(eq(offerWindows.offerId, terms.id));
    await tx.delete(offerItems).where(eq(offerItems.offerId, terms.id));
    if (terms.windows.length) {
      await tx.insert(offerWindows).values(
        terms.windows.map((w) => ({
          restaurantId: scope.restaurantId,
          offerId: terms.id,
          startsAt: w.from,
          endsAt: w.until,
        })),
      );
    }
    // Every item may have been deleted from the menu since.
    if (terms.items.length) {
      await tx
        .insert(offerItems)
        .values(
          terms.items.map((i) => ({ ...i, restaurantId: scope.restaurantId, offerId: terms.id })),
        );
    }
  }

  const termsFrom = (
    body: Omit<PreviewOfferBody, 'offerId'> & { nameDa?: string; nameEn?: string | null },
    now: Date,
  ): OfferTerms => ({
    id: '',
    nameDa: body.nameDa ?? '',
    nameEn: body.nameEn ?? null,
    kind: body.kind,
    percent: body.percent ?? null,
    amountOre: body.amountOre ?? null,
    startsOn: body.startsOn,
    endsOn: body.endsOn,
    weekdays: body.weekdays ?? null,
    windows: body.windows ?? [],
    combineWithCoupons: false,
    items: body.items.map((i) => ({
      itemId: i.itemId,
      variantId: i.variantId ?? null,
      priceOre: i.priceOre ?? null,
    })),
    createdAt: now.getTime(),
    stoppedAt: null,
  });

  const today = (now: Date) => toCopenhagenParts(now).date;

  return {
    /** Newest first; offers that are over for the last year. */
    async list(scope: MenuScope, now = new Date()) {
      const rows = await db
        .select()
        .from(offers)
        .where(
          and(
            eq(offers.restaurantId, scope.restaurantId),
            isNull(offers.deletedAt),
            gte(offers.endsOn, addDays(today(now), -365)),
          ),
        )
        .orderBy(desc(offers.createdAt), desc(offers.id))
        .limit(200);
      return details(db, scope, rows);
    },

    get: (scope: MenuScope, id: string) => detail(db, scope, id),

    /** What an offer would do: prices, before prices and warnings. Nothing is saved. */
    async preview(
      scope: MenuScope,
      body: PreviewOfferBody,
      now = new Date(),
    ): Promise<OfferPreview> {
      const { offerId, ...form } = body;
      const stored = offerId ? await detail(db, scope, offerId) : null;
      const terms = {
        ...termsFrom(form, now),
        ...(stored ? { id: stored.terms.id, createdAt: stored.terms.createdAt } : {}),
      };
      const lines = linesOf(terms, await checkItems(db, scope, terms));
      const itemIds = [...new Set(terms.items.map((i) => i.itemId))];
      const background = await loadPriceBackground(db, {
        restaurantIds: [scope.restaurantId],
        itemIds,
        firstDay: terms.startsOn,
        except: offerId ? [offerId] : [],
      });
      const book: OfferBook = { ...background, offers: [terms, ...background.earlier] };
      const warnings: OfferWarning[] = [];

      const overlaps = background.earlier.filter(
        (o) => o.stoppedAt === null && periodAt(o, now) && runTogether(o, terms),
      );
      if (overlaps.length) {
        warnings.push({
          code: 'OVERLAPS',
          offers: overlaps.map(({ id, nameDa, nameEn }) => ({ id, nameDa, nameEn })),
        });
      }

      const first = periodAt(terms, now);
      const from = terms.startsOn > today(now) ? terms.startsOn : today(now);
      const lastChecked = [terms.endsOn, addDays(from, CLOSED_CHECK_DAYS - 1)].sort()[0]!;
      const hours = await loadHours(db, scope.restaurantId, addDays(from, -1), addDays(from, 15));
      const open = SERVICES.flatMap((s) =>
        concreteIntervals(
          s,
          addDays(from, -1),
          CLOSED_CHECK_DAYS + 2,
          hours.weekly,
          hours.specials,
        ),
      );
      const days: { date: string; open: boolean }[] = [];
      for (let date = from; date <= lastChecked; date = addDays(date, 1)) {
        const periods = periodsOn(terms, date).filter((p) => p.end > now.getTime());
        if (!periods.length) continue;
        days.push({
          date,
          open: periods.some((p) =>
            open.some((i) => i.start.getTime() < p.end && p.start < i.end.getTime()),
          ),
        });
      }
      const closed = days.filter((d) => !d.open).map((d) => d.date);
      if (closed.length) {
        warnings.push({ code: 'CLOSED', dates: closed, all: closed.length === days.length });
      }

      const without = { HISTORY: new Set<string>(), NOT_LOWER: new Set<string>() };
      let ends = Infinity;
      const priced = lines.map((l) => {
        if (l.offerPriceOre === null) return { ...l, beforePriceOre: null };
        const before = beforePrice(
          book,
          terms,
          l.itemId,
          l.variantId,
          l.offerPriceOre,
          l.normalPriceOre,
        );
        if (before.ore === null) without[before.reason].add(l.itemId);
        else ends = Math.min(ends, before.until);
        return { ...l, beforePriceOre: before.ore };
      });
      for (const reason of ['HISTORY', 'NOT_LOWER'] as const) {
        if (without[reason].size) {
          warnings.push({ code: 'NO_BEFORE_PRICE', reason, itemIds: [...without[reason]] });
        }
      }
      if (ends < Infinity && toCopenhagenParts(new Date(ends)).date <= terms.endsOn) {
        warnings.push({
          code: 'BEFORE_PRICE_ENDS',
          date: toCopenhagenParts(new Date(ends)).date,
        });
      }
      return {
        lines: priced,
        first: first && { startsAt: new Date(first.start), endsAt: new Date(first.end) },
        warnings,
      };
    },

    async create(scope: MenuScope, input: CreateOfferBody, ctx: AuditContext, now = new Date()) {
      return change(scope, ctx, async (tx) => {
        const [open] = await tx
          .select({ n: count() })
          .from(offers)
          .where(
            and(
              eq(offers.restaurantId, scope.restaurantId),
              isNull(offers.deletedAt),
              gte(offers.endsOn, today(now)),
            ),
          );
        if ((open?.n ?? 0) >= MAX_OPEN_OFFERS_PER_RESTAURANT) throw OfferErrors.limit();
        if (input.startsOn < today(now)) {
          throw OfferErrors.invalid([{ path: 'startsOn', message: 'must not be in the past' }]);
        }
        const terms = termsFrom(input, now);
        await assertSavable(tx, scope, terms, now);
        const [row] = await tx
          .insert(offers)
          .values({
            restaurantId: scope.restaurantId,
            nameDa: input.nameDa,
            nameEn: input.nameEn ?? null,
            kind: terms.kind,
            percent: terms.percent,
            amountOre: terms.amountOre,
            startsOn: terms.startsOn,
            endsOn: terms.endsOn,
            weekdays: terms.weekdays,
            combineWithCoupons: input.combineWithCoupons ?? false,
            createdBy: ctx.actorUserId ?? null,
            createdAt: now,
          })
          .returning();
        await write(tx, scope, { ...terms, id: row!.id });
        return {
          result: await detail(tx, scope, row!.id),
          action: 'offer.created',
          entityId: row!.id,
        };
      });
    },

    async update(
      scope: MenuScope,
      id: string,
      input: UpdateOfferBody,
      ctx: AuditContext,
      now = new Date(),
    ) {
      return change(scope, ctx, async (tx) => {
        const before = await detail(tx, scope, id);
        if (input.version !== before.offer.version) {
          throw OfferErrors.versionConflict(before.offer.version);
        }
        const old = before.terms;
        if (!periodAt(old, now)) throw OfferErrors.ended();
        const kind = input.kind ?? old.kind;
        const same = kind === old.kind;
        const next: OfferTerms = {
          ...old,
          nameDa: input.nameDa ?? old.nameDa,
          nameEn: input.nameEn !== undefined ? input.nameEn : old.nameEn,
          kind,
          percent: input.percent !== undefined ? input.percent : same ? old.percent : null,
          amountOre: input.amountOre !== undefined ? input.amountOre : same ? old.amountOre : null,
          items:
            input.items?.map((i) => ({
              itemId: i.itemId,
              variantId: i.variantId ?? null,
              priceOre: i.priceOre ?? null,
            })) ?? old.items,
          startsOn: input.startsOn ?? old.startsOn,
          endsOn: input.endsOn ?? old.endsOn,
          weekdays: input.weekdays !== undefined ? input.weekdays : old.weekdays,
          windows: input.windows ?? old.windows,
          combineWithCoupons: input.combineWithCoupons ?? old.combineWithCoupons,
        };
        const issues = offerIssues(next);
        if (issues.length) throw OfferErrors.invalid(issues);
        const movedStart = next.startsOn !== old.startsOn;
        const newPrices =
          kind !== old.kind ||
          next.percent !== old.percent ||
          next.amountOre !== old.amountOre ||
          !sameItems(next.items, old.items);
        if (offerBegun(old, now) && (movedStart || newPrices)) throw OfferErrors.started();
        if (movedStart && next.startsOn < today(now)) {
          throw OfferErrors.invalid([{ path: 'startsOn', message: 'must not be in the past' }]);
        }
        // Items are checked again only when they or their prices change: one may have been deleted.
        if (newPrices) await assertSavable(tx, scope, next, now);
        else if (!periodAt(next, now)) {
          throw OfferErrors.invalid([
            { path: 'endsOn', message: 'the offer would be over: check the days and hours' },
          ]);
        }
        await tx
          .update(offers)
          .set({
            nameDa: next.nameDa,
            nameEn: next.nameEn,
            kind: next.kind,
            percent: next.percent,
            amountOre: next.amountOre,
            startsOn: next.startsOn,
            endsOn: next.endsOn,
            weekdays: next.weekdays,
            combineWithCoupons: next.combineWithCoupons,
            version: sql`${offers.version} + 1`,
            updatedAt: now,
          })
          .where(eq(offers.id, id));
        await write(tx, scope, next);
        return {
          result: await detail(tx, scope, id),
          action: 'offer.updated',
          entityId: id,
          before,
        };
      });
    },

    /** Pausing brings the normal prices back at once; resuming goes on until the last day. */
    async setPaused(
      scope: MenuScope,
      id: string,
      paused: boolean,
      ctx: AuditContext,
      now = new Date(),
    ) {
      return change(scope, ctx, async (tx) => {
        const before = await detail(tx, scope, id);
        if (!periodAt(before.terms, now)) throw OfferErrors.ended();
        if ((before.offer.pausedAt !== null) !== paused) {
          // ⚖️ An offer that never ran begins when it is resumed, not on its old first day.
          const begins =
            !paused && !ranDuring(before.terms) && before.offer.startsOn < today(now)
              ? { startsOn: today(now) }
              : {};
          await tx
            .update(offers)
            .set({
              pausedAt: paused ? now : null,
              ...begins,
              version: sql`${offers.version} + 1`,
              updatedAt: now,
            })
            .where(eq(offers.id, id));
        }
        return {
          result: await detail(tx, scope, id),
          action: paused ? 'offer.paused' : 'offer.resumed',
          entityId: id,
          before,
        };
      });
    },

    /** Soft delete: placed orders keep their snapshot, and before prices still count it (⚖️). */
    async delete(scope: MenuScope, id: string, ctx: AuditContext, now = new Date()) {
      await change(scope, ctx, async (tx) => {
        const before = await detail(tx, scope, id);
        await tx.update(offers).set({ deletedAt: now, updatedAt: now }).where(eq(offers.id, id));
        return { result: null, action: 'offer.deleted', entityId: id, before };
      });
    },
  };
}

type MenuItemRow = typeof menuItems.$inferSelect;
type VariantRow = typeof itemVariants.$inferSelect;
export type OfferService = ReturnType<typeof createOfferService>;
