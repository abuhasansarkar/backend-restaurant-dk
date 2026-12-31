import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Db } from '../config/db.js';
import { logger } from '../config/logger.js';
import {
  POPULAR_CACHE_TTL_S,
  POPULAR_MAX_ITEMS,
  POPULAR_MIN_ORDERS,
  POPULAR_WINDOW_DAYS,
  PUBLIC_MENU_CACHE_TTL_S,
} from '../config/menu.js';
import {
  allergens,
  itemVariants,
  menuCategories,
  menuItemAllergens,
  menuItemModifierGroups,
  menuItems,
  modifierGroups,
  modifierOptions,
} from '../models/menu.js';
import { comboSlotChoices, comboSlots, combos as combosTable } from '../models/combos.js';
import { restaurants } from '../models/merchants.js';
import { imageOf, type PublicUrl } from '../views/media.view.js';
import { attachedMedia } from './media.service.js';
import { filterCombos, filterMenu, hasMenuFilters, type MenuFilters } from './menu-filter.js';
import { menuVersion, windowOpen } from './menu.service.js';
import { loadOfferBook } from './offer-book.service.js';
import { offersAt, type OfferBook, type OfferPrice } from './offer-price.js';
import { strictestAge } from './pricing.service.js';

export interface PublicMenuItem {
  id: string;
  nameDa: string;
  nameEn: string | null;
  descriptionDa: string | null;
  descriptionEn: string | null;
  /**
   * Base price, or the default variant's price. Øre including VAT. F42: what it costs now, so apps
   * that know nothing about offers show the right price.
   */
  priceOre: number;
  /** F42 ⚖️: the price that may be struck through; left out when there is none. */
  beforePriceOre?: number;
  /** F42: the offer running now, on the item or on one of its sizes. */
  offer?: PublicOffer;
  /** F42: an offer that starts later today. */
  upcomingOffer?: PublicOffer & { startsAt: string; priceOre: number };
  dietaryFlags: string[];
  allergens: { code: string; level: string; nameDa: string; nameEn: string }[];
  image: ReturnType<typeof imageOf>;
  deliveryAllowed: boolean;
  pickupAllowed: boolean;
  /** F37: the buyer's minimum age. */
  minAge: number | null;
  variants: {
    id: string;
    nameDa: string;
    nameEn: string | null;
    priceOre: number;
    beforePriceOre?: number;
    isDefault: boolean;
  }[];
  modifierGroups: {
    id: string;
    nameDa: string;
    nameEn: string | null;
    minSelect: number;
    maxSelect: number;
    options: { id: string; nameDa: string; nameEn: string | null; priceDeltaOre: number }[];
  }[];
}

export interface PublicOffer {
  id: string;
  nameDa: string;
  nameEn: string | null;
  endsAt: string;
}

interface CachedItem extends PublicMenuItem {
  soldOutUntil: string | null;
}

/** F28: a combo as published, before the clock decides which parts can be had. */
interface CachedCombo {
  id: string;
  categoryId: string | null;
  nameDa: string;
  nameEn: string | null;
  descriptionDa: string | null;
  descriptionEn: string | null;
  priceOre: number;
  /** The combo's own photo; null = the app may show its parts' photos. */
  image: ReturnType<typeof imageOf>;
  slots: {
    id: string;
    nameDa: string;
    nameEn: string | null;
    minSelect: number;
    maxSelect: number;
    allowRepeat: boolean;
    choices: {
      id: string;
      itemId: string;
      nameDa: string;
      nameEn: string | null;
      variant: { id: string; nameDa: string; nameEn: string | null } | null;
      supplementOre: number;
    }[];
  }[];
}

/** F28: a combo on the public menu, with what follows from the parts that can be chosen now. */
export interface PublicMenuCombo extends CachedCombo {
  /** The price with the cheapest picks: price + the lowest supplements a slot needs. */
  fromPriceOre: number;
  /** Union over every part that can be chosen: the exact set depends on the choices. */
  allergens: { code: string; level: string; nameDa: string; nameEn: string }[];
  /** True when the allergens depend on what is chosen (a slot offers more than one part). */
  allergensDependOnChoices: boolean;
  /** Labels every possible part carries. */
  dietaryFlags: string[];
  /** F37: the strictest age limit among the parts. */
  minAge: number | null;
}

interface CachedMenu {
  categories: CachedCategory[];
  combos: CachedCombo[];
  /** F42: current and coming offers; judged per request, like sold-out marks. */
  offers: OfferBook;
}

interface CachedCategory {
  id: string;
  nameDa: string;
  nameEn: string | null;
  descriptionDa: string | null;
  descriptionEn: string | null;
  availableWindow: { from: string; until: string } | null;
  items: CachedItem[];
}

const hm = (t: string) => t.slice(0, 5);

/**
 * Everything published that does not depend on the clock (F08 §3): not deleted, manually
 * available, ⚖️ allergens declared, and every required modifier group still choosable.
 */
async function buildTree(db: Db, restaurantId: string, url: PublicUrl): Promise<CachedMenu> {
  const categories = await buildCategories(db, restaurantId, url);
  const published = new Map(categories.flatMap((c) => c.items.map((i) => [i.id, i] as const)));
  return {
    categories,
    combos: await buildCombos(db, restaurantId, published, url),
    offers: await loadOfferBook(db, { restaurantIds: [restaurantId], at: new Date() }),
  };
}

const publicOffer = (p: OfferPrice): PublicOffer => ({
  id: p.offer.id,
  nameDa: p.offer.nameDa,
  nameEn: p.offer.nameEn,
  endsAt: p.endsAt.toISOString(),
});

/** F42: an item at today's price: offers running now lower it, one later today is announced. */
function withOffer(item: PublicMenuItem, clock: ReturnType<typeof offersAt>): PublicMenuItem {
  const sizes = item.variants.map((v) => ({ v, p: clock.price(item.id, v.id, v.priceOre) }));
  const main = sizes.find((s) => s.v.isDefault) ?? sizes[0];
  const own = main ? main.p : clock.price(item.id, null, item.priceOre);
  // The default size may keep its price while another one is on offer.
  const shown = own ?? sizes.find((s) => s.p)?.p ?? null;
  if (shown) {
    return {
      ...item,
      priceOre: own?.priceOre ?? item.priceOre,
      ...(own?.beforeOre ? { beforePriceOre: own.beforeOre } : {}),
      offer: publicOffer(shown),
      variants: sizes.map(({ v, p }) =>
        p
          ? { ...v, priceOre: p.priceOre, ...(p.beforeOre ? { beforePriceOre: p.beforeOre } : {}) }
          : v,
      ),
    };
  }
  const later = main
    ? sizes.map((s) => clock.laterToday(item.id, s.v.id, s.v.priceOre)).find((p) => p)
    : clock.laterToday(item.id, null, item.priceOre);
  return later
    ? {
        ...item,
        upcomingOffer: {
          ...publicOffer(later),
          startsAt: later.startsAt.toISOString(),
          priceOre: later.priceOre,
        },
      }
    : item;
}

/**
 * F28: available combos whose parts are all published items. A part whose item still exists but
 * has no allergen declaration hides the whole combo (⚖️ undeclared is never public); deleted or
 * unavailable items, and variants that are gone, only drop that choice.
 */
async function buildCombos(
  db: Db,
  restaurantId: string,
  published: Map<string, CachedItem>,
  url: PublicUrl,
): Promise<CachedCombo[]> {
  const rows = await db
    .select()
    .from(combosTable)
    .where(
      and(
        eq(combosTable.restaurantId, restaurantId),
        isNull(combosTable.deletedAt),
        eq(combosTable.isAvailable, true),
      ),
    )
    .orderBy(asc(combosTable.sort), asc(combosTable.createdAt));
  if (rows.length === 0) return [];
  const slots = await db
    .select()
    .from(comboSlots)
    .where(
      inArray(
        comboSlots.comboId,
        rows.map((c) => c.id),
      ),
    )
    .orderBy(asc(comboSlots.sort), asc(comboSlots.id));
  const choices = slots.length
    ? await db
        .select({ choice: comboSlotChoices, item: menuItems })
        .from(comboSlotChoices)
        .innerJoin(menuItems, eq(menuItems.id, comboSlotChoices.itemId))
        .where(
          inArray(
            comboSlotChoices.slotId,
            slots.map((sl) => sl.id),
          ),
        )
        .orderBy(asc(comboSlotChoices.sort), asc(comboSlotChoices.id))
    : [];
  const liveCategories = new Set(
    (
      await db
        .select({ id: menuCategories.id })
        .from(menuCategories)
        .where(and(eq(menuCategories.restaurantId, restaurantId), isNull(menuCategories.deletedAt)))
    ).map((c) => c.id),
  );
  const images = await attachedMedia(
    db,
    'combo',
    rows.map((c) => c.id),
  );
  const out: CachedCombo[] = [];
  for (const combo of rows) {
    const comboSlotsList = slots.filter((sl) => sl.comboId === combo.id);
    const all = choices.filter((c) => comboSlotsList.some((sl) => sl.id === c.choice.slotId));
    if (all.some((c) => c.item.deletedAt === null && c.item.allergensDeclaredAt === null)) continue;
    out.push({
      id: combo.id,
      categoryId:
        combo.categoryId && liveCategories.has(combo.categoryId) ? combo.categoryId : null,
      nameDa: combo.nameDa,
      nameEn: combo.nameEn,
      descriptionDa: combo.descriptionDa,
      descriptionEn: combo.descriptionEn,
      priceOre: combo.priceOre,
      image: imageOf(images.get(combo.id), url),
      slots: comboSlotsList.map((sl) => ({
        id: sl.id,
        nameDa: sl.nameDa,
        nameEn: sl.nameEn,
        minSelect: sl.minSelect,
        maxSelect: sl.maxSelect,
        allowRepeat: sl.allowRepeat,
        choices: all
          .filter((c) => c.choice.slotId === sl.id)
          .flatMap(({ choice }) => {
            const item = published.get(choice.itemId);
            if (!item) return [];
            const variant = choice.variantId
              ? item.variants.find((v) => v.id === choice.variantId)
              : (item.variants.find((v) => v.isDefault) ?? item.variants[0]);
            if (choice.variantId && !variant) return [];
            return [
              {
                id: choice.id,
                itemId: item.id,
                nameDa: item.nameDa,
                nameEn: item.nameEn,
                variant: variant
                  ? { id: variant.id, nameDa: variant.nameDa, nameEn: variant.nameEn }
                  : null,
                supplementOre: choice.supplementOre,
              },
            ];
          }),
      })),
    });
  }
  return out;
}

const LEVEL_RANK: Record<string, number> = { may_contain: 1, contains: 2 };

/**
 * F28: a cached combo for the clock: only the parts whose items are on the menu right now (not
 * sold out, inside their category's window). A slot that cannot be filled hides the combo.
 */
export function comboAt(
  combo: CachedCombo,
  visible: Map<string, PublicMenuItem>,
): PublicMenuCombo | null {
  const slots = combo.slots.map((sl) => ({
    ...sl,
    choices: sl.choices.filter((c) => visible.has(c.itemId)),
  }));
  let fromPriceOre = combo.priceOre;
  for (const sl of slots) {
    const needed = Math.max(sl.minSelect, 1);
    if (sl.choices.length === 0 || (!sl.allowRepeat && sl.choices.length < needed)) return null;
    const cheapest = sl.choices.map((c) => c.supplementOre).sort((a, b) => a - b);
    fromPriceOre += sl.allowRepeat
      ? cheapest[0]! * needed
      : cheapest.slice(0, needed).reduce((sum, v) => sum + v, 0);
  }
  const parts = slots.flatMap((sl) => sl.choices.map((c) => visible.get(c.itemId)!));
  const allergenMap = new Map<string, PublicMenuItem['allergens'][number]>();
  for (const item of parts) {
    for (const a of item.allergens) {
      const seen = allergenMap.get(a.code);
      if (!seen || (LEVEL_RANK[a.level] ?? 0) > (LEVEL_RANK[seen.level] ?? 0)) {
        allergenMap.set(a.code, a);
      }
    }
  }
  const dietaryFlags = parts.length
    ? parts[0]!.dietaryFlags.filter((f) => parts.every((p) => p.dietaryFlags.includes(f)))
    : [];
  return {
    ...combo,
    slots,
    fromPriceOre,
    allergens: [...allergenMap.values()],
    allergensDependOnChoices: slots.some((sl) => sl.choices.length > 1),
    dietaryFlags,
    minAge: strictestAge(parts.map((p) => p.minAge)),
  };
}

async function buildCategories(
  db: Db,
  restaurantId: string,
  url: PublicUrl,
): Promise<CachedCategory[]> {
  const categories = await db
    .select()
    .from(menuCategories)
    .where(and(eq(menuCategories.restaurantId, restaurantId), isNull(menuCategories.deletedAt)))
    .orderBy(asc(menuCategories.sort), asc(menuCategories.createdAt));
  const items = await db
    .select()
    .from(menuItems)
    .where(
      and(
        eq(menuItems.restaurantId, restaurantId),
        isNull(menuItems.deletedAt),
        eq(menuItems.isAvailable, true),
        isNotNull(menuItems.allergensDeclaredAt),
      ),
    )
    .orderBy(asc(menuItems.sort), asc(menuItems.createdAt));
  const ids = items.map((i) => i.id);
  if (ids.length === 0) return [];

  const [variants, links, allergenRows, groups, options, images] = await Promise.all([
    db
      .select()
      .from(itemVariants)
      .where(inArray(itemVariants.itemId, ids))
      .orderBy(asc(itemVariants.sort), asc(itemVariants.createdAt)),
    db
      .select()
      .from(menuItemModifierGroups)
      .where(inArray(menuItemModifierGroups.itemId, ids))
      .orderBy(asc(menuItemModifierGroups.sort)),
    db
      .select({
        itemId: menuItemAllergens.itemId,
        code: menuItemAllergens.allergenCode,
        level: menuItemAllergens.level,
        nameDa: allergens.nameDa,
        nameEn: allergens.nameEn,
        sort: allergens.sort,
      })
      .from(menuItemAllergens)
      .innerJoin(allergens, eq(allergens.code, menuItemAllergens.allergenCode))
      .where(inArray(menuItemAllergens.itemId, ids))
      .orderBy(asc(allergens.sort)),
    db.select().from(modifierGroups).where(eq(modifierGroups.restaurantId, restaurantId)),
    db
      .select()
      .from(modifierOptions)
      .where(
        and(eq(modifierOptions.restaurantId, restaurantId), eq(modifierOptions.isAvailable, true)),
      )
      .orderBy(asc(modifierOptions.sort), asc(modifierOptions.createdAt)),
    attachedMedia(db, 'menu_item', ids),
  ]);

  const groupView = new Map(
    groups.map((g) => {
      const opts = options.filter((o) => o.groupId === g.id);
      return [
        g.id,
        {
          view: {
            id: g.id,
            nameDa: g.nameDa,
            nameEn: g.nameEn,
            minSelect: g.minSelect,
            // Never more than can actually be chosen.
            maxSelect: Math.min(g.maxSelect, Math.max(opts.length, 1)),
            options: opts.map((o) => ({
              id: o.id,
              nameDa: o.nameDa,
              nameEn: o.nameEn,
              priceDeltaOre: o.priceDeltaOre,
            })),
          },
          // A required group without enough available options makes the item unorderable.
          choosable: opts.length >= Math.max(g.minSelect, 1),
        },
      ];
    }),
  );

  const toItem = (i: (typeof items)[number]): CachedItem | null => {
    const itemGroups = links
      .filter((l) => l.itemId === i.id)
      .map((l) => groupView.get(l.groupId))
      .filter((g) => g !== undefined);
    if (itemGroups.some((g) => !g.choosable && g.view.minSelect > 0)) return null;
    const itemVariantsList = variants
      .filter((v) => v.itemId === i.id)
      .map((v) => ({
        id: v.id,
        nameDa: v.nameDa,
        nameEn: v.nameEn,
        priceOre: v.priceOre,
        isDefault: v.isDefault,
      }));
    const defaultVariant = itemVariantsList.find((v) => v.isDefault);
    return {
      id: i.id,
      nameDa: i.nameDa,
      nameEn: i.nameEn,
      descriptionDa: i.descriptionDa,
      descriptionEn: i.descriptionEn,
      priceOre: defaultVariant?.priceOre ?? i.basePriceOre,
      dietaryFlags: i.dietaryFlags,
      allergens: allergenRows
        .filter((a) => a.itemId === i.id)
        .map((a) => ({ code: a.code, level: a.level, nameDa: a.nameDa, nameEn: a.nameEn })),
      image: imageOf(images.get(i.id), url),
      deliveryAllowed: i.deliveryAllowed,
      pickupAllowed: i.pickupAllowed,
      minAge: i.minAge,
      variants: itemVariantsList,
      // Optional groups with no available option are simply left out.
      modifierGroups: itemGroups.filter((g) => g.view.options.length > 0).map((g) => g.view),
      soldOutUntil: i.soldOutUntil?.toISOString() ?? null,
    };
  };

  return categories.map((c) => ({
    id: c.id,
    nameDa: c.nameDa,
    nameEn: c.nameEn,
    descriptionDa: c.descriptionDa,
    descriptionEn: c.descriptionEn,
    availableWindow:
      c.availableFrom && c.availableUntil
        ? { from: hm(c.availableFrom), until: hm(c.availableUntil) }
        : null,
    items: items
      .filter((i) => i.categoryId === c.id)
      .map(toItem)
      .filter((i): i is CachedItem => i !== null),
  }));
}

export function createPublicMenuService({
  db,
  redis,
  publicUrl,
}: {
  db: Db;
  redis: Redis;
  publicUrl: PublicUrl;
}) {
  /**
   * Item ids ordered by how many orders included them over the last POPULAR_WINDOW_DAYS (orders that
   * went through, not rejected or cancelled). Cached for an hour; a cache failure only costs a query.
   */
  async function popularItemIds(restaurantId: string): Promise<string[]> {
    const key = `menu:popular:v1:${restaurantId}`;
    try {
      const hit = await redis.get(key);
      if (hit) return JSON.parse(hit) as string[];
    } catch (err) {
      logger.warn({ err }, 'Popular items cache unavailable; reading from the database');
    }
    const res = await db.execute<{ item_id: string }>(sql`
      select oi.item_id
        from order_items oi
        join restaurant_orders o on o.id = oi.restaurant_order_id
       where oi.restaurant_id = ${restaurantId}
         and oi.item_id is not null
         and o.created_at > now() - make_interval(days => ${POPULAR_WINDOW_DAYS})
         and o.status in ('accepted', 'preparing', 'ready', 'picked_up', 'out_for_delivery', 'delivered', 'completed')
       group by oi.item_id
      having count(distinct o.id) >= ${POPULAR_MIN_ORDERS}
       order by count(distinct o.id) desc, sum(oi.qty) desc, oi.item_id
       limit ${POPULAR_MAX_ITEMS * 2}`);
    const ids = res.rows.map((r) => r.item_id);
    await redis
      .set(key, JSON.stringify(ids), 'EX', POPULAR_CACHE_TTL_S)
      .catch((err: unknown) => logger.warn({ err }, 'Popular items cache write failed'));
    return ids;
  }

  async function cachedTree(restaurantId: string): Promise<CachedMenu> {
    let key: string | null;
    try {
      // v4: categories, combos (F28) with their own photos, and offers (F42).
      key = `menu:public:v4:${restaurantId}:${await menuVersion(redis, restaurantId)}`;
      const hit = await redis.get(key);
      if (hit) return JSON.parse(hit) as CachedMenu;
    } catch (err) {
      logger.warn({ err }, 'Public menu cache unavailable; reading from the database');
      key = null;
    }
    const tree = await buildTree(db, restaurantId, publicUrl);
    if (key) {
      await redis
        .set(key, JSON.stringify(tree), 'EX', PUBLIC_MENU_CACHE_TTL_S)
        .catch((err: unknown) => logger.warn({ err }, 'Public menu cache write failed'));
    }
    return tree;
  }

  return {
    /**
     * GET /restaurants/:slug/menu: live/paused restaurants only. Out-of-window categories and
     * sold-out items are filtered at request time (Europe/Copenhagen), on top of the cache.
     * F26 filters run last, per request, so the cached menu never depends on them.
     */
    async getBySlug(slug: string, at = new Date(), filters: MenuFilters = {}) {
      const [restaurant] = await db
        .select({ id: restaurants.id, slug: restaurants.slug })
        .from(restaurants)
        .where(
          and(
            eq(restaurants.slug, slug.toLowerCase()),
            or(eq(restaurants.status, 'live'), eq(restaurants.status, 'paused')),
          ),
        )
        .limit(1);
      if (!restaurant) return null;
      const tree = await cachedTree(restaurant.id);
      const clock = offersAt(tree.offers, at);
      const categories = tree.categories
        .filter((c) =>
          windowOpen(c.availableWindow?.from ?? null, c.availableWindow?.until ?? null, at),
        )
        .map((c) => ({
          ...c,
          items: c.items
            .filter((i) => !i.soldOutUntil || new Date(i.soldOutUntil) <= at)
            .map(({ soldOutUntil: _soldOut, ...item }) => withOffer(item, clock)),
        }))
        .filter((c) => c.items.length > 0);
      const visible = new Map(categories.flatMap((c) => c.items.map((i) => [i.id, i] as const)));
      const combos = tree.combos
        .map((c) => comboAt(c, visible))
        .filter((c): c is PublicMenuCombo => c !== null);
      const filtered = hasMenuFilters(filters);
      const shown = filtered ? filterMenu(categories, filters) : categories;
      const shownIds = new Set(shown.flatMap((c) => c.items.map((i) => i.id)));
      // Only items still on the (filtered) menu right now; hidden or sold-out ones drop out.
      const popular = (await popularItemIds(restaurant.id))
        .filter((id) => shownIds.has(id))
        .slice(0, POPULAR_MAX_ITEMS);
      return {
        restaurantId: restaurant.id,
        slug: restaurant.slug,
        categories: shown,
        combos: filtered ? filterCombos(combos, filters) : combos,
        popular,
        filtered,
        /** F42: when an offer starts or ends next; null = no price will change by itself. */
        nextPriceChangeAt: clock.nextChangeAt,
      };
    },
  };
}

export type PublicMenuService = ReturnType<typeof createPublicMenuService>;
