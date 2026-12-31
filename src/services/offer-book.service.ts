import {
  and,
  asc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
} from 'drizzle-orm';
import { OFFER_BEFORE_DAYS_SETTING, OFFER_HISTORY_DAYS } from '../config/offers.js';
import { itemVariants, menuItems } from '../models/menu.js';
import {
  menuPriceHistory,
  offerItems,
  offers,
  offerWindows,
  type Offer,
  type OfferItem,
  type OfferWindow,
} from '../models/offers.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { addDays, copenhagenToUtc, toCopenhagenParts } from '../utils/time.js';
import { NO_OFFERS, offersAt, priceKey, type OfferBook, type OfferTerms } from './offer-price.js';
import { getSetting } from './settings.service.js';

const hm = (t: string) => t.slice(0, 5);

export const offerTerms = (
  o: Offer,
  windows: readonly OfferWindow[],
  items: readonly OfferItem[],
): OfferTerms => ({
  id: o.id,
  nameDa: o.nameDa,
  nameEn: o.nameEn,
  kind: o.kind,
  percent: o.percent,
  amountOre: o.amountOre,
  startsOn: o.startsOn,
  endsOn: o.endsOn,
  weekdays: o.weekdays,
  windows: windows
    .filter((w) => w.offerId === o.id)
    .map((w) => ({ from: hm(w.startsAt), until: hm(w.endsAt) }))
    .sort((a, b) => (a.from < b.from ? -1 : 1)),
  combineWithCoupons: o.combineWithCoupons,
  items: items
    .filter((i) => i.offerId === o.id)
    .map((i) => ({ itemId: i.itemId, variantId: i.variantId, priceOre: i.priceOre })),
  createdAt: o.createdAt.getTime(),
  stoppedAt:
    o.deletedAt || o.pausedAt
      ? Math.min(o.deletedAt?.getTime() ?? Infinity, o.pausedAt?.getTime() ?? Infinity)
      : null,
});

/** Offers with their hours and items (two queries). */
export async function loadTerms(db: DbOrTx, rows: Offer[]): Promise<OfferTerms[]> {
  if (!rows.length) return [];
  const ids = rows.map((o) => o.id);
  const windows = await db.select().from(offerWindows).where(inArray(offerWindows.offerId, ids));
  const items = await db.select().from(offerItems).where(inArray(offerItems.offerId, ids));
  return rows.map((o) => offerTerms(o, windows, items));
}

/**
 * ⚖️ What before prices need for these items: the normal prices they have had, and the earlier
 * offers on them, as far back as an offer starting on `firstDay` can look.
 */
export async function loadPriceBackground(
  db: DbOrTx,
  input: { restaurantIds: string[]; itemIds: string[]; firstDay: string; except: string[] },
): Promise<Pick<OfferBook, 'prices' | 'beforeDays'> & { earlier: OfferTerms[] }> {
  const prices: OfferBook['prices'] = {};
  const beforeDays = await getSetting(db, OFFER_BEFORE_DAYS_SETTING);
  if (!input.itemIds.length) return { prices, beforeDays, earlier: [] };
  const horizon = addDays(input.firstDay, -OFFER_HISTORY_DAYS);
  const earlier = await db
    .select()
    .from(offers)
    .where(
      and(
        inArray(offers.restaurantId, input.restaurantIds),
        gte(offers.endsOn, horizon),
        ...(input.except.length ? [notInArray(offers.id, input.except)] : []),
        onItems(db, input.itemIds),
      ),
    );
  const spans = await db
    .select()
    .from(menuPriceHistory)
    .where(
      and(
        inArray(menuPriceHistory.itemId, input.itemIds),
        or(
          isNull(menuPriceHistory.validUntil),
          gt(menuPriceHistory.validUntil, copenhagenToUtc(horizon, 0)),
        ),
      ),
    )
    .orderBy(asc(menuPriceHistory.validFrom));
  for (const s of spans) {
    (prices[priceKey(s.itemId, s.variantId)] ??= []).push({
      priceOre: s.priceOre,
      from: s.validFrom.getTime(),
      until: s.validUntil?.getTime() ?? null,
    });
  }
  const wanted = new Set(input.itemIds);
  return {
    prices,
    beforeDays,
    earlier: (await loadTerms(db, earlier)).map((o) => onlyItems(o, wanted)),
  };
}

const onlyItems = (o: OfferTerms, wanted: ReadonlySet<string>): OfferTerms => ({
  ...o,
  items: o.items.filter((i) => wanted.has(i.itemId)),
});

const onItems = (db: DbOrTx, itemIds: string[]) =>
  exists(
    db
      .select({ id: offerItems.id })
      .from(offerItems)
      .where(and(eq(offerItems.offerId, offers.id), inArray(offerItems.itemId, itemIds))),
  );

/** Offers that run at `at` or may still run later, oldest first. */
function liveOffers(db: DbOrTx, restaurantIds: string[], at: Date, itemIds?: string[]) {
  return db
    .select()
    .from(offers)
    .where(
      and(
        inArray(offers.restaurantId, restaurantIds),
        // Hours that began yesterday may still run after midnight.
        gte(offers.endsOn, addDays(toCopenhagenParts(at).date, -1)),
        or(isNull(offers.deletedAt), gt(offers.deletedAt, at)),
        or(isNull(offers.pausedAt), gt(offers.pausedAt, at)),
        ...(itemIds ? [onItems(db, itemIds)] : []),
      ),
    )
    .orderBy(asc(offers.createdAt), asc(offers.id));
}

/**
 * F42: the offers that matter for pricing at `at` or later, with what their before prices need.
 * Without `itemIds`: the restaurants' whole menus. One query when there is no offer.
 */
export async function loadOfferBook(
  db: DbOrTx,
  input: { restaurantIds: string[]; itemIds?: string[]; at: Date },
): Promise<OfferBook> {
  const { restaurantIds, itemIds, at } = input;
  if (!restaurantIds.length || itemIds?.length === 0) return NO_OFFERS;
  const rows = await liveOffers(db, restaurantIds, at, itemIds);
  if (!rows.length) return NO_OFFERS;
  const wanted = itemIds && new Set(itemIds);
  const current = (await loadTerms(db, rows)).map((o) => (wanted ? onlyItems(o, wanted) : o));
  const { earlier, prices, beforeDays } = await loadPriceBackground(db, {
    restaurantIds,
    itemIds: [...new Set(current.flatMap((o) => o.items.map((i) => i.itemId)))],
    firstDay: current.map((o) => o.startsOn).sort()[0]!,
    except: current.map((o) => o.id),
  });
  return { offers: [...current, ...earlier], prices, beforeDays };
}

/**
 * F42: items on offer at `at` in these restaurants (search and lists): the lowest price each can be
 * had for, over its sizes. Only items customers can see. One query when no offer is running.
 */
export async function itemsOnOffer(
  db: DbOrTx,
  restaurantIds: string[],
  at: Date,
): Promise<{ itemId: string; restaurantId: string; fromPriceOre: number }[]> {
  if (!restaurantIds.length) return [];
  const terms = await loadTerms(db, await liveOffers(db, restaurantIds, at));
  const clock = offersAt({ ...NO_OFFERS, offers: terms }, at);
  if (!clock.any) return [];
  const itemIds = [...new Set(terms.flatMap((o) => o.items.map((i) => i.itemId)))];
  const items = await db
    .select({
      id: menuItems.id,
      restaurantId: menuItems.restaurantId,
      basePriceOre: menuItems.basePriceOre,
    })
    .from(menuItems)
    .where(
      and(
        inArray(menuItems.id, itemIds),
        isNull(menuItems.deletedAt),
        eq(menuItems.isAvailable, true),
        isNotNull(menuItems.allergensDeclaredAt),
      ),
    );
  const variants = await db
    .select({ id: itemVariants.id, itemId: itemVariants.itemId, priceOre: itemVariants.priceOre })
    .from(itemVariants)
    .where(inArray(itemVariants.itemId, itemIds));
  return items.flatMap((i) => {
    const sizes = variants.filter((v) => v.itemId === i.id);
    const prices = (sizes.length ? sizes : [{ id: null, priceOre: i.basePriceOre }]).map((v) => ({
      normal: v.priceOre,
      offer: clock.price(i.id, v.id, v.priceOre)?.priceOre ?? null,
    }));
    if (prices.every((p) => p.offer === null)) return [];
    return [
      {
        itemId: i.id,
        restaurantId: i.restaurantId,
        fromPriceOre: Math.min(...prices.map((p) => p.offer ?? p.normal)),
      },
    ];
  });
}
