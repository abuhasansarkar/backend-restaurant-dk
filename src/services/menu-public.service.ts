import { and, asc, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Db } from '../config/db.js';
import { logger } from '../config/logger.js';
import { PUBLIC_MENU_CACHE_TTL_S } from '../config/menu.js';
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
import { restaurants } from '../models/merchants.js';
import { imageOf, type PublicUrl } from '../views/media.view.js';
import { attachedMedia } from './media.service.js';
import { filterMenu, hasMenuFilters, type MenuFilters } from './menu-filter.js';
import { menuVersion, windowOpen } from './menu.service.js';

export interface PublicMenuItem {
  id: string;
  nameDa: string;
  nameEn: string | null;
  descriptionDa: string | null;
  descriptionEn: string | null;
  /** Base price, or the default variant's price. Øre including VAT. */
  priceOre: number;
  dietaryFlags: string[];
  allergens: { code: string; level: string; nameDa: string; nameEn: string }[];
  image: ReturnType<typeof imageOf>;
  deliveryAllowed: boolean;
  pickupAllowed: boolean;
  variants: {
    id: string;
    nameDa: string;
    nameEn: string | null;
    priceOre: number;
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

interface CachedItem extends PublicMenuItem {
  soldOutUntil: string | null;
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
async function buildTree(db: Db, restaurantId: string, url: PublicUrl): Promise<CachedCategory[]> {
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
  async function cachedTree(restaurantId: string): Promise<CachedCategory[]> {
    let key: string | null;
    try {
      key = `menu:public:${restaurantId}:${await menuVersion(redis, restaurantId)}`;
      const hit = await redis.get(key);
      if (hit) return JSON.parse(hit) as CachedCategory[];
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
      const categories = tree
        .filter((c) =>
          windowOpen(c.availableWindow?.from ?? null, c.availableWindow?.until ?? null, at),
        )
        .map((c) => ({
          ...c,
          items: c.items
            .filter((i) => !i.soldOutUntil || new Date(i.soldOutUntil) <= at)
            .map(({ soldOutUntil: _soldOut, ...item }) => item as PublicMenuItem),
        }))
        .filter((c) => c.items.length > 0);
      if (!hasMenuFilters(filters)) {
        return { restaurantId: restaurant.id, slug: restaurant.slug, categories, filtered: false };
      }
      return {
        restaurantId: restaurant.id,
        slug: restaurant.slug,
        categories: filterMenu(categories, filters),
        filtered: true,
      };
    },
  };
}

export type PublicMenuService = ReturnType<typeof createPublicMenuService>;
