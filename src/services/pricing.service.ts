import { getSetting } from './settings.service.js';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { SCHEDULE_DAYS_AHEAD, SLOT_MINUTES } from '../config/cart.js';
import type { Fulfilment } from '../models/cart.js';
import type { GeoPoint } from '../models/columns.js';
import {
  itemVariants,
  menuCategories,
  menuItemModifierGroups,
  menuItems,
  modifierGroups,
  modifierOptions,
} from '../models/menu.js';
import { merchants, restaurants, type Restaurant } from '../models/merchants.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { distanceMeters } from '../utils/geo.js';
import { toCopenhagenParts } from '../utils/time.js';
import { estimateEta, hoursFor } from './discovery.service.js';
import {
  computeStatus,
  concreteIntervals,
  type SpecialEntry,
  type WeeklyInterval,
} from './hours.js';
import { windowOpen } from './menu.service.js';
import { matchZone } from './zone.service.js';

/*
 * Pricing and validation of a cart (F12 §3), shared with checkout (F13) so the cart total is
 * always what checkout charges. Prices come from the live menu, never from the cart:
 * unit price = variant price (or the item's base price) + the chosen options' deltas; × qty.
 * All amounts are integer øre including VAT.
 */

export interface PricingLine {
  id: string;
  restaurantId: string;
  itemId: string;
  variantId: string | null;
  optionIds: string[];
  qty: number;
  note: string | null;
  /** The unit price the customer last saw (PRICE_CHANGED notice); null = unknown. */
  priceSeenOre: number | null;
}

export interface PricingPrefs {
  fulfilment: Fulfilment;
  /** null = as soon as possible. */
  scheduledFor: Date | null;
  note: string | null;
}

export type IssueCode =
  | 'RESTAURANT_UNAVAILABLE'
  | 'RESTAURANT_CLOSED'
  | 'RESTAURANT_PAUSED'
  | 'DELIVERY_UNAVAILABLE'
  | 'PICKUP_UNAVAILABLE'
  | 'ADDRESS_REQUIRED'
  | 'OUTSIDE_DELIVERY_ZONE'
  | 'BELOW_MIN_ORDER'
  | 'SLOT_UNAVAILABLE'
  | 'ITEM_UNAVAILABLE'
  | 'MODIFIER_INVALID'
  | 'PRICE_CHANGED';

/** Issues that do not stop checkout. */
export const INFORMATIONAL_ISSUES: ReadonlySet<IssueCode> = new Set(['PRICE_CHANGED']);

export interface CartIssue {
  code: IssueCode;
  lineId?: string;
  /** Why an item or option cannot be ordered, e.g. SOLD_OUT, OPTION_REMOVED, GROUP_MIN. */
  reason?: string;
  groupId?: string;
  missingOre?: number;
  nextOpenAt?: Date | null;
  previousUnitPriceOre?: number;
  unitPriceOre?: number;
}

// ---------- menu data ----------

type ItemRow = typeof menuItems.$inferSelect;
type VariantRow = typeof itemVariants.$inferSelect;
type GroupRow = typeof modifierGroups.$inferSelect;
type OptionRow = typeof modifierOptions.$inferSelect;
type CategoryRow = typeof menuCategories.$inferSelect;

export interface MenuData {
  items: Map<string, ItemRow>;
  categories: Map<string, CategoryRow>;
  variantsByItem: Map<string, VariantRow[]>;
  groupIdsByItem: Map<string, string[]>;
  groups: Map<string, GroupRow>;
  options: Map<string, OptionRow>;
}

/** Everything needed to price lines of these items (one query per table). */
export async function loadMenuData(
  db: DbOrTx,
  restaurantIds: string[],
  itemIds: string[],
): Promise<MenuData> {
  const empty: MenuData = {
    items: new Map(),
    categories: new Map(),
    variantsByItem: new Map(),
    groupIdsByItem: new Map(),
    groups: new Map(),
    options: new Map(),
  };
  if (itemIds.length === 0 || restaurantIds.length === 0) return empty;
  const items = await db.select().from(menuItems).where(inArray(menuItems.id, itemIds));
  const categoryIds = [...new Set(items.map((i) => i.categoryId))];
  const [categories, variants, links, groups, options] = await Promise.all([
    categoryIds.length
      ? db.select().from(menuCategories).where(inArray(menuCategories.id, categoryIds))
      : Promise.resolve([]),
    db
      .select()
      .from(itemVariants)
      .where(inArray(itemVariants.itemId, itemIds))
      .orderBy(asc(itemVariants.sort), asc(itemVariants.createdAt)),
    db
      .select()
      .from(menuItemModifierGroups)
      .where(inArray(menuItemModifierGroups.itemId, itemIds))
      .orderBy(asc(menuItemModifierGroups.sort)),
    db.select().from(modifierGroups).where(inArray(modifierGroups.restaurantId, restaurantIds)),
    db.select().from(modifierOptions).where(inArray(modifierOptions.restaurantId, restaurantIds)),
  ]);
  const variantsByItem = new Map<string, VariantRow[]>();
  for (const v of variants)
    variantsByItem.set(v.itemId, [...(variantsByItem.get(v.itemId) ?? []), v]);
  const groupIdsByItem = new Map<string, string[]>();
  for (const l of links)
    groupIdsByItem.set(l.itemId, [...(groupIdsByItem.get(l.itemId) ?? []), l.groupId]);
  return {
    items: new Map(items.map((i) => [i.id, i])),
    categories: new Map(categories.map((c) => [c.id, c])),
    variantsByItem,
    groupIdsByItem,
    groups: new Map(groups.map((g) => [g.id, g])),
    options: new Map(options.map((o) => [o.id, o])),
  };
}

// ---------- one line ----------

export interface LineSelection {
  item: ItemRow;
  variant: VariantRow | null;
  options: OptionRow[];
  unitPriceOre: number;
}

export type SelectionResult =
  | ({ ok: true } & LineSelection)
  | {
      ok: false;
      code: 'ITEM_UNAVAILABLE' | 'MODIFIER_INVALID';
      reason: string;
      groupId?: string;
      item: ItemRow | null;
    };

/**
 * Validates an item configuration against the live menu and prices it. `at` checks sold-out
 * marks and category time windows; `fulfilment` checks the item is offered for it. Both are
 * optional at add time (the cart re-checks them for the chosen time and mode).
 */
export function selectLine(
  menu: MenuData,
  restaurantId: string,
  itemId: string,
  variantId: string | null,
  optionIds: readonly string[],
  check: { at?: Date; fulfilment?: Fulfilment } = {},
): SelectionResult {
  const item = menu.items.get(itemId);
  const fail = (code: 'ITEM_UNAVAILABLE' | 'MODIFIER_INVALID', reason: string, groupId?: string) =>
    ({ ok: false, code, reason, item: item ?? null, ...(groupId ? { groupId } : {}) }) as const;
  if (!item || item.restaurantId !== restaurantId || item.deletedAt) {
    return fail('ITEM_UNAVAILABLE', 'REMOVED');
  }
  const category = menu.categories.get(item.categoryId);
  if (!category || category.deletedAt) return fail('ITEM_UNAVAILABLE', 'REMOVED');
  if (!item.isAvailable || !item.allergensDeclaredAt)
    return fail('ITEM_UNAVAILABLE', 'UNAVAILABLE');
  if (check.at) {
    if (item.soldOutUntil && item.soldOutUntil > check.at)
      return fail('ITEM_UNAVAILABLE', 'SOLD_OUT');
    if (!windowOpen(category.availableFrom, category.availableUntil, check.at)) {
      return fail('ITEM_UNAVAILABLE', 'OUTSIDE_HOURS');
    }
  }
  if (check.fulfilment === 'delivery' && !item.deliveryAllowed) {
    return fail('ITEM_UNAVAILABLE', 'NOT_FOR_DELIVERY');
  }
  if (check.fulfilment === 'pickup' && !item.pickupAllowed) {
    return fail('ITEM_UNAVAILABLE', 'NOT_FOR_PICKUP');
  }

  const variants = menu.variantsByItem.get(item.id) ?? [];
  let variant: VariantRow | null = null;
  if (variantId) {
    variant = variants.find((v) => v.id === variantId) ?? null;
    if (!variant) return fail('ITEM_UNAVAILABLE', 'VARIANT_REMOVED');
  } else if (variants.length > 0) {
    // Variants added after the line was: the default one applies (the price notice shows it).
    variant = variants.find((v) => v.isDefault) ?? variants[0]!;
  }

  const allowedGroups = new Set(menu.groupIdsByItem.get(item.id) ?? []);
  const chosen: OptionRow[] = [];
  for (const id of optionIds) {
    const option = menu.options.get(id);
    if (!option) return fail('MODIFIER_INVALID', 'OPTION_REMOVED');
    if (!allowedGroups.has(option.groupId)) return fail('MODIFIER_INVALID', 'OPTION_NOT_ALLOWED');
    if (!option.isAvailable) return fail('MODIFIER_INVALID', 'OPTION_UNAVAILABLE', option.groupId);
    chosen.push(option);
  }
  for (const groupId of allowedGroups) {
    const group = menu.groups.get(groupId);
    if (!group) continue;
    const n = chosen.filter((o) => o.groupId === groupId).length;
    if (n < group.minSelect) return fail('MODIFIER_INVALID', 'GROUP_MIN', groupId);
    if (n > group.maxSelect) return fail('MODIFIER_INVALID', 'GROUP_MAX', groupId);
  }
  const base = variant?.priceOre ?? item.basePriceOre;
  const unitPriceOre = base + chosen.reduce((sum, o) => sum + o.priceDeltaOre, 0);
  return { ok: true, item, variant, options: chosen, unitPriceOre };
}

// ---------- scheduling ----------

const SLOT_MS = SLOT_MINUTES * 60_000;

/**
 * 15-minute slots for a scheduled order: inside an opening interval of the service, at least
 * `leadMinutes` after the interval opens and after `at`, at most 7 days ahead.
 */
export function availableSlots(
  fulfilment: Fulfilment,
  hours: { weekly: WeeklyInterval[]; specials: SpecialEntry[] },
  at: Date,
  leadMinutes: number,
): Date[] {
  const lead = leadMinutes * 60_000;
  const horizon = at.getTime() + SCHEDULE_DAYS_AHEAD * 24 * 3600_000;
  const today = toCopenhagenParts(at).date;
  const intervals = concreteIntervals(
    fulfilment,
    today,
    SCHEDULE_DAYS_AHEAD + 1,
    hours.weekly,
    hours.specials,
  );
  const slots: Date[] = [];
  for (const i of intervals) {
    const from = Math.max(i.start.getTime() + lead, at.getTime() + lead);
    const first = Math.ceil(from / SLOT_MS) * SLOT_MS;
    for (let t = first; t <= i.end.getTime() && t <= horizon; t += SLOT_MS) slots.push(new Date(t));
  }
  return slots;
}

export function slotAvailable(
  slot: Date,
  fulfilment: Fulfilment,
  hours: { weekly: WeeklyInterval[]; specials: SpecialEntry[] },
  at: Date,
  leadMinutes: number,
): boolean {
  if (slot.getTime() % SLOT_MS !== 0) return false;
  return availableSlots(fulfilment, hours, at, leadMinutes).some(
    (s) => s.getTime() === slot.getTime(),
  );
}

// ---------- the cart ----------

export interface PricedLine {
  line: PricingLine;
  available: boolean;
  selection: LineSelection | null;
  item: ItemRow | null;
  unitPriceOre: number | null;
  lineTotalOre: number;
}

export interface PricedGroup {
  restaurant: Restaurant | null;
  restaurantId: string;
  prefs: PricingPrefs;
  lines: PricedLine[];
  subtotalOre: number;
  deliveryFeeOre: number;
  totalOre: number;
  minOrderOre: number | null;
  etaMin: number | null;
  etaMax: number | null;
  zoneId: string | null;
  issues: CartIssue[];
  orderable: boolean;
}

export interface CartQuote {
  groups: PricedGroup[];
  subtotalOre: number;
  deliveryFeeOre: number;
  totalOre: number;
  orderable: boolean;
}

/** Restaurant rows with whether the merchant is verified. */
async function loadRestaurants(db: DbOrTx, ids: string[]) {
  if (ids.length === 0) return new Map<string, { restaurant: Restaurant; verified: boolean }>();
  const rows = await db
    .select({ restaurant: restaurants, merchantStatus: merchants.status })
    .from(restaurants)
    .innerJoin(merchants, eq(merchants.id, restaurants.merchantId))
    .where(inArray(restaurants.id, ids));
  return new Map(
    rows.map((r) => [
      r.restaurant.id,
      { restaurant: r.restaurant, verified: r.merchantStatus === 'verified' },
    ]),
  );
}

/** Lead time for a fulfilment: the ETA (prep, plus zone extra and travel for delivery). */
export function leadMinutes(
  restaurant: Restaurant,
  fulfilment: Fulfilment,
  point: GeoPoint | null,
  extraMinutes = 0,
  speedKmh?: number,
) {
  const distance = point && restaurant.location ? distanceMeters(restaurant.location, point) : 0;
  return estimateEta(fulfilment, restaurant.currentPrepMinutes, distance, extraMinutes, speedKmh)
    .etaMin;
}

/**
 * Prices and validates every restaurant group of a cart. Groups come in the order of their first
 * line. Nothing is written.
 */
export async function priceCart(
  db: DbOrTx,
  input: {
    lines: PricingLine[];
    prefs: Map<string, PricingPrefs>;
    point: GeoPoint | null;
    at: Date;
  },
): Promise<CartQuote> {
  const { lines, point, at } = input;
  const restaurantIds = [...new Set(lines.map((l) => l.restaurantId))];
  const [restaurantRows, menu, hours, speed] = await Promise.all([
    loadRestaurants(db, restaurantIds),
    loadMenuData(db, restaurantIds, [...new Set(lines.map((l) => l.itemId))]),
    hoursFor(db, restaurantIds, at),
    getSetting(db, 'discovery.delivery_speed_kmh'),
  ]);

  const groups: PricedGroup[] = [];
  for (const restaurantId of restaurantIds) {
    const row = restaurantRows.get(restaurantId);
    const restaurant = row?.restaurant ?? null;
    const prefs = input.prefs.get(restaurantId) ?? {
      fulfilment: restaurant?.deliveryEnabled === false ? 'pickup' : 'delivery',
      scheduledFor: null,
      note: null,
    };
    const orderTime = prefs.scheduledFor ?? at;
    const issues: CartIssue[] = [];

    const priced: PricedLine[] = lines
      .filter((l) => l.restaurantId === restaurantId)
      .map((line) => {
        const s = selectLine(menu, restaurantId, line.itemId, line.variantId, line.optionIds, {
          at: orderTime,
          fulfilment: prefs.fulfilment,
        });
        if (!s.ok) {
          issues.push({
            code: s.code,
            lineId: line.id,
            reason: s.reason,
            ...(s.groupId ? { groupId: s.groupId } : {}),
          });
          return {
            line,
            available: false,
            selection: null,
            item: s.item,
            unitPriceOre: null,
            lineTotalOre: 0,
          };
        }
        if (line.priceSeenOre !== null && line.priceSeenOre !== s.unitPriceOre) {
          issues.push({
            code: 'PRICE_CHANGED',
            lineId: line.id,
            previousUnitPriceOre: line.priceSeenOre,
            unitPriceOre: s.unitPriceOre,
          });
        }
        return {
          line,
          available: true,
          selection: s,
          item: s.item,
          unitPriceOre: s.unitPriceOre,
          lineTotalOre: s.unitPriceOre * line.qty,
        };
      });
    const subtotalOre = priced.reduce((sum, l) => sum + l.lineTotalOre, 0);

    let deliveryFeeOre = 0;
    let minOrderOre: number | null = null;
    let zoneId: string | null = null;
    let eta: { etaMin: number; etaMax: number } | null = null;

    const visible =
      restaurant &&
      row!.verified &&
      (restaurant.status === 'live' || restaurant.status === 'paused');
    if (!restaurant || !visible) {
      issues.unshift({ code: 'RESTAURANT_UNAVAILABLE' });
    } else {
      // Fulfilment and address.
      let extraMinutes = 0;
      if (prefs.fulfilment === 'delivery') {
        if (!restaurant.deliveryEnabled) issues.unshift({ code: 'DELIVERY_UNAVAILABLE' });
        else if (!point) issues.unshift({ code: 'ADDRESS_REQUIRED' });
        else {
          const zone = await matchZone(db, restaurant.id, point);
          if (!zone) issues.unshift({ code: 'OUTSIDE_DELIVERY_ZONE' });
          else {
            zoneId = zone.id;
            deliveryFeeOre = zone.deliveryFeeOre;
            minOrderOre = zone.minOrderOre;
            extraMinutes = zone.extraMinutes;
            if (subtotalOre < zone.minOrderOre) {
              issues.push({ code: 'BELOW_MIN_ORDER', missingOre: zone.minOrderOre - subtotalOre });
            }
          }
        }
      } else if (!restaurant.pickupEnabled) {
        issues.unshift({ code: 'PICKUP_UNAVAILABLE' });
      }

      // Time: ASAP needs the service taking orders now; a slot must be available.
      const h = hours.get(restaurant.id)!;
      const paused =
        restaurant.status === 'paused' ||
        (restaurant.pausedUntil !== null && restaurant.pausedUntil > at);
      const lead = leadMinutes(restaurant, prefs.fulfilment, point, extraMinutes, speed);
      if (prefs.scheduledFor === null) {
        const status = computeStatus(
          { ...restaurant, deliveryEnabled: true, pickupEnabled: true },
          h.weekly,
          h.specials,
          at,
        );
        const service = status[prefs.fulfilment]!;
        if (paused) issues.unshift({ code: 'RESTAURANT_PAUSED' });
        else if (!service.acceptingOrders) {
          issues.unshift({ code: 'RESTAURANT_CLOSED', nextOpenAt: service.nextOpenAt });
        }
        eta = estimateEta(
          prefs.fulfilment,
          restaurant.currentPrepMinutes,
          point && restaurant.location && prefs.fulfilment === 'delivery'
            ? distanceMeters(restaurant.location, point)
            : 0,
          extraMinutes,
          speed,
        );
      } else {
        if (paused && !restaurant.acceptScheduledWhenPaused) {
          issues.unshift({ code: 'RESTAURANT_PAUSED' });
        } else if (!slotAvailable(prefs.scheduledFor, prefs.fulfilment, h, at, lead)) {
          issues.unshift({ code: 'SLOT_UNAVAILABLE' });
        }
      }
    }

    const totalOre = subtotalOre + deliveryFeeOre;
    groups.push({
      restaurant,
      restaurantId,
      prefs,
      lines: priced,
      subtotalOre,
      deliveryFeeOre,
      totalOre,
      minOrderOre,
      etaMin: eta?.etaMin ?? null,
      etaMax: eta?.etaMax ?? null,
      zoneId,
      issues,
      orderable: priced.length > 0 && issues.every((i) => INFORMATIONAL_ISSUES.has(i.code)),
    });
  }

  const sum = (f: (g: PricedGroup) => number) => groups.reduce((s, g) => s + f(g), 0);
  return {
    groups,
    subtotalOre: sum((g) => g.subtotalOre),
    deliveryFeeOre: sum((g) => g.deliveryFeeOre),
    totalOre: sum((g) => g.totalOre),
    orderable: groups.length > 0 && groups.every((g) => g.orderable),
  };
}

/** Restaurant + merchant-verified check for adding items (visible like the public menu). */
export async function orderableRestaurant(db: DbOrTx, restaurantId: string) {
  const [row] = await db
    .select({ restaurant: restaurants })
    .from(restaurants)
    .innerJoin(merchants, eq(merchants.id, restaurants.merchantId))
    .where(
      and(
        eq(restaurants.id, restaurantId),
        inArray(restaurants.status, ['live', 'paused']),
        eq(merchants.status, 'verified'),
      ),
    )
    .limit(1);
  return row?.restaurant ?? null;
}
