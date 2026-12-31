import { getSetting } from './settings.service.js';
import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  COD_MAX_OPEN_SETTING,
  DELIVERY_FEE_VAT_BP,
  FIRST_ORDER_MAX_SETTING,
  MY_ORDERS_PAGE_SIZE,
  ORDER_NUMBER_START,
} from '../config/checkout.js';
import { customerAddresses } from '../models/addresses.js';
import {
  cartItems,
  cartRestaurantPrefs,
  carts,
  groupOrderParticipants,
  groupOrders,
  type Cart,
} from '../models/cart.js';
import type { GeoPoint } from '../models/columns.js';
import { menuItemAllergens } from '../models/menu.js';
import { merchants, restaurants } from '../models/merchants.js';
import { PaymentProviders } from '../integrations/payments/payment-provider.js';
import {
  blockedPhones,
  checkouts,
  COD_PAYMENT_METHODS,
  isOnlineMethod,
  OPEN_ORDER_STATUSES,
  orderItemModifiers,
  orderItems,
  orderStatusHistory,
  payments,
  restaurantOrderCounters,
  restaurantOrders,
  type Checkout,
  type OrderAddress,
  type OrderAllergen,
  type VatLine,
} from '../models/orders.js';
import { customers, users } from '../models/users.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { numericCode, sha256 } from '../utils/crypto.js';
import { AppError, Errors, getPgCodeAndConstraint, getPgErrorCode } from '../utils/errors.js';
import { formatOrderNumber, orderPrefix } from '../utils/order-number.js';
import { allocateDiscount, vatBreakdown } from '../utils/vat.js';
import type {
  CheckoutQuoteBody,
  MyOrdersQuery,
  PlaceCheckoutBody,
} from '../validators/checkout.validators.js';
import { CartErrors, maxRestaurantsPerCheckout } from './cart.service.js';
import {
  checkCoupon,
  couponSnapshot,
  redeemCoupon,
  type CouponCustomer,
} from './coupon.service.js';
import type { Coupon } from '../models/coupons.js';
import { IdempotencyErrors } from './idempotency.service.js';
import { loadOrderParts, orderEventPayload, type OrderWithParts } from './order-read.js';
import { OnlinePaymentErrors, onlineRestaurants } from './online-payment.service.js';
import { enqueueEvent } from './outbox.service.js';
import {
  INFORMATIONAL_ISSUES,
  priceCart,
  type CartIssue,
  type PricedGroup,
  type PricingPrefs,
  lineMinAge,
  strictestAge,
} from './pricing.service.js';

/*
 * Checkout (F13): one parent checkout, one independent order per restaurant, each with its own
 * payment record. All-or-nothing: every group is re-priced from the live menu inside one
 * transaction; any blocking issue rolls everything back.
 */

export const ORDER_EVENTS = {
  placed: 'order.placed',
  checkoutPlaced: 'checkout.placed',
  /** Any status change (F14). */
  updated: 'order.updated',
  /** The restaurant removed or replaced part of the order (F34). */
  changed: 'order.changed',
  /** Not accepted after 3 minutes: SMS to owner and managers (F14). */
  escalated: 'order.escalated',
  /** A scheduled order became active for the restaurant (alarm, F14). */
  released: 'order.released',
} as const;

/** Who is checking out: a signed-in customer, or a guest with a verified phone (OTP). */
export type CheckoutActor =
  | { kind: 'customer'; userId: string }
  | { kind: 'guest'; phone: string; cartToken: string | undefined };

export interface CheckoutIssue extends Omit<CartIssue, 'code'> {
  code: CartIssue['code'] | 'NOT_IN_CART';
}

export interface GroupIssues {
  restaurantId: string;
  issues: CheckoutIssue[];
}

export const CheckoutErrors = {
  invalid: (groups: GroupIssues[]) =>
    new AppError('CHECKOUT_INVALID', 422, 'Some orders cannot be placed; nothing was ordered', {
      groups: groups.map((g) => ({
        restaurantId: g.restaurantId,
        issues: g.issues.map((i) => ({
          ...i,
          ...(i.nextOpenAt !== undefined
            ? { nextOpenAt: i.nextOpenAt?.toISOString() ?? null }
            : {}),
        })),
      })),
    }),
  priceChanged: (
    groups: { restaurantId: string; expectedTotalOre: number | null; totalOre: number }[],
  ) =>
    new AppError('PRICE_CHANGED', 409, 'Prices have changed; confirm the new totals', { groups }),
  phoneNotVerified: () =>
    new AppError('PHONE_NOT_VERIFIED', 403, 'Verify your phone number with an SMS code first'),
  blocked: () => new AppError('CUSTOMER_BLOCKED', 403, 'Ordering is not possible for this account'),
  codLimit: (reason: 'MAX_OPEN_ORDERS' | 'FIRST_ORDER_MAX', details: Record<string, unknown>) =>
    new AppError(
      'COD_LIMIT_REACHED',
      409,
      reason === 'MAX_OPEN_ORDERS'
        ? 'You have too many unpaid orders in progress'
        : 'Your first order is above the limit for payment on delivery',
      { reason, ...details },
    ),
  cartEmpty: () => new AppError('CART_EMPTY', 422, 'The cart is empty'),
  ageNotConfirmed: (minAge: number) =>
    new AppError(
      'AGE_CONFIRMATION_REQUIRED',
      422,
      `Confirm that you are at least ${minAge} years old`,
      { minAge },
    ),
  contactRequired: () => new AppError('CONTACT_REQUIRED', 400, 'A contact name is required'),
};

const COD_METHODS = COD_PAYMENT_METHODS;

/**
 * VAT included in a group: each line at its item's rate, the delivery fee at the standard rate.
 * F27: a discount reduces the food lines, split across their VAT rates (`allocateDiscount`); each
 * rate's share is a negative line, so the VAT of the discount is taken off that rate.
 */
export function groupVat(
  g: Pick<PricedGroup, 'lines' | 'deliveryFeeOre'>,
  discountOre = 0,
): VatLine[] {
  // F28: a combo line contributes one part per VAT rate of its components.
  const lines = g.lines.filter((l) => l.available);
  return orderVat(
    lines.flatMap((l) => l.vatParts),
    g.deliveryFeeOre,
    discountOre,
    lines.filter((l) => l.couponEligible).flatMap((l) => l.vatParts),
  );
}

/**
 * The VAT of an order from its food parts, delivery fee and discount. `discounted` are the food
 * parts the discount was given on (F42: a coupon may not count items on offer).
 */
export function orderVat(
  food: { grossOre: number; rateBp: number }[],
  deliveryFeeOre: number,
  discountOre: number,
  discounted = food,
): VatLine[] {
  const shares = [...allocateDiscount(discountOre, discounted)].map(([rateBp, share]) => ({
    grossOre: -share,
    rateBp,
  }));
  return vatBreakdown([
    ...food,
    ...shares,
    { grossOre: deliveryFeeOre, rateBp: DELIVERY_FEE_VAT_BP },
  ]);
}

const blockingIssues = (issues: CheckoutIssue[]) =>
  issues.filter((i) => !INFORMATIONAL_ISSUES.has(i.code as CartIssue['code']));

export interface QuotedGroup {
  restaurantId: string;
  priced: PricedGroup | null;
  issues: CheckoutIssue[];
  vat: VatLine[];
  orderable: boolean;
  /** F27: the applied coupon (locked when placing), or why the code was refused. */
  coupon: { coupon: Coupon; discountOre: number } | null;
  couponError: AppError | null;
  discountOre: number;
  /** What the customer pays for this group: priced total minus the discount. */
  totalOre: number;
  /** F37: the strictest age limit among the lines. */
  minAge: number | null;
}

export interface CheckoutQuote {
  groups: QuotedGroup[];
  totalOre: number;
  orderable: boolean;
  /** F25: restaurants (of these groups) whose customers can pay online now. */
  onlineRestaurantIds?: string[];
}

/** A placed checkout with everything needed for the receipt. */
export interface CheckoutDetail {
  checkout: Checkout;
  orders: OrderWithParts[];
}

/** Retries once on a serialisation failure or deadlock (F13 §9); a second one becomes 503. */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const code = getPgErrorCode(err);
    if (code === '40001' || code === '40P01') return fn();
    throw err;
  }
}

/** Loads checkouts with their orders, payments, items and modifiers (a few queries in total). */
export async function loadCheckoutDetails(db: DbOrTx, rows: Checkout[]): Promise<CheckoutDetail[]> {
  if (rows.length === 0) return [];
  const orders = await db
    .select({ order: restaurantOrders, slug: restaurants.slug })
    .from(restaurantOrders)
    .leftJoin(restaurants, eq(restaurants.id, restaurantOrders.restaurantId))
    .where(
      inArray(
        restaurantOrders.checkoutId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(restaurantOrders.createdAt), asc(restaurantOrders.id));
  const parts = await loadOrderParts(db, orders);
  return rows.map((checkout) => ({
    checkout,
    orders: parts.filter((o) => o.order.checkoutId === checkout.id),
  }));
}

export function createCheckoutService({
  db,
  paymentProviders = new PaymentProviders(),
}: {
  db: Db;
  /** F25: online payment providers (none = cash only). */
  paymentProviders?: PaymentProviders;
}) {
  async function findCart(tx: DbOrTx, actor: CheckoutActor, now: Date, lock: boolean) {
    const owner =
      actor.kind === 'customer'
        ? eq(carts.customerId, actor.userId)
        : actor.cartToken
          ? eq(carts.guestTokenHash, sha256(actor.cartToken))
          : sql`false`;
    const q = tx
      .select()
      .from(carts)
      .where(and(owner, sql`${carts.expiresAt} > ${now.toISOString()}::timestamptz`))
      .limit(1);
    const [cart] = lock ? await q.for('update') : await q;
    return cart ?? null;
  }

  /** The delivery address: a saved address (signed in) or the cart's. */
  async function resolveAddress(
    tx: DbOrTx,
    actor: CheckoutActor,
    cart: Cart,
    addressId: string | undefined,
  ): Promise<{ address: OrderAddress | null; point: GeoPoint | null }> {
    const savedId = addressId ?? cart.addressId;
    if (addressId && actor.kind !== 'customer') throw CartErrors.signInRequired();
    const saved =
      savedId && actor.kind === 'customer'
        ? (
            await tx
              .select()
              .from(customerAddresses)
              .where(
                and(
                  eq(customerAddresses.id, savedId),
                  eq(customerAddresses.customerId, actor.userId),
                ),
              )
              .limit(1)
          )[0]
        : undefined;
    if (addressId) {
      if (!saved) throw Errors.notFound('Address');
      return {
        address: {
          darId: saved.darId,
          street: saved.street,
          houseNo: saved.houseNo,
          floor: saved.floor,
          door: saved.door,
          postcode: saved.postcode,
          city: saved.city,
          instructions: saved.instructions,
        },
        point: saved.location,
      };
    }
    if (!cart.address || !cart.addressPoint) return { address: null, point: null };
    return {
      address: { ...cart.address, instructions: saved?.instructions ?? null },
      point: cart.addressPoint,
    };
  }

  /**
   * Re-prices the requested groups of the cart and checks their coupons (no writes). With `lock`
   * (placing) the coupon rows stay locked until the transaction ends.
   */
  async function prepare(
    tx: DbOrTx,
    actor: CheckoutActor,
    body: CheckoutQuoteBody | PlaceCheckoutBody,
    now: Date,
    lock: boolean,
    customer: CouponCustomer,
  ) {
    const cart = await findCart(tx, actor, now, lock);
    if (!cart) throw CheckoutErrors.cartEmpty();
    const lines = await tx
      .select()
      .from(cartItems)
      .where(eq(cartItems.cartId, cart.id))
      .orderBy(asc(cartItems.createdAt), asc(cartItems.id));
    if (lines.length === 0) throw CheckoutErrors.cartEmpty();
    const { address, point } = await resolveAddress(tx, actor, cart, body.addressId);

    const wanted = new Set(body.groups.map((g) => g.restaurantId));
    const prefs = new Map<string, PricingPrefs>(
      body.groups.map((g) => [
        g.restaurantId,
        {
          fulfilment: g.fulfilment,
          scheduledFor: g.scheduledFor ?? null,
          note: 'note' in g ? (g.note ?? null) : null,
        },
      ]),
    );
    const quote = await priceCart(tx, {
      // The price the customer saw is checked with expectedTotalOre, not per line.
      lines: lines
        .filter((l) => wanted.has(l.restaurantId))
        .map((l) => ({ ...l, priceSeenOre: null })),
      prefs,
      point,
      at: now,
    });
    // Coupons in restaurant-id order, so concurrent checkouts lock coupon rows in the same order.
    const coupons = new Map<string, Awaited<ReturnType<typeof checkCoupon>>>();
    for (const g of [...body.groups].sort((a, b) => (a.restaurantId < b.restaurantId ? -1 : 1))) {
      const priced = quote.groups.find((p) => p.restaurantId === g.restaurantId);
      if (!g.couponCode || !priced) continue;
      coupons.set(
        g.restaurantId,
        await checkCoupon(tx, {
          restaurantId: g.restaurantId,
          code: g.couponCode,
          fulfilment: g.fulfilment,
          foodSubtotalOre: priced.couponSubtotalOre,
          offersOre: priced.subtotalOre - priced.couponSubtotalOre,
          now,
          customer,
          lock,
        }),
      );
    }
    const groups: QuotedGroup[] = body.groups.map((g) => {
      const priced = quote.groups.find((p) => p.restaurantId === g.restaurantId) ?? null;
      const issues: CheckoutIssue[] = priced ? priced.issues : [{ code: 'NOT_IN_CART' }];
      const check = coupons.get(g.restaurantId);
      const applied = check?.ok ? { coupon: check.coupon, discountOre: check.discountOre } : null;
      const discountOre = applied?.discountOre ?? 0;
      return {
        restaurantId: g.restaurantId,
        priced,
        issues,
        vat: priced ? groupVat(priced, discountOre) : [],
        orderable: !!priced && priced.orderable && !(check && !check.ok),
        coupon: applied,
        couponError: check && !check.ok ? check.error : null,
        discountOre,
        totalOre: (priced?.totalOre ?? 0) - discountOre,
        minAge: strictestAge((priced?.lines ?? []).map(lineMinAge)),
      };
    });
    return {
      cart,
      address,
      point,
      lineIds: lines.filter((l) => wanted.has(l.restaurantId)).map((l) => l.id),
      quote: {
        groups,
        totalOre: groups.reduce((s, g) => s + g.totalOre, 0),
        orderable: groups.every((g) => g.orderable),
      } satisfies CheckoutQuote,
    };
  }

  /** Name and verified phone of whoever is ordering; refuses blocked accounts and numbers. */
  async function contactOf(actor: CheckoutActor, body: PlaceCheckoutBody) {
    let name: string | undefined = body.contact?.name;
    let phone: string;
    if (actor.kind === 'customer') {
      const [user] = await db.select().from(users).where(eq(users.id, actor.userId)).limit(1);
      if (!user || user.status !== 'active') throw CheckoutErrors.blocked();
      if (!user.phoneE164 || !user.phoneVerifiedAt) throw CheckoutErrors.phoneNotVerified();
      phone = user.phoneE164;
      name ??= [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || undefined;
    } else {
      phone = actor.phone;
    }
    if (!name) throw CheckoutErrors.contactRequired();
    const [blocked] = await db
      .select({ phone: blockedPhones.phoneE164 })
      .from(blockedPhones)
      .where(eq(blockedPhones.phoneE164, phone))
      .limit(1);
    if (blocked) throw CheckoutErrors.blocked();
    return { name, phone };
  }

  /** D10 limits, checked under a per-phone lock so parallel checkouts cannot both pass. */
  async function checkCodLimits(
    tx: DbOrTx,
    actor: CheckoutActor,
    phone: string,
    groups: QuotedGroup[],
  ) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`checkout:${phone}`}, 0))`,
    );
    const who =
      actor.kind === 'customer'
        ? sql`(${checkouts.contactPhone} = ${phone} or ${checkouts.customerId} = ${actor.userId})`
        : sql`${checkouts.contactPhone} = ${phone}`;
    const [open] = await tx
      .select({ n: sql<number>`count(distinct ${checkouts.id})::int` })
      .from(checkouts)
      .innerJoin(restaurantOrders, eq(restaurantOrders.checkoutId, checkouts.id))
      .innerJoin(payments, eq(payments.restaurantOrderId, restaurantOrders.id))
      .where(
        and(
          who,
          inArray(restaurantOrders.status, [...OPEN_ORDER_STATUSES]),
          eq(payments.status, 'unpaid'),
          inArray(payments.method, [...COD_METHODS]),
        ),
      );
    const max = await getSetting(tx, COD_MAX_OPEN_SETTING);
    if ((open?.n ?? 0) >= max) {
      throw CheckoutErrors.codLimit('MAX_OPEN_ORDERS', { max, open: open?.n ?? 0 });
    }
    const [completed] = await tx
      .select({ n: count() })
      .from(checkouts)
      .innerJoin(restaurantOrders, eq(restaurantOrders.checkoutId, checkouts.id))
      .where(and(who, eq(restaurantOrders.status, 'completed')));
    if ((completed?.n ?? 0) === 0) {
      const maxOre = await getSetting(tx, FIRST_ORDER_MAX_SETTING);
      const over = groups.find((g) => g.totalOre > maxOre);
      if (over) {
        throw CheckoutErrors.codLimit('FIRST_ORDER_MAX', {
          maxOre,
          restaurantId: over.restaurantId,
          totalOre: over.totalOre,
        });
      }
    }
  }

  /** The next order number of a restaurant; the upsert locks its counter row until commit. */
  async function nextOrderNumber(tx: DbOrTx, restaurantId: string, name: string) {
    const [row] = await tx
      .insert(restaurantOrderCounters)
      .values({ restaurantId, prefix: orderPrefix(name), nextNumber: ORDER_NUMBER_START + 1 })
      .onConflictDoUpdate({
        target: restaurantOrderCounters.restaurantId,
        set: { nextNumber: sql`${restaurantOrderCounters.nextNumber} + 1` },
      })
      .returning({
        prefix: restaurantOrderCounters.prefix,
        n: sql<number>`${restaurantOrderCounters.nextNumber} - 1`,
      });
    return formatOrderNumber(row!.prefix, Number(row!.n));
  }

  /** For a quote: the verified phone if known (customers' account, guests' SMS-verified number). */
  async function quoteCustomer(actor: CheckoutActor): Promise<CouponCustomer> {
    if (actor.kind === 'guest') return { phone: actor.phone || null, userId: null };
    const [user] = await db
      .select({ phone: users.phoneE164, verifiedAt: users.phoneVerifiedAt })
      .from(users)
      .where(eq(users.id, actor.userId))
      .limit(1);
    return { phone: user?.verifiedAt ? user.phone : null, userId: actor.userId };
  }

  async function detail(tx: DbOrTx, id: string) {
    const [row] = await tx.select().from(checkouts).where(eq(checkouts.id, id)).limit(1);
    if (!row) return null;
    return (await loadCheckoutDetails(tx, [row]))[0]!;
  }

  return {
    /** Totals, VAT and issues for the chosen groups of the cart, exactly as placing would. */
    async quote(actor: CheckoutActor, body: CheckoutQuoteBody, now = new Date()) {
      const { quote } = await prepare(db, actor, body, now, false, await quoteCustomer(actor));
      const online = await onlineRestaurants(
        db,
        paymentProviders,
        quote.groups.map((g) => g.restaurantId),
      );
      return { ...quote, onlineRestaurantIds: [...online] };
    },

    /**
     * Places the checkout (F13 §6). Returns the new checkout. The caller wraps this in the
     * idempotency service.
     */
    async place(
      actor: CheckoutActor,
      body: PlaceCheckoutBody,
      idempotency: { scope: string; key: string },
      now = new Date(),
    ): Promise<CheckoutDetail> {
      const contact = await contactOf(actor, body);
      const max = await maxRestaurantsPerCheckout(db);
      if (body.groups.length > max) throw CartErrors.restaurantLimit(max);

      const run = () =>
        db.transaction(async (tx) => {
          const customer = {
            phone: contact.phone,
            userId: actor.kind === 'customer' ? actor.userId : null,
          };
          const { cart, address, point, quote } = await prepare(
            tx,
            actor,
            body,
            now,
            true,
            customer,
          );

          const invalid = quote.groups
            .map((g) => ({ restaurantId: g.restaurantId, issues: blockingIssues(g.issues) }))
            .filter((g) => g.issues.length > 0);
          if (invalid.length > 0) throw CheckoutErrors.invalid(invalid);
          // F27: a refused coupon fails the whole checkout (all or nothing), naming the group.
          const refused = quote.groups.find((g) => g.couponError);
          if (refused) throw refused.couponError!;

          const changed = body.groups.filter((g, i) => {
            const total = quote.groups[i]!.totalOre;
            return g.expectedTotalOre !== undefined && g.expectedTotalOre !== total;
          });
          if (changed.length > 0) {
            throw CheckoutErrors.priceChanged(
              body.groups.map((g, i) => ({
                restaurantId: g.restaurantId,
                expectedTotalOre: g.expectedTotalOre ?? null,
                totalOre: quote.groups[i]!.totalOre,
              })),
            );
          }

          // F37: the customer states their age; the driver or the counter checks ID.
          const minAge = strictestAge(quote.groups.map((g) => g.minAge));
          if (minAge && body.ageConfirmed !== true) throw CheckoutErrors.ageNotConfirmed(minAge);

          // F25: online orders need the platform switch and the restaurant's payment account.
          const onlineIds = body.groups
            .filter((g) => isOnlineMethod(g.paymentMethod))
            .map((g) => g.restaurantId);
          if (onlineIds.length) {
            const enabled = await onlineRestaurants(tx, paymentProviders, onlineIds);
            const missing = onlineIds.find((id) => !enabled.has(id));
            if (missing) throw OnlinePaymentErrors.unavailable(missing);
          }
          // D10 limits are about cash: online orders are paid before the restaurant sees them.
          const codGroups = quote.groups.filter((g) => !onlineIds.includes(g.restaurantId));
          if (codGroups.length) await checkCodLimits(tx, actor, contact.phone, codGroups);

          if (actor.kind === 'customer') {
            await tx.insert(customers).values({ userId: actor.userId }).onConflictDoNothing();
          }
          const customerId = actor.kind === 'customer' ? actor.userId : null;
          const restaurantIds = quote.groups.map((g) => g.restaurantId);
          const merchantRows = await tx
            .select({
              restaurantId: restaurants.id,
              cvr: merchants.cvr,
              legalName: merchants.legalName,
            })
            .from(restaurants)
            .innerJoin(merchants, eq(merchants.id, restaurants.merchantId))
            .where(inArray(restaurants.id, restaurantIds));
          const allergenRows = await tx
            .select({
              itemId: menuItemAllergens.itemId,
              code: menuItemAllergens.allergenCode,
              level: menuItemAllergens.level,
            })
            .from(menuItemAllergens)
            .where(inArray(menuItemAllergens.restaurantId, restaurantIds));

          // F39: whose food it is, as the restaurant writes on the bags.
          const people = new Map(
            (
              await tx
                .select({ id: groupOrderParticipants.id, name: groupOrderParticipants.name })
                .from(groupOrderParticipants)
                .innerJoin(groupOrders, eq(groupOrders.id, groupOrderParticipants.groupId))
                .where(eq(groupOrders.cartId, cart.id))
            ).map((p) => [p.id, p.name]),
          );
          const hosts = new Map(
            (await tx.select().from(groupOrders).where(eq(groupOrders.cartId, cart.id))).map(
              (g) => [g.restaurantId, g.hostName],
            ),
          );
          const forName = (l: { line: { participantId?: string | null; restaurantId: string } }) =>
            (l.line.participantId
              ? people.get(l.line.participantId)
              : hosts.get(l.line.restaurantId)) ?? null;

          const [checkout] = await tx
            .insert(checkouts)
            .values({
              customerId,
              contact,
              contactPhone: contact.phone,
              locale: body.locale ?? 'da',
              idempotencyScope: idempotency.scope,
              idempotencyKey: idempotency.key,
              totalOre: quote.totalOre,
              createdAt: now,
            })
            .returning();

          // Fixed order (by restaurant id) so concurrent checkouts lock counters in the same order.
          const ordered = body.groups
            .map((g, i) => ({ request: g, quoted: quote.groups[i]! }))
            .sort((a, b) => (a.request.restaurantId < b.request.restaurantId ? -1 : 1));
          const orderIds: string[] = [];
          for (const { request, quoted } of ordered) {
            const g = quoted.priced!;
            const r = g.restaurant!;
            const m = merchantRows.find((x) => x.restaurantId === r.id)!;
            const orderNumber = await nextOrderNumber(tx, r.id, r.name);
            const delivery = request.fulfilment === 'delivery';
            const online = isOnlineMethod(request.paymentMethod);
            const [order] = await tx
              .insert(restaurantOrders)
              .values({
                checkoutId: checkout!.id,
                restaurantId: r.id,
                customerId,
                orderNumber,
                fulfilment: request.fulfilment,
                scheduledFor: request.scheduledFor ?? null,
                // F25: hidden from the restaurant until the payment is verified.
                status: online ? 'awaiting_payment' : 'placed',
                contact,
                restaurantSnapshot: {
                  name: r.name,
                  cvr: m.cvr,
                  legalName: m.legalName,
                  phone: r.phone,
                  street: r.addressStreet,
                  postcode: r.addressPostcode,
                  city: r.addressCity,
                },
                address: delivery ? address : null,
                addressPoint: delivery ? point : null,
                zoneId: delivery ? g.zoneId : null,
                note: request.note ?? null,
                // F33: the customer reads this to the driver at the door.
                deliveryPin: delivery ? numericCode(4) : null,
                minAge: quoted.minAge,
                ageConfirmedAt: quoted.minAge ? now : null,
                itemsSubtotalOre: g.subtotalOre,
                deliveryFeeOre: g.deliveryFeeOre,
                discountOre: quoted.discountOre,
                couponSnapshot: quoted.coupon ? couponSnapshot(quoted.coupon.coupon) : null,
                totalOre: quoted.totalOre,
                vatBreakdown: quoted.vat,
                prepMinutes: r.currentPrepMinutes,
                // ASAP orders are active at once; scheduled ones are released by F14; online
                // ones when paid (F25).
                releasedAt: request.scheduledFor || online ? null : now,
                etaMin: g.etaMin,
                etaMax: g.etaMax,
                createdAt: now,
                updatedAt: now,
              })
              .returning();
            orderIds.push(order!.id);
            if (quoted.coupon) {
              await redeemCoupon(tx, {
                coupon: quoted.coupon.coupon,
                restaurantOrderId: order!.id,
                phone: contact.phone,
                discountOre: quoted.discountOre,
                now,
              });
            }

            const allergensOf = (itemIds: string[]) => {
              const level = new Map<string, OrderAllergen['level']>();
              for (const a of allergenRows) {
                if (!itemIds.includes(a.itemId)) continue;
                const seen = level.get(a.code);
                if (!seen || (seen === 'may_contain' && a.level === 'contains')) {
                  level.set(a.code, a.level);
                }
              }
              return [...level]
                .map(([code, lvl]) => ({ code, level: lvl }))
                .sort((x, y) => (x.code < y.code ? -1 : 1));
            };
            const items = await tx
              .insert(orderItems)
              .values(
                g.lines.map((l, sort) => {
                  const c = l.comboSelection;
                  if (c) {
                    // F28: one line for the combo; its parts, VAT split and names are kept.
                    const main = l.vatParts.reduce<{ rateBp: number; grossOre: number } | null>(
                      (best, p) => (!best || p.grossOre > best.grossOre ? p : best),
                      null,
                    );
                    return {
                      restaurantOrderId: order!.id,
                      restaurantId: r.id,
                      itemId: null,
                      comboId: c.combo.id,
                      combo: {
                        comboId: c.combo.id,
                        priceOre: c.combo.priceOre,
                        components: c.components.map((p) => ({
                          slotId: p.slot.id,
                          slotNameDa: p.slot.nameDa,
                          slotNameEn: p.slot.nameEn,
                          choiceId: p.choice.id,
                          itemId: p.item.id,
                          nameDa: p.item.nameDa,
                          nameEn: p.item.nameEn,
                          variant: p.variant
                            ? {
                                id: p.variant.id,
                                nameDa: p.variant.nameDa,
                                nameEn: p.variant.nameEn,
                              }
                            : null,
                          qty: p.qty,
                          supplementOre: p.choice.supplementOre,
                          vatRateBp: p.item.vatRateBp,
                        })),
                        vat: l.vatParts,
                      },
                      nameDa: c.combo.nameDa,
                      nameEn: c.combo.nameEn,
                      variant: null,
                      unitPriceOre: c.unitPriceOre,
                      qty: l.line.qty,
                      lineTotalOre: l.lineTotalOre,
                      vatRateBp:
                        main?.rateBp ?? Math.max(...c.components.map((p) => p.item.vatRateBp)),
                      vatOre: vatBreakdown(l.vatParts).reduce((sum, v) => sum + v.vatOre, 0),
                      note: l.line.note,
                      forName: forName(l),
                      minAge: lineMinAge(l),
                      normalUnitPriceOre: null,
                      offer: null,
                      couponEligible: l.couponEligible,
                      allergens: allergensOf(c.components.map((p) => p.item.id)),
                      sort,
                    };
                  }
                  const s = l.selection!;
                  return {
                    restaurantOrderId: order!.id,
                    restaurantId: r.id,
                    itemId: s.item.id,
                    nameDa: s.item.nameDa,
                    nameEn: s.item.nameEn,
                    variant: s.variant
                      ? { id: s.variant.id, nameDa: s.variant.nameDa, nameEn: s.variant.nameEn }
                      : null,
                    unitPriceOre: s.unitPriceOre,
                    qty: l.line.qty,
                    lineTotalOre: l.lineTotalOre,
                    vatRateBp: s.item.vatRateBp,
                    vatOre:
                      vatBreakdown([{ grossOre: l.lineTotalOre, rateBp: s.item.vatRateBp }])[0]
                        ?.vatOre ?? 0,
                    comboId: null,
                    combo: null,
                    note: l.line.note,
                    forName: forName(l),
                    minAge: lineMinAge(l),
                    // F42: what it cost without the offer, and which offer it was.
                    normalUnitPriceOre: s.normalUnitPriceOre,
                    offer: s.offer,
                    couponEligible: l.couponEligible,
                    allergens: allergensOf([s.item.id]),
                    sort,
                  };
                }),
              )
              .returning({ id: orderItems.id });
            const modifiers = g.lines.flatMap((l, i) =>
              (l.selection?.options ?? []).map((o) => ({
                orderItemId: items[i]!.id,
                optionId: o.id,
                groupId: o.groupId,
                nameDa: o.nameDa,
                nameEn: o.nameEn,
                priceDeltaOre: o.priceDeltaOre,
              })),
            );
            if (modifiers.length) await tx.insert(orderItemModifiers).values(modifiers);

            await tx.insert(payments).values({
              restaurantOrderId: order!.id,
              restaurantId: r.id,
              method: request.paymentMethod,
              status: online ? 'pending' : 'unpaid',
              amountDueOre: quoted.totalOre,
              createdAt: now,
              updatedAt: now,
            });
            await tx.insert(orderStatusHistory).values({
              restaurantOrderId: order!.id,
              toStatus: order!.status,
              actorUserId: customerId,
              actorRole: actor.kind,
              createdAt: now,
            });
            if (!online) {
              await enqueueEvent(tx, {
                aggregate: 'restaurant_order',
                aggregateId: order!.id,
                eventType: ORDER_EVENTS.placed,
                payload: orderEventPayload(order!, null),
              });
            }
          }
          // With online orders the confirmation waits for the first verified payment (F25).
          if (!onlineIds.length) {
            await enqueueEvent(tx, {
              aggregate: 'checkout',
              aggregateId: checkout!.id,
              eventType: ORDER_EVENTS.checkoutPlaced,
              payload: { checkoutId: checkout!.id, orderIds, customerId },
            });
          }

          // The purchased groups leave the cart; other restaurants stay. F39: their links end.
          await tx
            .delete(groupOrders)
            .where(
              and(
                eq(groupOrders.cartId, cart.id),
                inArray(groupOrders.restaurantId, restaurantIds),
              ),
            );
          await tx
            .delete(cartItems)
            .where(
              and(eq(cartItems.cartId, cart.id), inArray(cartItems.restaurantId, restaurantIds)),
            );
          await tx
            .delete(cartRestaurantPrefs)
            .where(
              and(
                eq(cartRestaurantPrefs.cartId, cart.id),
                inArray(cartRestaurantPrefs.restaurantId, restaurantIds),
              ),
            );
          return (await detail(tx, checkout!.id))!;
        });

      try {
        return await withRetry(run);
      } catch (err) {
        const { code, constraint } = getPgCodeAndConstraint(err);
        if (code === '23505' && constraint === 'checkouts_idempotency_uq') {
          throw IdempotencyErrors.inProgress();
        }
        throw err;
      }
    },

    /** A checkout of the caller: its customer, or the guest with the same verified phone. */
    async get(actor: CheckoutActor | null, checkoutId: string): Promise<CheckoutDetail> {
      if (!actor) throw Errors.unauthorized();
      const found = await detail(db, checkoutId);
      const allowed =
        found &&
        (actor.kind === 'customer'
          ? found.checkout.customerId === actor.userId
          : found.checkout.customerId === null && found.checkout.contactPhone === actor.phone);
      if (!allowed) throw Errors.notFound('Checkout');
      return found;
    },

    /**
     * F30 B: the checkout an Idempotency-Key placed (scope = the caller), to rebuild the answer
     * after a crash between the commit and storing the response.
     */
    async findByIdempotency(scope: string, key: string): Promise<CheckoutDetail | null> {
      const [row] = await db
        .select({ id: checkouts.id })
        .from(checkouts)
        .where(and(eq(checkouts.idempotencyScope, scope), eq(checkouts.idempotencyKey, key)))
        .limit(1);
      return row ? ((await detail(db, row.id)) ?? null) : null;
    },

    /** Order history of a customer, newest checkout first. */
    async myOrders(userId: string, query: MyOrdersQuery) {
      const after = query.cursor
        ? sql`(date_trunc('milliseconds', ${checkouts.createdAt}), ${checkouts.id}) < (${query.cursor.createdAt.toISOString()}::timestamptz, ${query.cursor.id}::uuid)`
        : undefined;
      const rows = await db
        .select()
        .from(checkouts)
        .where(and(eq(checkouts.customerId, userId), after))
        .orderBy(desc(checkouts.createdAt), desc(checkouts.id))
        .limit(MY_ORDERS_PAGE_SIZE + 1);
      const page = rows.slice(0, MY_ORDERS_PAGE_SIZE);
      const last = page.at(-1);
      return {
        items: await loadCheckoutDetails(db, page),
        next: rows.length > MY_ORDERS_PAGE_SIZE && last ? last : null,
      };
    },
  };
}

export type CheckoutService = ReturnType<typeof createCheckoutService>;
