import { AGE_RESTRICTED_SETTING } from '../config/settings.js';
import { getSetting } from './settings.service.js';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { SCHEDULE_DAYS_AHEAD, SLOT_MINUTES } from '../config/cart.js';
import type { ComboChoicePick } from '../config/combos.js';
import type { OrderOfferSnapshot } from '../config/offers.js';
import {
  comboSlotChoices,
  comboSlots,
  combos as combosTable,
  type Combo,
  type ComboSlot,
  type ComboSlotChoice,
} from '../models/combos.js';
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
import { allocateProportional } from '../utils/vat.js';
import { toCopenhagenParts } from '../utils/time.js';
import { estimateEta, hoursFor } from './discovery.service.js';
import {
  computeStatus,
  concreteIntervals,
  type SpecialEntry,
  type WeeklyInterval,
} from './hours.js';
import { windowOpen } from './menu.service.js';
import { loadOfferBook } from './offer-book.service.js';
import { discountedOre, NO_OFFERS, offersAt, type OfferBook } from './offer-price.js';
import { matchZone } from './zone.service.js';

/*
 * Pricing and validation of a cart (F12 §3), shared with checkout (F13) so the cart total is
 * always what checkout charges. Prices come from the live menu, never from the cart:
 * unit price = variant price (or the item's base price) + the chosen options' deltas; × qty.
 * F42: an offer running at the order's time lowers the variant or base price, never the options.
 * A combo line (F28): the combo price + the picked parts' supplements; × qty.
 * All amounts are integer øre including VAT.
 */

export interface PricingLine {
  id: string;
  restaurantId: string;
  /** An item line; null for a combo line. */
  itemId: string | null;
  variantId: string | null;
  optionIds: string[];
  /** F28: a combo line and its picked parts. */
  comboId: string | null;
  comboChoices: ComboChoicePick[] | null;
  qty: number;
  note: string | null;
  /** The unit price the customer last saw (PRICE_CHANGED notice); null = unknown. */
  priceSeenOre: number | null;
  /** F39: who in a group order it is for (null: the cart's owner). */
  participantId?: string | null;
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
  /** F42: the offer whose price the customer saw is over (with reason OFFER_ENDED). */
  offer?: { nameDa: string; nameEn: string | null };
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
  /** F37: items with an age limit can be ordered online (platform setting). */
  ageRestrictedAllowed: boolean;
  /** F42: offers on these items, judged for the time a line is priced for. */
  offers: OfferBook;
}

/** F37: the highest age limit, or null when nothing has one. */
export const strictestAge = (ages: readonly (number | null | undefined)[]): number | null =>
  ages.reduce<number | null>((max, a) => (a && a > (max ?? 0) ? a : max), null);

/** Everything needed to price lines of these items at `at` or later (one query per table). */
export async function loadMenuData(
  db: DbOrTx,
  restaurantIds: string[],
  itemIds: string[],
  at: Date,
): Promise<MenuData> {
  const empty: MenuData = {
    items: new Map(),
    categories: new Map(),
    variantsByItem: new Map(),
    groupIdsByItem: new Map(),
    groups: new Map(),
    options: new Map(),
    ageRestrictedAllowed: false,
    offers: NO_OFFERS,
  };
  if (itemIds.length === 0 || restaurantIds.length === 0) return empty;
  const items = await db.select().from(menuItems).where(inArray(menuItems.id, itemIds));
  const categoryIds = [...new Set(items.map((i) => i.categoryId))];
  const categories = await (categoryIds.length
    ? db.select().from(menuCategories).where(inArray(menuCategories.id, categoryIds))
    : Promise.resolve([]));
  const variants = await db
    .select()
    .from(itemVariants)
    .where(inArray(itemVariants.itemId, itemIds))
    .orderBy(asc(itemVariants.sort), asc(itemVariants.createdAt));
  const links = await db
    .select()
    .from(menuItemModifierGroups)
    .where(inArray(menuItemModifierGroups.itemId, itemIds))
    .orderBy(asc(menuItemModifierGroups.sort));
  const groups = await db
    .select()
    .from(modifierGroups)
    .where(inArray(modifierGroups.restaurantId, restaurantIds));
  const options = await db
    .select()
    .from(modifierOptions)
    .where(inArray(modifierOptions.restaurantId, restaurantIds));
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
    ageRestrictedAllowed: (await getSetting(db, AGE_RESTRICTED_SETTING)) === 1,
    offers: await loadOfferBook(db, { restaurantIds, itemIds, at }),
  };
}

// ---------- one line ----------

export interface LineSelection {
  item: ItemRow;
  variant: VariantRow | null;
  options: OptionRow[];
  /** What one costs: the offer price if an offer runs at the checked time. */
  unitPriceOre: number;
  /** F42: what one costs without the offer; null when no offer applies. */
  normalUnitPriceOre: number | null;
  offer: OrderOfferSnapshot | null;
  /** When that offer (or its hours today) ends. */
  offerEndsAt: Date | null;
  /** Coupons count this line (not for an item on offer, unless the offer allows it). */
  couponEligible: boolean;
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
export interface LineCheck {
  at?: Date;
  /** F42: price it for this time instead of `at` (a cart scheduled for later). */
  priceAt?: Date;
  fulfilment?: Fulfilment;
}

/**
 * Whether an item can be ordered (no modifiers involved): it exists in this restaurant, is not
 * deleted, available, allergen-declared, not sold out and inside its category's time window at
 * `at`, and offered for `fulfilment`. Returns the reason otherwise.
 */
export function itemAvailability(
  menu: MenuData,
  restaurantId: string,
  itemId: string,
  check: LineCheck = {},
): { ok: true; item: ItemRow } | { ok: false; reason: string; item: ItemRow | null } {
  const item = menu.items.get(itemId);
  const fail = (reason: string) => ({ ok: false, reason, item: item ?? null }) as const;
  if (!item || item.restaurantId !== restaurantId || item.deletedAt) return fail('REMOVED');
  const category = menu.categories.get(item.categoryId);
  if (!category || category.deletedAt) return fail('REMOVED');
  if (!item.isAvailable || !item.allergensDeclaredAt) return fail('UNAVAILABLE');
  if (item.minAge && !menu.ageRestrictedAllowed) return fail('AGE_RESTRICTED');
  if (check.at) {
    if (item.soldOutUntil && item.soldOutUntil > check.at) return fail('SOLD_OUT');
    if (!windowOpen(category.availableFrom, category.availableUntil, check.at)) {
      return fail('OUTSIDE_HOURS');
    }
  }
  if (check.fulfilment === 'delivery' && !item.deliveryAllowed) return fail('NOT_FOR_DELIVERY');
  if (check.fulfilment === 'pickup' && !item.pickupAllowed) return fail('NOT_FOR_PICKUP');
  return { ok: true, item };
}

export function selectLine(
  menu: MenuData,
  restaurantId: string,
  itemId: string,
  variantId: string | null,
  optionIds: readonly string[],
  check: LineCheck = {},
): SelectionResult {
  const available = itemAvailability(menu, restaurantId, itemId, check);
  const fail = (code: 'ITEM_UNAVAILABLE' | 'MODIFIER_INVALID', reason: string, groupId?: string) =>
    ({ ok: false, code, reason, item: available.item, ...(groupId ? { groupId } : {}) }) as const;
  if (!available.ok) return fail('ITEM_UNAVAILABLE', available.reason);
  const item = available.item;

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
  const extras = chosen.reduce((sum, o) => sum + o.priceDeltaOre, 0);
  return {
    ok: true,
    item,
    variant,
    options: chosen,
    ...unitPrice(menu, item, variant, extras, check.priceAt ?? check.at),
  };
}

/**
 * The price of one item with its options (F42: at `at`, with the best offer running then). Only
 * the item or size is discounted. Options that take money off can at most make it free.
 */
export function unitPrice(
  menu: Pick<MenuData, 'offers'>,
  item: Pick<ItemRow, 'id' | 'basePriceOre'>,
  variant: Pick<VariantRow, 'id' | 'priceOre'> | null,
  extrasOre: number,
  at: Date | undefined,
): Pick<
  LineSelection,
  'unitPriceOre' | 'normalUnitPriceOre' | 'offer' | 'offerEndsAt' | 'couponEligible'
> {
  const base = variant?.priceOre ?? item.basePriceOre;
  const normal = base + extrasOre;
  const found = at ? offersAt(menu.offers, at).price(item.id, variant?.id ?? null, base) : null;
  const unitPriceOre = found ? Math.max(0, found.priceOre + extrasOre) : normal;
  if (!found || unitPriceOre >= normal) {
    return {
      unitPriceOre: normal,
      normalUnitPriceOre: null,
      offer: null,
      offerEndsAt: null,
      couponEligible: true,
    };
  }
  const before = found.beforeOre === null ? null : found.beforeOre + extrasOre;
  return {
    unitPriceOre,
    normalUnitPriceOre: normal,
    offer: {
      offerId: found.offer.id,
      nameDa: found.offer.nameDa,
      nameEn: found.offer.nameEn,
      kind: found.offer.kind,
      percent: found.offer.percent,
      beforeUnitPriceOre: before !== null && before > unitPriceOre ? before : null,
    },
    offerEndsAt: found.endsAt,
    couponEligible: found.offer.combineWithCoupons,
  };
}

/** F42: the offer that explains why a line now costs more than the customer saw, if one does. */
function endedOffer(menu: MenuData, s: LineSelection, seenOre: number) {
  if (s.offer || seenOre >= s.unitPriceOre) return undefined;
  const base = s.variant?.priceOre ?? s.item.basePriceOre;
  const extras = s.unitPriceOre - base;
  return menu.offers.offers.find((o) => {
    const price = discountedOre(o, s.item.id, s.variant?.id ?? null, base);
    return price !== null && Math.max(0, price + extras) === seenOre;
  });
}

// ---------- combos (F28) ----------

export interface ComboData {
  combos: Map<string, Combo>;
  /** Slots per combo, in their order. */
  slotsByCombo: Map<string, ComboSlot[]>;
  /** Choices per slot, in their order. */
  choicesBySlot: Map<string, ComboSlotChoice[]>;
}

/** Combos with their slots and choices (three queries). */
export async function loadComboData(db: DbOrTx, comboIds: string[]): Promise<ComboData> {
  const data: ComboData = { combos: new Map(), slotsByCombo: new Map(), choicesBySlot: new Map() };
  if (comboIds.length === 0) return data;
  const rows = await db.select().from(combosTable).where(inArray(combosTable.id, comboIds));
  const slots = rows.length
    ? await db
        .select()
        .from(comboSlots)
        .where(
          inArray(
            comboSlots.comboId,
            rows.map((c) => c.id),
          ),
        )
        .orderBy(asc(comboSlots.sort), asc(comboSlots.id))
    : [];
  const choices = slots.length
    ? await db
        .select()
        .from(comboSlotChoices)
        .where(
          inArray(
            comboSlotChoices.slotId,
            slots.map((s) => s.id),
          ),
        )
        .orderBy(asc(comboSlotChoices.sort), asc(comboSlotChoices.id))
    : [];
  for (const c of rows) data.combos.set(c.id, c);
  for (const sl of slots)
    data.slotsByCombo.set(sl.comboId, [...(data.slotsByCombo.get(sl.comboId) ?? []), sl]);
  for (const ch of choices)
    data.choicesBySlot.set(ch.slotId, [...(data.choicesBySlot.get(ch.slotId) ?? []), ch]);
  return data;
}

/** The menu items a combo's choices offer (to load with `loadMenuData`). */
export const comboItemIds = (data: ComboData) => [
  ...new Set([...data.choicesBySlot.values()].flat().map((c) => c.itemId)),
];

export interface ComboComponent {
  slot: ComboSlot;
  choice: ComboSlotChoice;
  item: ItemRow;
  variant: VariantRow | null;
  qty: number;
}

export interface ComboSelection {
  combo: Combo;
  components: ComboComponent[];
  unitPriceOre: number;
}

export type ComboResult =
  | ({ ok: true } & ComboSelection)
  | {
      ok: false;
      code: 'ITEM_UNAVAILABLE' | 'MODIFIER_INVALID';
      reason: string;
      /** The slot concerned. */
      groupId?: string;
      combo: Combo | null;
    };

/**
 * Validates a combo and the parts picked for it against the live menu, and prices it: the combo
 * price plus each part's supplement × its quantity. Slot rules fail with `MODIFIER_INVALID`
 * (SLOT_MIN, SLOT_MAX, CHOICE_REMOVED, REPEAT_NOT_ALLOWED); a part that cannot be ordered fails
 * the line with `ITEM_UNAVAILABLE` and the part's reason (e.g. SOLD_OUT).
 */
export function selectCombo(
  menu: MenuData,
  data: ComboData,
  restaurantId: string,
  comboId: string,
  picks: readonly ComboChoicePick[],
  check: LineCheck = {},
): ComboResult {
  const combo = data.combos.get(comboId);
  const fail = (code: 'ITEM_UNAVAILABLE' | 'MODIFIER_INVALID', reason: string, groupId?: string) =>
    ({ ok: false, code, reason, combo: combo ?? null, ...(groupId ? { groupId } : {}) }) as const;
  if (!combo || combo.restaurantId !== restaurantId || combo.deletedAt) {
    return fail('ITEM_UNAVAILABLE', 'REMOVED');
  }
  if (!combo.isAvailable) return fail('ITEM_UNAVAILABLE', 'UNAVAILABLE');
  const slots = data.slotsByCombo.get(combo.id) ?? [];
  const components: ComboComponent[] = [];
  for (const pick of picks) {
    const slot = slots.find((sl) => sl.id === pick.slotId);
    const choice =
      slot && (data.choicesBySlot.get(slot.id) ?? []).find((c) => c.id === pick.choiceId);
    if (!slot || !choice) return fail('MODIFIER_INVALID', 'CHOICE_REMOVED', slot?.id);
    const repeated = pick.qty > 1 || components.some((c) => c.choice.id === choice.id);
    if (repeated && !slot.allowRepeat)
      return fail('MODIFIER_INVALID', 'REPEAT_NOT_ALLOWED', slot.id);
    const part = itemAvailability(menu, restaurantId, choice.itemId, check);
    if (!part.ok) return fail('ITEM_UNAVAILABLE', part.reason, slot.id);
    const variants = menu.variantsByItem.get(part.item.id) ?? [];
    let variant: VariantRow | null = null;
    if (choice.variantId) {
      variant = variants.find((v) => v.id === choice.variantId) ?? null;
      if (!variant) return fail('ITEM_UNAVAILABLE', 'VARIANT_REMOVED', slot.id);
    } else if (variants.length > 0) {
      variant = variants.find((v) => v.isDefault) ?? variants[0]!;
    }
    components.push({ slot, choice, item: part.item, variant, qty: pick.qty });
  }
  for (const slot of slots) {
    const n = components.filter((c) => c.slot.id === slot.id).reduce((sum, c) => sum + c.qty, 0);
    if (n < slot.minSelect) return fail('MODIFIER_INVALID', 'SLOT_MIN', slot.id);
    if (n > slot.maxSelect) return fail('MODIFIER_INVALID', 'SLOT_MAX', slot.id);
  }
  // Parts in slot order, then as picked.
  components.sort((a, b) => slots.indexOf(a.slot) - slots.indexOf(b.slot));
  const unitPriceOre =
    combo.priceOre + components.reduce((sum, c) => sum + c.choice.supplementOre * c.qty, 0);
  return { ok: true, combo, components, unitPriceOre };
}

/**
 * A combo line's gross split across its parts' VAT rates, in proportion to what the parts cost
 * on their own (variant or base price × quantity); D18 largest remainder (⚖️ accountant).
 */
export function comboVatParts(components: ComboComponent[], lineTotalOre: number) {
  const weights = components.map((c) => ({
    rateBp: c.item.vatRateBp,
    grossOre: (c.variant?.priceOre ?? c.item.basePriceOre) * c.qty,
  }));
  return [...allocateProportional(lineTotalOre, weights)]
    .map(([rateBp, grossOre]) => ({ rateBp, grossOre }))
    .sort((a, b) => b.rateBp - a.rateBp);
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

/** F37: the age limit of a priced line (a combo: its strictest part). */
export const lineMinAge = (l: Pick<PricedLine, 'item' | 'comboSelection'>) =>
  l.comboSelection
    ? strictestAge(l.comboSelection.components.map((c) => c.item.minAge))
    : (l.item?.minAge ?? null);

export interface PricedLine {
  line: PricingLine;
  available: boolean;
  /** Item lines: the priced configuration. */
  selection: LineSelection | null;
  item: ItemRow | null;
  /** F28 combo lines: the combo (null when it is gone) and, when orderable, the priced parts. */
  combo: Combo | null;
  comboSelection: ComboSelection | null;
  unitPriceOre: number | null;
  lineTotalOre: number;
  /** The line total per VAT rate (one rate for an item; a combo may span several). */
  vatParts: { rateBp: number; grossOre: number }[];
  /** F42: whether coupons count this line. */
  couponEligible: boolean;
}

export interface PricedGroup {
  restaurant: Restaurant | null;
  restaurantId: string;
  prefs: PricingPrefs;
  lines: PricedLine[];
  subtotalOre: number;
  /** F42: the part of the subtotal coupons count (without items on offer, unless allowed). */
  couponSubtotalOre: number;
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
  const comboData = await loadComboData(db, [
    ...new Set(lines.flatMap((l) => (l.comboId ? [l.comboId] : []))),
  ]);
  const itemIds = new Set([
    ...lines.flatMap((l) => (l.itemId ? [l.itemId] : [])),
    ...comboItemIds(comboData),
  ]);
  const restaurantRows = await loadRestaurants(db, restaurantIds);
  const menu = await loadMenuData(db, restaurantIds, [...itemIds], at);
  const hours = await hoursFor(db, restaurantIds, at);
  const speed = await getSetting(db, 'discovery.delivery_speed_kmh');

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
      .map((line): PricedLine => {
        const check = { at: orderTime, fulfilment: prefs.fulfilment };
        const unavailable = (
          s: { code: IssueCode; reason: string; groupId?: string },
          parts: Pick<PricedLine, 'item' | 'combo'>,
        ): PricedLine => {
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
            comboSelection: null,
            ...parts,
            unitPriceOre: null,
            lineTotalOre: 0,
            vatParts: [],
            couponEligible: true,
          };
        };
        const priceNotice = (unitPriceOre: number, s?: LineSelection) => {
          if (line.priceSeenOre !== null && line.priceSeenOre !== unitPriceOre) {
            const ended = s && endedOffer(menu, s, line.priceSeenOre);
            issues.push({
              code: 'PRICE_CHANGED',
              lineId: line.id,
              previousUnitPriceOre: line.priceSeenOre,
              unitPriceOre,
              ...(ended
                ? {
                    reason: 'OFFER_ENDED',
                    offer: { nameDa: ended.nameDa, nameEn: ended.nameEn },
                  }
                : {}),
            });
          }
        };
        if (line.comboId) {
          const c = selectCombo(
            menu,
            comboData,
            restaurantId,
            line.comboId,
            line.comboChoices ?? [],
            check,
          );
          if (!c.ok) return unavailable(c, { item: null, combo: c.combo });
          priceNotice(c.unitPriceOre);
          const lineTotalOre = c.unitPriceOre * line.qty;
          return {
            line,
            available: true,
            selection: null,
            item: null,
            combo: c.combo,
            comboSelection: c,
            unitPriceOre: c.unitPriceOre,
            lineTotalOre,
            vatParts: comboVatParts(c.components, lineTotalOre),
            // Combos have their own price; offers on their parts do not touch it.
            couponEligible: true,
          };
        }
        const s = selectLine(
          menu,
          restaurantId,
          line.itemId ?? '',
          line.variantId,
          line.optionIds,
          check,
        );
        if (!s.ok) return unavailable(s, { item: s.item, combo: null });
        priceNotice(s.unitPriceOre, s);
        const lineTotalOre = s.unitPriceOre * line.qty;
        return {
          line,
          available: true,
          selection: s,
          item: s.item,
          combo: null,
          comboSelection: null,
          unitPriceOre: s.unitPriceOre,
          lineTotalOre,
          vatParts: [{ rateBp: s.item.vatRateBp, grossOre: lineTotalOre }],
          couponEligible: s.couponEligible,
        };
      });
    const subtotalOre = priced.reduce((sum, l) => sum + l.lineTotalOre, 0);
    const couponSubtotalOre = priced.reduce(
      (sum, l) => sum + (l.couponEligible ? l.lineTotalOre : 0),
      0,
    );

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
      couponSubtotalOre,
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
