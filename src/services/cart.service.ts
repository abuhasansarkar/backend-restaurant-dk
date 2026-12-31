import { getSetting } from './settings.service.js';
import { and, asc, count, eq, inArray, isNull, lte, ne, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  CART_QTY,
  CART_TTL_DAYS,
  MAX_CART_LINES,
  MAX_RESTAURANTS_SETTING,
} from '../config/cart.js';
import type { ComboChoicePick } from '../config/combos.js';
import { customerAddresses } from '../models/addresses.js';
import {
  cartItems,
  cartRestaurantPrefs,
  carts,
  groupOrderParticipants,
  groupOrders,
  type Cart,
  type CartAddress,
  type CartItem,
  type Fulfilment,
  type GroupOrder,
  type GroupOrderParticipant,
} from '../models/cart.js';
import type { Media } from '../models/media.js';
import { combos } from '../models/combos.js';
import { menuItems } from '../models/menu.js';
import { customers } from '../models/users.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { randomToken, sha256 } from '../utils/crypto.js';
import { AppError, Errors } from '../utils/errors.js';
import type {
  AddCartItemBody,
  CartAddressBody,
  CartPrefsBody,
  UpdateCartItemBody,
} from '../validators/cart.validators.js';
import type { AddressService } from './address.service.js';
import { hoursFor } from './discovery.service.js';
import { attachedMedia } from './media.service.js';
import {
  availableSlots,
  comboItemIds,
  leadMinutes,
  loadComboData,
  loadMenuData,
  orderableRestaurant,
  priceCart,
  selectCombo,
  selectLine,
  slotAvailable,
  type CartQuote,
  type PricingPrefs,
} from './pricing.service.js';
import { matchZone } from './zone.service.js';

/** Who the cart belongs to: the signed-in user, or the holder of the guest cookie. */
export type CartOwner =
  { kind: 'customer'; userId: string } | { kind: 'guest'; token: string | undefined };

export const CartErrors = {
  restaurantLimit: (max: number) =>
    new AppError(
      'CART_RESTAURANT_LIMIT',
      409,
      `A cart can hold items from at most ${max} restaurants`,
      {
        max,
      },
    ),
  lineLimit: () =>
    new AppError('CART_LINE_LIMIT', 409, `A cart can hold at most ${MAX_CART_LINES} lines`, {
      max: MAX_CART_LINES,
    }),
  qtyLimit: () =>
    new AppError('CART_QTY_LIMIT', 409, `At most ${CART_QTY.max} of one line`, {
      max: CART_QTY.max,
    }),
  itemNotFound: () => new AppError('ITEM_NOT_FOUND', 404, 'This item is not on the menu'),
  comboNotFound: () => new AppError('COMBO_NOT_FOUND', 404, 'This combo is not on the menu'),
  itemUnavailable: (reason: string) =>
    new AppError('ITEM_UNAVAILABLE', 409, 'This item cannot be ordered right now', { reason }),
  modifier: (reason: string, groupId?: string) =>
    new AppError('MODIFIER_RULE_VIOLATION', 400, 'The chosen options do not fit the item', {
      reason,
      ...(groupId ? { groupId } : {}),
    }),
  /** F28: the picked parts do not fit the combo's slots (`groupId` = the slot). */
  comboChoices: (reason: string, slotId?: string) =>
    new AppError('COMBO_CHOICE_INVALID', 400, 'The chosen parts do not fit the combo', {
      reason,
      ...(slotId ? { slotId } : {}),
    }),
  notInCart: () => new AppError('NOT_IN_CART', 404, 'This restaurant has nothing in the cart'),
  slot: () => new AppError('SLOT_UNAVAILABLE', 409, 'This time cannot be booked'),
  fulfilment: (fulfilment: Fulfilment) =>
    new AppError(
      fulfilment === 'delivery' ? 'DELIVERY_UNAVAILABLE' : 'PICKUP_UNAVAILABLE',
      409,
      `The restaurant does not offer ${fulfilment}`,
    ),
  signInRequired: () => new AppError('UNAUTHORIZED', 401, 'Sign in to use a saved address'),
};

const expiry = (now: Date) => new Date(now.getTime() + CART_TTL_DAYS * 24 * 3600_000);

/**
 * What a cart line holds: an item configuration, or a combo with its picked parts (F28).
 */
export type CartLineInput =
  | {
      itemId: string;
      comboId?: undefined;
      variantId: string | null;
      optionIds: string[];
      qty: number;
      note: string | null;
    }
  | { comboId: string; choices: ComboChoicePick[]; qty: number; note: string | null };

/** A validated request body as a cart line. */
export const cartLineInput = (body: AddCartItemBody): CartLineInput =>
  body.comboId
    ? {
        comboId: body.comboId,
        choices: body.choices ?? [],
        qty: body.qty,
        note: body.note ?? null,
      }
    : {
        itemId: body.itemId!,
        variantId: body.variantId ?? null,
        optionIds: body.optionIds,
        qty: body.qty,
        note: body.note ?? null,
      };

/** Combo parts in a stable order: the same picks in any order are the same line. */
const sortedPicks = (picks: readonly ComboChoicePick[]) =>
  [...picks].sort((a, b) =>
    a.slotId === b.slotId
      ? a.choiceId < b.choiceId
        ? -1
        : a.choiceId > b.choiceId
          ? 1
          : 0
      : a.slotId < b.slotId
        ? -1
        : 1,
  );

/** Same combo, same parts and note = same line (F28). */
export function comboConfigHash(
  comboId: string,
  picks: readonly ComboChoicePick[],
  note: string | null,
): string {
  const parts = sortedPicks(picks)
    .map((p) => `${p.slotId}:${p.choiceId}:${p.qty}`)
    .join(',');
  return sha256(['combo', comboId, parts, note ?? ''].join('|')).slice(0, 32);
}

/** F39: the same dish for another person in a group order is another line. */
const forParticipant = (hash: string, participantId: string | null) =>
  participantId ? sha256(`${hash}|${participantId}`).slice(0, 32) : hash;

/** The hash of a stored line with another note. */
const lineHash = (line: CartItem, note: string | null) =>
  forParticipant(
    line.comboId
      ? comboConfigHash(line.comboId, line.comboChoices ?? [], note)
      : configHash(line.itemId!, line.variantId, line.optionIds, note),
    line.participantId,
  );

/** A stored line as input again (guest-cart merge). */
const asInput = (line: CartItem): CartLineInput =>
  line.comboId
    ? { comboId: line.comboId, choices: line.comboChoices ?? [], qty: line.qty, note: line.note }
    : {
        itemId: line.itemId!,
        variantId: line.variantId,
        optionIds: line.optionIds,
        qty: line.qty,
        note: line.note,
      };

/** Same item, variant, options and note = same line. */
export function configHash(
  itemId: string,
  variantId: string | null,
  optionIds: readonly string[],
  note: string | null,
): string {
  return sha256(
    [itemId, variantId ?? '', [...optionIds].sort().join(','), note ?? ''].join('|'),
  ).slice(0, 32);
}

/** D5: max restaurants per checkout, overridable in app_settings without a deploy. */
export async function maxRestaurantsPerCheckout(db: DbOrTx): Promise<number> {
  return getSetting(db, MAX_RESTAURANTS_SETTING);
}

/** Deletes carts without a change for 7 days (worker, daily). */
export async function cleanupExpiredCarts(db: Db, now = new Date()): Promise<number> {
  const rows = await db.delete(carts).where(lte(carts.expiresAt, now)).returning({ id: carts.id });
  return rows.length;
}

export interface CartView {
  cart: Cart | null;
  quote: CartQuote;
  logos: Map<string, Media>;
  /** Dish photos by menu item id (for the cart's line thumbnails). */
  itemImages: Map<string, Media>;
  comboImages: Map<string, Media>;
  /** F39: group orders the owner started, with the people who joined. */
  groupOrders: { group: GroupOrder; participants: GroupOrderParticipant[] }[];
}

export function createCartService({ db, addresses }: { db: Db; addresses: AddressService }) {
  const ownerWhere = (owner: CartOwner) =>
    owner.kind === 'customer'
      ? eq(carts.customerId, owner.userId)
      : owner.token
        ? eq(carts.guestTokenHash, sha256(owner.token))
        : sql`false`;

  async function find(tx: DbOrTx, owner: CartOwner, now: Date, lock = false) {
    const q = tx
      .select()
      .from(carts)
      .where(and(ownerWhere(owner), sql`${carts.expiresAt} > ${now.toISOString()}::timestamptz`))
      .limit(1);
    const [cart] = lock ? await q.for('update') : await q;
    return cart ?? null;
  }

  /**
   * The owner's cart, created on first write (a new guest gets a token). An expired cart is
   * replaced. Locked for the rest of the transaction.
   */
  async function getOrCreate(tx: DbOrTx, owner: CartOwner, now: Date) {
    const existing = await find(tx, owner, now, true);
    if (existing) return { cart: existing, newGuestToken: undefined };
    let newGuestToken: string | undefined;
    if (owner.kind === 'customer') {
      // Staff accounts may order too: they get a customer row on their first cart.
      await tx.insert(customers).values({ userId: owner.userId }).onConflictDoNothing();
      await tx.delete(carts).where(eq(carts.customerId, owner.userId)); // an expired one
    } else {
      if (owner.token) await tx.delete(carts).where(eq(carts.guestTokenHash, sha256(owner.token)));
      newGuestToken = randomToken(32);
    }
    const [cart] = await tx
      .insert(carts)
      .values({
        ...(owner.kind === 'customer'
          ? { customerId: owner.userId }
          : { guestTokenHash: sha256(newGuestToken!) }),
        expiresAt: expiry(now),
      })
      .onConflictDoNothing()
      .returning();
    if (!cart) {
      // A concurrent request created it first.
      const again = await find(tx, owner, now, true);
      if (!again) throw Errors.conflict('Cart changed concurrently, try again');
      return { cart: again, newGuestToken: undefined };
    }
    return { cart, newGuestToken };
  }

  async function touch(tx: DbOrTx, cartId: string, now: Date) {
    await tx
      .update(carts)
      .set({ updatedAt: now, expiresAt: expiry(now) })
      .where(eq(carts.id, cartId));
  }

  async function quoteFor(tx: DbOrTx, cart: Cart | null, now: Date): Promise<CartQuote> {
    if (!cart) return priceCart(tx, { lines: [], prefs: new Map(), point: null, at: now });
    const items = await tx
      .select()
      .from(cartItems)
      .where(eq(cartItems.cartId, cart.id))
      .orderBy(asc(cartItems.createdAt), asc(cartItems.id));
    const prefs = await tx
      .select()
      .from(cartRestaurantPrefs)
      .where(eq(cartRestaurantPrefs.cartId, cart.id));
    return priceCart(tx, {
      lines: items,
      prefs: new Map(
        prefs.map((p) => [
          p.restaurantId,
          {
            fulfilment: p.fulfilment,
            scheduledFor: p.scheduledFor,
            note: p.note,
          } satisfies PricingPrefs,
        ]),
      ),
      point: cart.addressPoint,
      at: now,
    });
  }

  async function groupsOf(tx: DbOrTx, cart: Cart | null): Promise<CartView['groupOrders']> {
    if (!cart) return [];
    const groups = await tx
      .select()
      .from(groupOrders)
      .where(eq(groupOrders.cartId, cart.id))
      .orderBy(asc(groupOrders.createdAt));
    if (!groups.length) return [];
    const people = await tx
      .select()
      .from(groupOrderParticipants)
      .where(
        inArray(
          groupOrderParticipants.groupId,
          groups.map((g) => g.id),
        ),
      )
      .orderBy(asc(groupOrderParticipants.createdAt));
    return groups.map((group) => ({
      group,
      participants: people.filter((p) => p.groupId === group.id),
    }));
  }

  async function view(tx: DbOrTx, cart: Cart | null, now: Date): Promise<CartView> {
    const quote = await quoteFor(tx, cart, now);
    const itemIds = [
      ...new Set(
        quote.groups.flatMap((g) =>
          g.lines.map((l) => l.line.itemId).filter((id): id is string => !!id),
        ),
      ),
    ];
    const logos = await attachedMedia(
      tx,
      'restaurant_logo',
      quote.groups.map((g) => g.restaurantId),
    );
    const itemImages = await attachedMedia(tx, 'menu_item', itemIds);
    const comboImages = await attachedMedia(tx, 'combo', [
      ...new Set(
        quote.groups.flatMap((g) =>
          g.lines.map((l) => l.line.comboId).filter((id): id is string => !!id),
        ),
      ),
    ]);
    return { cart, quote, logos, itemImages, comboImages, groupOrders: await groupsOf(tx, cart) };
  }

  /** Runs a cart change in a transaction; returns the new state (and a new guest token). */
  async function change(
    owner: CartOwner,
    now: Date,
    run: (tx: DbOrTx, cart: Cart) => Promise<void>,
  ): Promise<CartView & { newGuestToken?: string }> {
    return db.transaction(async (tx) => {
      const { cart, newGuestToken } = await getOrCreate(tx, owner, now);
      await run(tx, cart);
      await touch(tx, cart.id, now);
      const [fresh] = await tx.select().from(carts).where(eq(carts.id, cart.id));
      return { ...(await view(tx, fresh!, now)), ...(newGuestToken ? { newGuestToken } : {}) };
    });
  }

  /** An existing cart for changes to lines or groups (404 when there is none). */
  async function changeExisting(
    owner: CartOwner,
    now: Date,
    run: (tx: DbOrTx, cart: Cart) => Promise<void>,
  ): Promise<CartView> {
    return db.transaction(async (tx) => {
      const cart = await find(tx, owner, now, true);
      if (!cart) throw Errors.notFound('Cart line');
      await run(tx, cart);
      await touch(tx, cart.id, now);
      return view(tx, cart, now);
    });
  }

  async function groupCount(tx: DbOrTx, cartId: string, restaurantId: string) {
    const [row] = await tx
      .select({ n: count() })
      .from(cartItems)
      .where(and(eq(cartItems.cartId, cartId), eq(cartItems.restaurantId, restaurantId)));
    return row?.n ?? 0;
  }

  /** Removes the group's preferences when its last line is gone. */
  async function dropEmptyGroup(tx: DbOrTx, cartId: string, restaurantId: string) {
    if ((await groupCount(tx, cartId, restaurantId)) === 0) {
      await tx
        .delete(cartRestaurantPrefs)
        .where(
          and(
            eq(cartRestaurantPrefs.cartId, cartId),
            eq(cartRestaurantPrefs.restaurantId, restaurantId),
          ),
        );
    }
  }

  /**
   * Adds a configuration to the cart: merged into an identical line, or a new line within the
   * limits. Shared by add and by the guest-cart merge.
   */
  /** Checks a combo and its parts (F28); returns what the line stores. */
  async function comboLine(
    tx: DbOrTx,
    input: { comboId: string; choices: ComboChoicePick[]; note: string | null },
    now: Date,
  ) {
    const [comboRow] = await tx
      .select({ restaurantId: combos.restaurantId })
      .from(combos)
      .where(and(eq(combos.id, input.comboId), isNull(combos.deletedAt)))
      .limit(1);
    if (!comboRow) throw CartErrors.comboNotFound();
    const restaurant = await orderableRestaurant(tx, comboRow.restaurantId);
    if (!restaurant) throw CartErrors.comboNotFound();
    const data = await loadComboData(tx, [input.comboId]);
    const menu = await loadMenuData(tx, [restaurant.id], comboItemIds(data), now);
    const picks = sortedPicks(input.choices);
    const c = selectCombo(menu, data, restaurant.id, input.comboId, picks, { at: now });
    if (!c.ok) {
      if (c.code === 'MODIFIER_INVALID') throw CartErrors.comboChoices(c.reason, c.groupId);
      if (c.reason === 'REMOVED' && !c.groupId) throw CartErrors.comboNotFound();
      if (c.reason === 'UNAVAILABLE' && !c.groupId) throw CartErrors.comboNotFound();
      throw CartErrors.itemUnavailable(c.reason);
    }
    return {
      restaurant,
      unitPriceOre: c.unitPriceOre,
      hash: comboConfigHash(input.comboId, picks, input.note),
      values: { itemId: null, comboId: input.comboId, comboChoices: picks },
    };
  }

  async function itemLine(
    tx: DbOrTx,
    cart: Cart,
    input: { itemId: string; variantId: string | null; optionIds: string[]; note: string | null },
    now: Date,
  ) {
    const [itemRow] = await tx
      .select({ restaurantId: menuItems.restaurantId })
      .from(menuItems)
      .where(and(eq(menuItems.id, input.itemId), isNull(menuItems.deletedAt)))
      .limit(1);
    if (!itemRow) throw CartErrors.itemNotFound();
    const restaurant = await orderableRestaurant(tx, itemRow.restaurantId);
    if (!restaurant) throw CartErrors.itemNotFound();

    const menu = await loadMenuData(tx, [restaurant.id], [input.itemId], now);
    // F42: the cart may already be for later; offers count at that time.
    const [prefs] = await tx
      .select({ scheduledFor: cartRestaurantPrefs.scheduledFor })
      .from(cartRestaurantPrefs)
      .where(
        and(
          eq(cartRestaurantPrefs.cartId, cart.id),
          eq(cartRestaurantPrefs.restaurantId, restaurant.id),
        ),
      )
      .limit(1);
    let variantId = input.variantId;
    if (!variantId) {
      const variants = menu.variantsByItem.get(input.itemId) ?? [];
      variantId = (variants.find((v) => v.isDefault) ?? variants[0])?.id ?? null;
    }
    const s = selectLine(menu, restaurant.id, input.itemId, variantId, input.optionIds, {
      at: now,
      priceAt: prefs?.scheduledFor ?? now,
    });
    if (!s.ok) {
      if (s.code === 'MODIFIER_INVALID') throw CartErrors.modifier(s.reason, s.groupId);
      if (s.reason === 'REMOVED' || s.reason === 'UNAVAILABLE') throw CartErrors.itemNotFound();
      throw CartErrors.itemUnavailable(s.reason);
    }

    return {
      restaurant,
      unitPriceOre: s.unitPriceOre,
      hash: configHash(input.itemId, variantId, input.optionIds, input.note),
      values: {
        itemId: input.itemId,
        variantId,
        optionIds: [...input.optionIds].sort(),
        comboId: null,
        comboChoices: null,
      },
    };
  }

  async function addLine(
    tx: DbOrTx,
    cart: Cart,
    input: CartLineInput,
    now: Date,
    /** F39: the person in a group order it is for (null: the cart's owner). */
    participantId: string | null = null,
  ): Promise<CartItem> {
    const { restaurant, unitPriceOre, values, ...config } =
      input.comboId !== undefined
        ? await comboLine(tx, input, now)
        : await itemLine(tx, cart, input, now);
    const hash = forParticipant(config.hash, participantId);
    const [existing] = await tx
      .select()
      .from(cartItems)
      .where(
        and(
          eq(cartItems.cartId, cart.id),
          eq(cartItems.restaurantId, restaurant.id),
          eq(cartItems.configHash, hash),
        ),
      )
      .limit(1);
    if (existing) {
      const qty = existing.qty + input.qty;
      if (qty > CART_QTY.max) throw CartErrors.qtyLimit();
      const [updated] = await tx
        .update(cartItems)
        .set({ qty, priceSeenOre: unitPriceOre, updatedAt: now })
        .where(eq(cartItems.id, existing.id))
        .returning();
      return updated!;
    }

    const lines = await tx
      .select({ restaurantId: cartItems.restaurantId })
      .from(cartItems)
      .where(eq(cartItems.cartId, cart.id));
    if (lines.length >= MAX_CART_LINES) throw CartErrors.lineLimit();
    const others = new Set(lines.map((l) => l.restaurantId).filter((id) => id !== restaurant.id));
    const max = await maxRestaurantsPerCheckout(tx);
    if (!lines.some((l) => l.restaurantId === restaurant.id) && others.size >= max) {
      throw CartErrors.restaurantLimit(max);
    }
    await tx
      .insert(cartRestaurantPrefs)
      .values({
        cartId: cart.id,
        restaurantId: restaurant.id,
        fulfilment: restaurant.deliveryEnabled ? 'delivery' : 'pickup',
      })
      .onConflictDoNothing();
    const [line] = await tx
      .insert(cartItems)
      .values({
        cartId: cart.id,
        restaurantId: restaurant.id,
        ...values,
        qty: input.qty,
        note: input.note,
        configHash: hash,
        priceSeenOre: unitPriceOre,
        participantId,
      })
      .returning();
    return line!;
  }

  async function ownLine(tx: DbOrTx, cart: Cart, lineId: string) {
    const [line] = await tx
      .select()
      .from(cartItems)
      .where(and(eq(cartItems.id, lineId), eq(cartItems.cartId, cart.id)))
      .limit(1);
    if (!line) throw Errors.notFound('Cart line');
    return line;
  }

  /** Another quantity or note; a note that makes it identical to another line merges them. */
  async function updateLine(
    tx: DbOrTx,
    cart: Cart,
    line: CartItem,
    body: UpdateCartItemBody,
    now: Date,
  ) {
    const note = body.note !== undefined ? body.note : line.note;
    const qty = body.qty ?? line.qty;
    const hash = lineHash(line, note);
    if (hash !== line.configHash) {
      const [twin] = await tx
        .select()
        .from(cartItems)
        .where(
          and(
            eq(cartItems.cartId, cart.id),
            eq(cartItems.restaurantId, line.restaurantId),
            eq(cartItems.configHash, hash),
            ne(cartItems.id, line.id),
          ),
        )
        .limit(1);
      if (twin) {
        if (twin.qty + qty > CART_QTY.max) throw CartErrors.qtyLimit();
        await tx
          .update(cartItems)
          .set({ qty: twin.qty + qty, updatedAt: now })
          .where(eq(cartItems.id, twin.id));
        await tx.delete(cartItems).where(eq(cartItems.id, line.id));
        return;
      }
    }
    await tx
      .update(cartItems)
      .set({ qty, note, configHash: hash, updatedAt: now })
      .where(eq(cartItems.id, line.id));
  }

  async function removeLine(tx: DbOrTx, cart: Cart, line: CartItem) {
    await tx.delete(cartItems).where(eq(cartItems.id, line.id));
    await dropEmptyGroup(tx, cart.id, line.restaurantId);
  }

  /**
   * F39: a guest host signs in. Their group orders and the others' lines move to the customer's
   * cart, unless that cart already has one for the restaurant or no room for another restaurant.
   */
  async function moveGroupOrders(tx: DbOrTx, from: Cart, to: Cart) {
    const max = await maxRestaurantsPerCheckout(tx);
    for (const { group, participants } of await groupsOf(tx, from)) {
      const [taken] = await tx
        .select({ id: groupOrders.id })
        .from(groupOrders)
        .where(
          and(eq(groupOrders.cartId, to.id), eq(groupOrders.restaurantId, group.restaurantId)),
        );
      const lines = await tx
        .select({ id: cartItems.restaurantId })
        .from(cartItems)
        .where(and(eq(cartItems.cartId, to.id), ne(cartItems.restaurantId, group.restaurantId)));
      if (taken || new Set(lines.map((l) => l.id)).size >= max) continue; // gone with the guest cart
      await tx.update(groupOrders).set({ cartId: to.id }).where(eq(groupOrders.id, group.id));
      if (!participants.length) continue;
      const moved = await tx
        .update(cartItems)
        .set({ cartId: to.id })
        .where(
          and(
            eq(cartItems.cartId, from.id),
            inArray(
              cartItems.participantId,
              participants.map((p) => p.id),
            ),
          ),
        )
        .returning({ id: cartItems.id });
      if (moved.length) {
        const [prefs] = await tx
          .select()
          .from(cartRestaurantPrefs)
          .where(
            and(
              eq(cartRestaurantPrefs.cartId, from.id),
              eq(cartRestaurantPrefs.restaurantId, group.restaurantId),
            ),
          );
        if (prefs) {
          await tx
            .insert(cartRestaurantPrefs)
            .values({ ...prefs, cartId: to.id })
            .onConflictDoNothing();
        }
      }
    }
  }

  async function restaurantInCart(tx: DbOrTx, cart: Cart, restaurantId: string) {
    if ((await groupCount(tx, cart.id, restaurantId)) === 0) throw CartErrors.notInCart();
    const restaurant = await orderableRestaurant(tx, restaurantId);
    if (!restaurant) throw CartErrors.notInCart();
    return restaurant;
  }

  return {
    /** The cart with live prices and issues. Shown PRICE_CHANGED notices are acknowledged. */
    async get(owner: CartOwner, now = new Date()): Promise<CartView> {
      const cart = await find(db, owner, now);
      const result = await view(db, cart, now);
      const changed = result.quote.groups
        .flatMap((g) => g.lines)
        .filter((l) => l.available && l.unitPriceOre !== l.line.priceSeenOre);
      for (const l of changed) {
        await db
          .update(cartItems)
          .set({ priceSeenOre: l.unitPriceOre })
          .where(eq(cartItems.id, l.line.id));
      }
      return result;
    },

    async addItem(owner: CartOwner, body: AddCartItemBody, now = new Date()) {
      return change(owner, now, async (tx, cart) => {
        await addLine(tx, cart, cartLineInput(body), now);
      });
    },

    async updateItem(owner: CartOwner, lineId: string, body: UpdateCartItemBody, now = new Date()) {
      return changeExisting(owner, now, async (tx, cart) => {
        await updateLine(tx, cart, await ownLine(tx, cart, lineId), body, now);
      });
    },

    async removeItem(owner: CartOwner, lineId: string, now = new Date()) {
      return changeExisting(owner, now, async (tx, cart) => {
        await removeLine(tx, cart, await ownLine(tx, cart, lineId));
      });
    },

    async removeRestaurant(owner: CartOwner, restaurantId: string, now = new Date()) {
      return changeExisting(owner, now, async (tx, cart) => {
        if ((await groupCount(tx, cart.id, restaurantId)) === 0) throw CartErrors.notInCart();
        // F39: a group order for it ends too.
        await tx
          .delete(groupOrders)
          .where(and(eq(groupOrders.cartId, cart.id), eq(groupOrders.restaurantId, restaurantId)));
        await tx
          .delete(cartItems)
          .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.restaurantId, restaurantId)));
        await dropEmptyGroup(tx, cart.id, restaurantId);
      });
    },

    /** Delivery or pickup, ASAP or a slot, a note for this restaurant. */
    async setPrefs(owner: CartOwner, restaurantId: string, body: CartPrefsBody, now = new Date()) {
      return changeExisting(owner, now, async (tx, cart) => {
        const restaurant = await restaurantInCart(tx, cart, restaurantId);
        if (body.fulfilment === 'delivery' && !restaurant.deliveryEnabled) {
          throw CartErrors.fulfilment('delivery');
        }
        if (body.fulfilment === 'pickup' && !restaurant.pickupEnabled) {
          throw CartErrors.fulfilment('pickup');
        }
        const scheduledFor = body.scheduledFor ?? null;
        if (scheduledFor) {
          const hours = (await hoursFor(tx, [restaurant.id], now)).get(restaurant.id)!;
          const zone =
            body.fulfilment === 'delivery' && cart.addressPoint
              ? await matchZone(tx, restaurant.id, cart.addressPoint)
              : null;
          const lead = leadMinutes(
            restaurant,
            body.fulfilment,
            body.fulfilment === 'delivery' ? cart.addressPoint : null,
            zone?.extraMinutes ?? 0,
            await getSetting(tx, 'discovery.delivery_speed_kmh'),
          );
          if (!slotAvailable(scheduledFor, body.fulfilment, hours, now, lead))
            throw CartErrors.slot();
        }
        await tx
          .insert(cartRestaurantPrefs)
          .values({
            cartId: cart.id,
            restaurantId,
            fulfilment: body.fulfilment,
            scheduledFor,
            note: body.note ?? null,
          })
          .onConflictDoUpdate({
            target: [cartRestaurantPrefs.cartId, cartRestaurantPrefs.restaurantId],
            set: {
              fulfilment: body.fulfilment,
              scheduledFor,
              note: body.note ?? null,
              updatedAt: now,
            },
          });
      });
    },

    /** Delivery address: a saved address (signed in) or an address from the provider. */
    async setAddress(owner: CartOwner, body: CartAddressBody, now = new Date()) {
      let address: CartAddress;
      let point;
      let addressId: string | null = null;
      if ('addressId' in body) {
        if (owner.kind !== 'customer') throw CartErrors.signInRequired();
        const [saved] = await db
          .select()
          .from(customerAddresses)
          .where(
            and(
              eq(customerAddresses.id, body.addressId),
              eq(customerAddresses.customerId, owner.userId),
            ),
          )
          .limit(1);
        if (!saved) throw Errors.notFound('Address');
        addressId = saved.id;
        point = saved.location;
        address = {
          darId: saved.darId,
          street: saved.street,
          houseNo: saved.houseNo,
          floor: saved.floor,
          door: saved.door,
          postcode: saved.postcode,
          city: saved.city,
        };
      } else {
        const a = await addresses.resolve(body.providerId);
        point = a.location;
        address = {
          darId: a.id,
          street: a.street,
          houseNo: a.houseNo,
          floor: body.floor ?? null,
          door: body.door ?? null,
          postcode: a.postcode,
          city: a.city,
        };
      }
      return change(owner, now, async (tx, cart) => {
        await tx
          .update(carts)
          .set({ address, addressPoint: point, addressId })
          .where(eq(carts.id, cart.id));
      });
    },

    /**
     * Forgets the delivery address: the customer now looks at a whole postcode, and an order must
     * not go to the address they had before.
     */
    async clearAddress(owner: CartOwner, now = new Date()): Promise<CartView> {
      return db.transaction(async (tx) => {
        const cart = await find(tx, owner, now, true);
        if (!cart?.address) return view(tx, cart, now);
        const [fresh] = await tx
          .update(carts)
          .set({ address: null, addressPoint: null, addressId: null })
          .where(eq(carts.id, cart.id))
          .returning();
        return view(tx, fresh!, now);
      });
    },

    /** Bookable slots for one restaurant in the cart. */
    async slots(owner: CartOwner, restaurantId: string, fulfilment: Fulfilment, now = new Date()) {
      const cart = await find(db, owner, now);
      if (!cart) throw CartErrors.notInCart();
      const restaurant = await restaurantInCart(db, cart, restaurantId);
      if (fulfilment === 'delivery' && !restaurant.deliveryEnabled)
        throw CartErrors.fulfilment('delivery');
      if (fulfilment === 'pickup' && !restaurant.pickupEnabled)
        throw CartErrors.fulfilment('pickup');
      const paused =
        restaurant.status === 'paused' ||
        (restaurant.pausedUntil !== null && restaurant.pausedUntil > now);
      if (paused && !restaurant.acceptScheduledWhenPaused) return [];
      const hours = (await hoursFor(db, [restaurant.id], now)).get(restaurant.id)!;
      const point = fulfilment === 'delivery' ? cart.addressPoint : null;
      const zone = point ? await matchZone(db, restaurant.id, point) : null;
      return availableSlots(
        fulfilment,
        hours,
        now,
        leadMinutes(
          restaurant,
          fulfilment,
          point,
          zone?.extraMinutes ?? 0,
          await getSetting(db, 'discovery.delivery_speed_kmh'),
        ),
      );
    },

    /**
     * After sign-in: the guest cart's lines are added to the customer's cart (limits apply;
     * lines that do not fit are reported), then the guest cart is deleted.
     */
    async merge(userId: string, guestToken: string | undefined, now = new Date()) {
      const owner: CartOwner = { kind: 'customer', userId };
      const skipped: { itemId: string | null; comboId?: string; qty: number; code: string }[] = [];
      let moved = 0;
      const result = await db.transaction(async (tx) => {
        const guest = guestToken
          ? await find(tx, { kind: 'guest', token: guestToken }, now, true)
          : null;
        const { cart } = await getOrCreate(tx, owner, now);
        if (guest) {
          await moveGroupOrders(tx, guest, cart);
          const lines = await tx
            .select()
            .from(cartItems)
            .where(and(eq(cartItems.cartId, guest.id), isNull(cartItems.participantId)))
            .orderBy(asc(cartItems.createdAt));
          const prefs = await tx
            .select()
            .from(cartRestaurantPrefs)
            .where(eq(cartRestaurantPrefs.cartId, guest.id));
          // addLine inserts a default preference. Copy guest choices first, preserving
          // any existing customer choice, then remove groups whose lines were skipped.
          for (const p of prefs) {
            await tx
              .insert(cartRestaurantPrefs)
              .values({ ...p, cartId: cart.id })
              .onConflictDoNothing();
          }
          for (const line of lines) {
            try {
              // A savepoint per line: one line that does not fit leaves the others in.
              await tx.transaction(async (sp) => {
                await addLine(sp, cart, asInput(line), now);
              });
              moved++;
            } catch (err) {
              skipped.push({
                itemId: line.itemId,
                ...(line.comboId ? { comboId: line.comboId } : {}),
                qty: line.qty,
                code: err instanceof AppError ? err.code : 'ERROR',
              });
            }
          }
          for (const p of prefs) {
            await dropEmptyGroup(tx, cart.id, p.restaurantId);
          }
          if (!cart.address && guest.address) {
            await tx
              .update(carts)
              .set({ address: guest.address, addressPoint: guest.addressPoint })
              .where(eq(carts.id, cart.id));
          }
          await tx.delete(carts).where(eq(carts.id, guest.id));
        }
        await touch(tx, cart.id, now);
        const [fresh] = await tx.select().from(carts).where(eq(carts.id, cart.id));
        return view(tx, fresh!, now);
      });
      return { ...result, merge: { moved, skipped } };
    },

    /**
     * Re-order (F23): adds these lines to the cart through the normal checks. A line that cannot
     * be added (sold out, removed, changed options, limits) is reported and the others stay.
     */
    async addLines(
      owner: CartOwner,
      lines: (CartLineInput & { name: string })[],
      now = new Date(),
    ) {
      const skipped: {
        itemId: string | null;
        comboId?: string;
        name: string;
        qty: number;
        code: string;
      }[] = [];
      let added = 0;
      const result = await db.transaction(async (tx) => {
        const { cart } = await getOrCreate(tx, owner, now);
        for (const line of lines) {
          try {
            await tx.transaction(async (sp) => {
              await addLine(sp, cart, line, now);
            });
            added++;
          } catch (err) {
            skipped.push({
              itemId: line.comboId !== undefined ? null : line.itemId,
              ...(line.comboId !== undefined ? { comboId: line.comboId } : {}),
              name: line.name,
              qty: line.qty,
              code: err instanceof AppError ? err.code : 'ERROR',
            });
          }
        }
        await touch(tx, cart.id, now);
        const [fresh] = await tx.select().from(carts).where(eq(carts.id, cart.id));
        return view(tx, fresh!, now);
      });
      return { ...result, reorder: { added, skipped } };
    },

    /** For group orders (F39), which change the host's cart from outside. */
    internals: {
      change,
      changeExisting,
      quoteFor,
      touch,
      addLine,
      ownLine,
      updateLine,
      removeLine,
      dropEmptyGroup,
    },

    /** Empties the cart (used after checkout, F13). */
    async clear(owner: CartOwner) {
      await db.delete(carts).where(ownerWhere(owner));
    },
  };
}

export type CartService = ReturnType<typeof createCartService>;
