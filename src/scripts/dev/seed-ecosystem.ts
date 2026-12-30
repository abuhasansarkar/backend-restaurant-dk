/**
 * Everything around the demo food, so the whole marketplace can be tried by hand: for every live
 * demo restaurant its own staff logins (manager, cashier, kitchen, driver), a combo, a coupon, two
 * weeks of orders with deliveries, payments and reviews, and orders in progress at every step
 * (cooking, ready, with the driver, waiting at the counter, scheduled for tomorrow).
 *
 *   npm run db:seed:ecosystem              # after `npm run db:seed:food`
 *   npm run db:seed:ecosystem -- --live    # add a fresh set of orders in progress
 *
 * Idempotent: accounts, combos, coupons and history are made once. Local development only. The
 * orders are written directly, so nobody gets emails or alerts about them.
 */
import 'dotenv/config';
import { hash } from '@node-rs/argon2';
import { and, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { ORDER_NUMBER_START } from '../../config/checkout.js';
import { createDb, createPool, type Db } from '../../config/db.js';
import { loadEnv } from '../../config/env.js';
import { originalKey } from '../../config/media.js';
import { createAddressProvider, createObjectStorage } from '../../config/providers.js';
import { createRedis } from '../../config/redis.js';
import { FAKE_ADDRESSES } from '../../integrations/address/fake-address-provider.js';
import { UnconfiguredAddressProvider } from '../../integrations/address/address-provider.js';
import type { ObjectStorage } from '../../integrations/storage/object-storage.js';
import { complaints } from '../../models/admin.js';
import { combos } from '../../models/combos.js';
import { coupons } from '../../models/coupons.js';
import {
  deliveryAssignments,
  deliveryStatusHistory,
  driverShifts,
  paymentTransactions,
  type AssignmentStatus,
} from '../../models/delivery.js';
import { media } from '../../models/media.js';
import { itemVariants, menuCategories, menuItemAllergens, menuItems } from '../../models/menu.js';
import { merchants, restaurants, type StaffRole } from '../../models/merchants.js';
import {
  checkouts,
  orderItems,
  orderStatusHistory,
  payments,
  restaurantOrderCounters,
  restaurantOrders,
  type OrderStatus,
} from '../../models/orders.js';
import { favorites, reviews } from '../../models/reviews.js';
import { customerAddresses } from '../../models/addresses.js';
import { customers, users } from '../../models/users.js';
import { deliveryZones } from '../../models/zones.js';
import { createAccessService } from '../../services/access.service.js';
import { createAddressService } from '../../services/address.service.js';
import { SYSTEM_ACTOR } from '../../services/audit.service.js';
import { createComboService } from '../../services/combo.service.js';
import { createCouponService } from '../../services/coupon.service.js';
import { createCustomerAddressService } from '../../services/customer-address.service.js';
import { processMedia } from '../../services/image-processing.js';
import { mediaFolder } from '../../services/media.service.js';
import { createMembershipService } from '../../services/membership.service.js';
import { refreshRatingStats } from '../../services/review.service.js';
import { distanceMeters } from '../../utils/geo.js';
import { formatOrderNumber, orderPrefix } from '../../utils/order-number.js';
import { createComboBody } from '../../validators/combo.validators.js';
import { createCouponBody } from '../../validators/coupon.validators.js';
import { DEMO, demoStaffEmail } from './demo-data.js';

/* eslint-disable no-console -- CLI output */

const MIN = 60_000;
const DAY = 86_400_000;
const ROLES: StaffRole[] = ['manager', 'cashier', 'kitchen', 'driver'];
const HISTORY_DAYS = 14;

const STAFF_NAMES = [
  ['Mads', 'Jensen'],
  ['Camilla', 'Nielsen'],
  ['Tariq', 'Khan'],
  ['Jonas', 'Pedersen'],
  ['Line', 'Christensen'],
  ['Hassan', 'Ali'],
  ['Katrine', 'Madsen'],
  ['Rasmus', 'Olsen'],
  ['Amina', 'Yusuf'],
  ['Peter', 'Kristiansen'],
  ['Signe', 'Lund'],
] as const;

/** Reviews by stars; `null` is a rating without words. */
const COMMENTS: Record<number, (string | null)[]> = {
  5: [
    'Fantastisk mad, og det kom hurtigt frem. Kommer helt sikkert igen!',
    'Alt var varmt og friskt. Bedste i kvarteret.',
    'Superflink chauffør og virkelig god mad.',
    'Store portioner og masser af smag.',
    null,
  ],
  4: [
    'Rigtig god mad, men det tog lidt længere tid end lovet.',
    'Lækkert og fint pakket ind.',
    'God kvalitet til prisen.',
    null,
  ],
  3: ['Maden var god, men lidt lunken, da den kom.', 'Helt fint, men ikke noget særligt.'],
  2: ['Der manglede en ting i posen, men de svarede hurtigt.'],
};
const REPLIES = [
  'Tusind tak for de pæne ord. Vi glæder os til at se dig igen!',
  'Tak for din anmeldelse. Vi arbejder på at blive hurtigere.',
];
const NOTES = ['Ring på hos naboen', 'Uden løg, tak', 'Stil den ved døren'];

/** The same run gives the same data (mulberry32). */
function random(seed: string) {
  let a = [...seed].reduce((n, c) => Math.imul(n ^ c.charCodeAt(0), 16777619), 2166136261) >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!,
    chance: (p: number) => next() < p,
  };
}
type Random = ReturnType<typeof random>;

type Restaurant = typeof restaurants.$inferSelect;
type User = typeof users.$inferSelect;
interface Dish {
  item: typeof menuItems.$inferSelect;
  variant: typeof itemVariants.$inferSelect | null;
  priceOre: number;
  drink: boolean;
  allergens: { code: string; level: 'contains' | 'may_contain' }[];
  photo: { id: string; key: string } | null;
}
interface Shop {
  restaurant: Restaurant;
  merchant: typeof merchants.$inferSelect;
  key: string;
  staff: Record<StaffRole, User>;
  mains: Dish[];
  drinks: Dish[];
  zones: (typeof deliveryZones.$inferSelect)[];
}

async function ensureUser(
  db: Db,
  passwordHash: string,
  local: string,
  firstName: string,
  lastName: string,
  phone?: string,
): Promise<{ user: User; created: boolean }> {
  const email = `${local}@${DEMO.domain}`;
  const [existing] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  if (existing) return { user: existing, created: false };
  const [user] = await db
    .insert(users)
    .values({
      email,
      emailVerifiedAt: new Date(),
      passwordHash,
      firstName,
      lastName,
      ...(phone ? { phoneE164: phone, phoneVerifiedAt: new Date() } : {}),
    })
    .returning();
  return { user: user!, created: true };
}

async function loadDishes(db: Db, restaurantId: string) {
  const rows = await db
    .select({ item: menuItems, category: menuCategories.nameDa })
    .from(menuItems)
    .innerJoin(menuCategories, eq(menuCategories.id, menuItems.categoryId))
    .where(and(eq(menuItems.restaurantId, restaurantId), isNull(menuItems.deletedAt)));
  const variants = await db
    .select()
    .from(itemVariants)
    .where(and(eq(itemVariants.restaurantId, restaurantId), eq(itemVariants.isDefault, true)));
  const allergens = await db
    .select()
    .from(menuItemAllergens)
    .where(eq(menuItemAllergens.restaurantId, restaurantId));
  const photos = await db
    .select({ id: media.id, entity: media.attachedToId, variants: media.variants })
    .from(media)
    .where(
      and(
        eq(media.restaurantId, restaurantId),
        eq(media.attachedToType, 'menu_item'),
        eq(media.status, 'ready'),
      ),
    );
  const dishes = rows.map(({ item, category }): Dish => {
    const variant = variants.find((v) => v.itemId === item.id) ?? null;
    const photo = photos.find((p) => p.entity === item.id);
    return {
      item,
      variant,
      priceOre: variant?.priceOre ?? item.basePriceOre,
      drink: category === 'Drikke',
      allergens: allergens
        .filter((a) => a.itemId === item.id)
        .map((a) => ({ code: a.allergenCode, level: a.level })),
      photo: photo?.variants?.full ? { id: photo.id, key: photo.variants.full.webp.key } : null,
    };
  });
  return {
    mains: dishes.filter((d) => !d.drink && d.priceOre >= 4000),
    drinks: dishes.filter((d) => d.drink),
  };
}

/** A meal deal of the best-known dishes and a drink, 10 kr. cheaper, with the first dish's photo. */
async function ensureCombo(
  db: Db,
  storage: ObjectStorage,
  service: ReturnType<typeof createComboService>,
  shop: Shop,
) {
  const { restaurant, mains, drinks } = shop;
  const [existing] = await db
    .select({ id: combos.id })
    .from(combos)
    .where(eq(combos.restaurantId, restaurant.id))
    .limit(1);
  const choices = mains.filter((d) => d.photo && d.priceOre >= 6000).slice(0, 4);
  if (existing || choices.length < 2 || drinks.length === 0) return;
  const cheapest = Math.min(...choices.map((d) => d.priceOre));
  const cover = choices[0]!;
  const imageId = uuidv7();
  const key = originalKey(await mediaFolder(db, restaurant.id), 'combo', imageId);
  const body = await storage.get(cover.photo!.key);
  await storage.put(key, body, 'image/webp');
  await db.insert(media).values({
    id: imageId,
    restaurantId: restaurant.id,
    purpose: 'combo',
    status: 'processing',
    contentType: 'image/webp',
    declaredBytes: body.length,
    uploadedBytes: body.length,
    originalKey: key,
  });
  const outcome = await processMedia({ db, storage }, imageId);
  if (outcome !== 'ready') throw new Error(`Combo photo ${outcome} for ${restaurant.slug}`);
  await service.create(
    { restaurantId: restaurant.id, merchantId: restaurant.merchantId },
    createComboBody.parse({
      imageMediaId: imageId,
      nameDa: 'Menutilbud',
      nameEn: 'Meal deal',
      descriptionDa: 'Vælg en ret og en drik, og spar 10 kr.',
      descriptionEn: 'Choose a dish and a drink and save 10 kr.',
      priceOre: cheapest + Math.min(...drinks.map((d) => d.priceOre)) - 1000,
      slots: [
        {
          nameDa: 'Vælg en ret',
          nameEn: 'Choose a dish',
          choices: choices.map((d) => ({
            itemId: d.item.id,
            ...(d.variant ? { variantId: d.variant.id } : {}),
            supplementOre: d.priceOre - cheapest,
          })),
        },
        {
          nameDa: 'Vælg en drik',
          nameEn: 'Choose a drink',
          choices: drinks.slice(0, 4).map((d) => ({ itemId: d.item.id })),
        },
      ],
    }),
    SYSTEM_ACTOR,
  );
}

const vatOf = (grossOre: number, rateBp: number) =>
  Math.round(grossOre - grossOre / (1 + rateBp / 10_000));

interface OrderSpec {
  key: string;
  status: OrderStatus;
  fulfilment: 'delivery' | 'pickup';
  /** When it was placed. */
  at: Date;
  customer: User;
  scheduledFor?: Date;
  /** Driver's step for orders in progress; finished deliveries are always `delivered`. */
  assignment?: AssignmentStatus;
  shiftId?: string | null;
}

/** Writes one order the way the real flow leaves it: lines, payment, history and delivery. */
async function writeOrder(db: Db, shop: Shop, spec: OrderSpec, rnd: Random) {
  const { restaurant, merchant, staff } = shop;
  const delivery = spec.fulfilment === 'delivery';
  const point = restaurant.location!;
  const nearby = FAKE_ADDRESSES.map((a) => ({ a, m: distanceMeters(point, a.location) })).sort(
    (x, y) => x.m - y.m,
  );
  const inZone = nearby.flatMap(({ a, m }) => {
    const zone = shop.zones
      .filter((z) => z.active && z.radiusM && z.radiusM >= m)
      .sort((x, y) => x.priority - y.priority)[0];
    return zone ? [{ a, zone }] : [];
  });
  if (delivery && !inZone.length) throw new Error(`No demo address near ${restaurant.slug}`);
  const to = delivery ? rnd.pick(inZone.slice(0, 4)) : null;

  // Dishes until the zone's minimum is reached, plus a drink now and then.
  const lines = new Map<string, { dish: Dish; qty: number }>();
  const add = (dish: Dish) => {
    const line = lines.get(dish.item.id);
    if (line) line.qty++;
    else lines.set(dish.item.id, { dish, qty: 1 });
  };
  const subtotal = () => [...lines.values()].reduce((n, l) => n + l.dish.priceOre * l.qty, 0);
  for (let i = rnd.int(1, 3); i > 0; i--) add(rnd.pick(shop.mains));
  if (shop.drinks.length && rnd.chance(0.6)) add(rnd.pick(shop.drinks));
  while (to && subtotal() < to.zone.minOrderOre) add(rnd.pick(shop.mains));

  const itemsOre = subtotal();
  const feeOre = to?.zone.deliveryFeeOre ?? 0;
  const totalOre = itemsOre + feeOre;
  const gross = new Map<number, number>();
  const count = (rate: number, ore: number) => gross.set(rate, (gross.get(rate) ?? 0) + ore);
  for (const { dish, qty } of lines.values()) count(dish.item.vatRateBp, dish.priceOre * qty);
  if (feeOre) count(2500, feeOre);

  const prep = restaurant.currentPrepMinutes;
  const after = (minutes: number) => new Date(spec.at.getTime() + minutes * MIN);
  const steps: [OrderStatus, Date, string, string | null][] = [
    ['placed', spec.at, 'customer', spec.customer.id],
  ];
  const step = (status: OrderStatus, minutes: number, role: string, by: string | null) =>
    steps.push([status, after(minutes), role, by]);
  const reached = (...list: OrderStatus[]) => list.includes(spec.status);
  if (spec.status === 'rejected') step('rejected', 2, 'manager', staff.manager.id);
  else if (spec.status === 'cancelled_by_customer')
    step('cancelled_by_customer', 1, 'customer', spec.customer.id);
  else if (spec.status !== 'placed') {
    step('accepted', 1, 'cashier', staff.cashier.id);
    if (!reached('accepted')) step('preparing', 2, 'kitchen', staff.kitchen.id);
    if (!reached('accepted', 'preparing')) step('ready', prep, 'kitchen', staff.kitchen.id);
    if (delivery && reached('out_for_delivery', 'completed'))
      step('out_for_delivery', prep + 5, 'driver', staff.driver.id);
    if (reached('completed')) {
      if (delivery) step('delivered', prep + 18, 'driver', staff.driver.id);
      else step('picked_up', prep + 8, 'cashier', staff.cashier.id);
      step('completed', prep + (delivery ? 18 : 8), 'system', null);
    }
  }
  const at = (status: OrderStatus) => steps.find(([s]) => s === status)?.[1] ?? null;
  const last = steps.at(-1)![1];
  const closed = reached('completed', 'rejected', 'cancelled_by_customer');
  const paid = reached('completed');
  const acceptedAt = at('accepted');
  const contact = {
    name: [spec.customer.firstName, spec.customer.lastName].filter(Boolean).join(' '),
    phone: spec.customer.phoneE164!,
  };

  return db.transaction(async (tx) => {
    const [checkout] = await tx
      .insert(checkouts)
      .values({
        customerId: spec.customer.id,
        contact,
        contactPhone: contact.phone,
        idempotencyScope: `u:${spec.customer.id}`,
        idempotencyKey: spec.key,
        totalOre,
        createdAt: spec.at,
      })
      .returning();
    const [counter] = await tx
      .insert(restaurantOrderCounters)
      .values({
        restaurantId: restaurant.id,
        prefix: orderPrefix(restaurant.name),
        nextNumber: ORDER_NUMBER_START + 1,
      })
      .onConflictDoUpdate({
        target: restaurantOrderCounters.restaurantId,
        set: { nextNumber: sql`${restaurantOrderCounters.nextNumber} + 1` },
      })
      .returning();
    const [order] = await tx
      .insert(restaurantOrders)
      .values({
        checkoutId: checkout!.id,
        restaurantId: restaurant.id,
        customerId: spec.customer.id,
        orderNumber: formatOrderNumber(counter!.prefix, counter!.nextNumber - 1),
        fulfilment: spec.fulfilment,
        scheduledFor: spec.scheduledFor ?? null,
        status: spec.status,
        contact,
        restaurantSnapshot: {
          name: restaurant.name,
          cvr: merchant.cvr,
          legalName: merchant.legalName,
          phone: restaurant.phone,
          street: restaurant.addressStreet,
          postcode: restaurant.addressPostcode,
          city: restaurant.addressCity,
        },
        ...(to
          ? {
              address: {
                darId: to.a.id,
                street: to.a.street,
                houseNo: to.a.houseNo,
                floor: rnd.pick(['1', '2', '3', null]),
                door: rnd.pick(['th', 'tv', null]),
                postcode: to.a.postcode,
                city: to.a.city,
                instructions: rnd.chance(0.3) ? 'Ring på dørtelefonen' : null,
              },
              addressPoint: to.a.location,
              zoneId: to.zone.id,
            }
          : {}),
        note: rnd.chance(0.25) ? rnd.pick(NOTES) : null,
        itemsSubtotalOre: itemsOre,
        deliveryFeeOre: feeOre,
        totalOre,
        vatBreakdown: [...gross].map(([rateBp, grossOre]) => ({
          rateBp,
          grossOre,
          vatOre: vatOf(grossOre, rateBp),
        })),
        prepMinutes: prep,
        etaMin: prep + (delivery ? 10 : 0),
        etaMax: prep + (delivery ? 20 : 10),
        // A scheduled order is released to the restaurant shortly before its time.
        releasedAt: spec.scheduledFor ? null : spec.at,
        acceptedAt,
        estimatedReadyAt: acceptedAt && new Date(acceptedAt.getTime() + prep * MIN),
        estimatedDeliveryAt:
          acceptedAt && delivery ? new Date(acceptedAt.getTime() + (prep + 15) * MIN) : null,
        readyAt: at('ready'),
        completedAt: at('completed'),
        closedAt: closed ? last : null,
        cancelReason:
          spec.status === 'rejected'
            ? 'too_busy'
            : spec.status === 'cancelled_by_customer'
              ? 'customer_cancelled'
              : null,
        version: steps.length,
        createdAt: spec.at,
        updatedAt: last,
      })
      .returning();
    const orderId = order!.id;
    await tx.insert(orderItems).values(
      [...lines.values()].map(({ dish, qty }, sort) => ({
        restaurantOrderId: orderId,
        restaurantId: restaurant.id,
        itemId: dish.item.id,
        nameDa: dish.item.nameDa,
        nameEn: dish.item.nameEn,
        variant: dish.variant && {
          id: dish.variant.id,
          nameDa: dish.variant.nameDa,
          nameEn: dish.variant.nameEn,
        },
        unitPriceOre: dish.priceOre,
        qty,
        lineTotalOre: dish.priceOre * qty,
        vatRateBp: dish.item.vatRateBp,
        vatOre: vatOf(dish.priceOre * qty, dish.item.vatRateBp),
        allergens: dish.allergens,
        sort,
      })),
    );
    await tx.insert(orderStatusHistory).values(
      steps.map(([toStatus, createdAt, actorRole, actorUserId], i) => ({
        restaurantOrderId: orderId,
        fromStatus: i ? steps[i - 1]![0] : null,
        toStatus,
        actorRole,
        actorUserId,
        createdAt,
      })),
    );

    let assignmentId: string | null = null;
    const assignment = delivery && paid ? 'delivered' : spec.assignment;
    if (assignment) {
      const path: AssignmentStatus[] = [
        'assigned',
        'accepted',
        'picked_up',
        'out_for_delivery',
        'delivered',
      ];
      const done = path.slice(0, path.indexOf(assignment) + 1);
      const out = at('out_for_delivery') ?? last;
      const when: Record<string, Date> = {
        assigned: new Date(out.getTime() - 4 * MIN),
        accepted: new Date(out.getTime() - 3 * MIN),
        picked_up: new Date(out.getTime() - MIN),
        out_for_delivery: out,
        delivered: at('delivered') ?? last,
      };
      const [row] = await tx
        .insert(deliveryAssignments)
        .values({
          restaurantOrderId: orderId,
          restaurantId: restaurant.id,
          driverUserId: staff.driver.id,
          shiftId: spec.shiftId ?? null,
          status: assignment,
          version: done.length,
          assignedBy: staff.manager.id,
          assignedAt: when.assigned!,
          acceptedAt: done.includes('accepted') ? when.accepted! : null,
          pickedUpAt: done.includes('picked_up') ? when.picked_up! : null,
          outForDeliveryAt: done.includes('out_for_delivery') ? when.out_for_delivery! : null,
          deliveredAt: done.includes('delivered') ? when.delivered! : null,
        })
        .returning();
      assignmentId = row!.id;
      await tx.insert(deliveryStatusHistory).values(
        done.map((toStatus, i) => ({
          assignmentId: row!.id,
          fromStatus: i ? done[i - 1]! : null,
          toStatus,
          actorUserId: i ? staff.driver.id : staff.manager.id,
          actorRole: i ? 'driver' : 'manager',
          createdAt: when[toStatus]!,
        })),
      );
    }

    const method = rnd.chance(0.5) ? ('cash' as const) : ('terminal' as const);
    const [payment] = await tx
      .insert(payments)
      .values({
        restaurantOrderId: orderId,
        restaurantId: restaurant.id,
        method: delivery ? 'pay_on_delivery' : 'pay_at_pickup',
        status: paid ? 'paid' : closed ? 'cancelled' : 'unpaid',
        amountDueOre: totalOre,
        ...(paid
          ? {
              amountPaidOre: totalOre,
              paidConfirmedBy: delivery ? ('driver' as const) : ('cashier' as const),
              collectionMethod: method,
              collectionDifferenceOre: 0,
              paidAt: last,
            }
          : {}),
        createdAt: spec.at,
        updatedAt: last,
      })
      .returning();
    if (paid)
      await tx.insert(paymentTransactions).values({
        paymentId: payment!.id,
        restaurantId: restaurant.id,
        type: method === 'cash' ? 'cash_collection' : 'terminal_collection',
        amountOre: totalOre,
        shiftId: spec.shiftId ?? null,
        assignmentId,
        recordedBy: delivery ? staff.driver.id : staff.cashier.id,
        createdAt: last,
      });
    return { order: order!, checkoutId: checkout!.id, cashOre: method === 'cash' ? totalOre : 0 };
  });
}

const hasOrders = async (db: Db, prefix: string, openOnly: boolean) =>
  (
    await db
      .select({ id: restaurantOrders.id })
      .from(restaurantOrders)
      .innerJoin(checkouts, eq(checkouts.id, restaurantOrders.checkoutId))
      .where(
        and(
          like(checkouts.idempotencyKey, `${prefix}%`),
          openOnly
            ? inArray(restaurantOrders.status, ['accepted', 'preparing', 'ready'])
            : undefined,
        ),
      )
      .limit(1)
  ).length > 0;

/** Two weeks of finished orders, most of them delivered, with reviews and yesterday's shift. */
async function seedHistory(db: Db, shop: Shop, people: User[], me: User | null) {
  const prefix = `eco-${shop.key}-h-`;
  if (await hasOrders(db, prefix, false)) return 0;
  const rnd = random(prefix);
  const { restaurant, staff } = shop;
  const today = new Date();
  const [shift] = await db
    .insert(driverShifts)
    .values({
      restaurantId: restaurant.id,
      driverUserId: staff.driver.id,
      startedAt: new Date(today.getTime() - DAY - 10 * 3600_000),
      endedAt: new Date(today.getTime() - DAY + 2 * 3600_000),
      endedBy: 'driver',
    })
    .returning();
  let n = 0;
  let cashOre = 0;
  let reviewed = 0;
  for (let day = HISTORY_DAYS; day >= 1; day--) {
    const perDay = rnd.int(1, 3);
    for (let i = 0; i < perDay; i++) {
      n++;
      // Yesterday's orders fall inside the driver's shift; older ones at lunch or dinner time.
      const at = new Date(today.getTime() - day * DAY);
      if (day === 1) at.setTime(at.getTime() - rnd.int(60, 540) * MIN);
      else at.setUTCHours(rnd.pick([10, 11, 12, 16, 17, 18, 19]), rnd.int(0, 59), 0, 0);
      const mine = me && ((day === 1 && i === 0) || (day === 5 && i === 0));
      const status: OrderStatus = mine
        ? 'completed'
        : n % 12 === 5
          ? 'rejected'
          : n % 12 === 9
            ? 'cancelled_by_customer'
            : 'completed';
      const customer = mine ? me : rnd.pick(people);
      const written = await writeOrder(
        db,
        shop,
        {
          key: `${prefix}${n}`,
          status,
          fulfilment: rnd.chance(0.65) ? 'delivery' : 'pickup',
          at,
          customer,
          shiftId: day === 1 ? shift!.id : null,
        },
        rnd,
      );
      if (status !== 'completed') continue;
      if (day === 1 && written.order.fulfilment === 'delivery') cashOre += written.cashOre;
      // The demo customer's own orders stay without a review, so writing one can be tried.
      if (mine || (reviewed >= 6 && rnd.chance(0.5))) continue;
      reviewed++;
      const rating = rnd.pick([5, 5, 5, 4, 4, 4, 5, 3, 2]);
      const comment = rnd.pick(COMMENTS[rating]!);
      const when = new Date(Math.min(at.getTime() + rnd.int(2, 20) * 3600_000, today.getTime()));
      await db.insert(reviews).values({
        restaurantOrderId: written.order.id,
        restaurantId: restaurant.id,
        customerUserId: customer.id,
        rating,
        comment,
        status: 'published',
        createdAt: when,
        updatedAt: when,
        ...(comment && rnd.chance(0.4)
          ? { reply: REPLIES[rating >= 4 ? 0 : 1]!, replyBy: staff.manager.id, repliedAt: when }
          : {}),
      });
    }
  }
  await db
    .update(driverShifts)
    .set({
      expectedCashOre: cashOre,
      handedInCashOre: cashOre,
      differenceOre: 0,
      reconciledBy: staff.manager.id,
      reconciledAt: today,
    })
    .where(eq(driverShifts.id, shift!.id));
  await refreshRatingStats(db, restaurant.id);
  return n;
}

/** Orders in progress, one for every step staff and drivers can take from here. */
async function seedLive(db: Db, shop: Shop, people: User[], again: boolean) {
  const base = `eco-${shop.key}-l-`;
  if (!again && (await hasOrders(db, base, true))) return 0;
  const run = `${base}${Date.now()}`;
  const rnd = random(run);
  const ago = (minutes: number) => new Date(Date.now() - minutes * MIN);
  const prep = shop.restaurant.currentPrepMinutes;
  // The driver is at work: the tasks below are waiting in the driver app.
  await db
    .insert(driverShifts)
    .values({
      restaurantId: shop.restaurant.id,
      driverUserId: shop.staff.driver.id,
      startedAt: ago(prep + 30),
    })
    .onConflictDoNothing();
  const [shift] = await db
    .select({ id: driverShifts.id })
    .from(driverShifts)
    .where(and(eq(driverShifts.driverUserId, shop.staff.driver.id), isNull(driverShifts.endedAt)))
    .limit(1);
  const tomorrow = new Date(Date.now() + DAY);
  tomorrow.setUTCHours(17, 0, 0, 0);
  const specs: Omit<OrderSpec, 'key' | 'customer'>[] = [
    { status: 'accepted', fulfilment: 'pickup', at: ago(3) },
    { status: 'preparing', fulfilment: 'delivery', at: ago(6) },
    { status: 'ready', fulfilment: 'pickup', at: ago(prep + 3) },
    { status: 'ready', fulfilment: 'delivery', at: ago(prep + 2), assignment: 'assigned' },
    {
      status: 'out_for_delivery',
      fulfilment: 'delivery',
      at: ago(prep + 9),
      assignment: 'out_for_delivery',
    },
    { status: 'placed', fulfilment: 'delivery', at: ago(12), scheduledFor: tomorrow },
  ];
  for (const [i, spec] of specs.entries())
    await writeOrder(
      db,
      shop,
      {
        ...spec,
        key: `${run}-${i}`,
        customer: rnd.pick(people),
        shiftId: spec.assignment ? (shift?.id ?? null) : null,
      },
      rnd,
    );
  return specs.length;
}

/** Two open cases for the support admins, about delivered demo orders. */
async function seedComplaints(db: Db) {
  const cases = [
    { category: 'late', text: 'Maden kom 40 minutter for sent, og den var kold.' },
    { category: 'missing_item', text: 'Der manglede en sodavand i posen.' },
  ] as const;
  const rows = await db
    .select({ order: restaurantOrders })
    .from(restaurantOrders)
    .innerJoin(checkouts, eq(checkouts.id, restaurantOrders.checkoutId))
    .leftJoin(complaints, eq(complaints.restaurantOrderId, restaurantOrders.id))
    .where(
      and(
        like(checkouts.idempotencyKey, 'eco-%-h-%'),
        eq(restaurantOrders.status, 'completed'),
        eq(restaurantOrders.fulfilment, 'delivery'),
        isNull(complaints.id),
      ),
    )
    .orderBy(sql`${restaurantOrders.createdAt} desc`)
    .limit(cases.length);
  const [any] = await db
    .select({ id: complaints.id })
    .from(complaints)
    .where(like(complaints.subject, 'Demo ·%'))
    .limit(1);
  if (any) return;
  for (const [i, { order }] of rows.entries()) {
    const c = cases[i]!;
    const at = new Date(Date.now() - (i + 1) * 3600_000);
    await db.insert(complaints).values({
      restaurantOrderId: order.id,
      checkoutId: order.checkoutId,
      customerUserId: order.customerId,
      restaurantId: order.restaurantId,
      category: c.category,
      source: 'customer',
      subject: `Demo · Customer report · #${order.orderNumber}`,
      messages: [
        { at: at.toISOString(), authorUserId: order.customerId, kind: 'customer', text: c.text },
      ],
      createdBy: order.customerId,
      createdAt: at,
    });
  }
}

async function main() {
  const env = loadEnv();
  if (env.NODE_ENV === 'production') {
    console.error('Refusing to seed demo data in production.');
    process.exit(1);
  }
  const again = process.argv.includes('--live');
  const pool = createPool(env.DATABASE_URL, 2);
  const db = createDb(pool);
  const redis = createRedis(env.REDIS_URL, 'seed-ecosystem');
  const storage = createObjectStorage(env);
  const comboService = createComboService({ db, redis });
  const couponService = createCouponService({ db });
  const memberships = createMembershipService({ db, access: createAccessService({ db, redis }) });

  try {
    const rows = await db
      .select({ restaurant: restaurants, merchant: merchants })
      .from(restaurants)
      .innerJoin(merchants, eq(merchants.id, restaurants.merchantId))
      .where(
        and(
          eq(restaurants.status, 'live'),
          inArray(merchants.cvr, [DEMO.merchantCvr, ...DEMO.cityOwners.map((o) => o.cvr)]),
        ),
      )
      .orderBy(restaurants.createdAt);
    if (rows.length < 2) {
      console.error('Run `npm run db:seed:dev` and `npm run db:seed:food` first.');
      process.exit(1);
    }
    const passwordHash = await hash(DEMO.password);

    const people: User[] = [];
    for (const c of DEMO.orderCustomers) {
      const { user } = await ensureUser(
        db,
        passwordHash,
        c.local,
        c.firstName,
        c.lastName,
        c.phone,
      );
      await db.insert(customers).values({ userId: user.id }).onConflictDoNothing();
      people.push(user);
    }
    // The customers to order with: each gets a saved address the local address search knows.
    const provider = createAddressProvider(env);
    const addresses =
      provider instanceof UnconfiguredAddressProvider
        ? null
        : createAddressService({ db, redis, provider });
    const buyers: User[] = [];
    for (const b of DEMO.buyers) {
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.email, `${b.local}@${DEMO.domain}`))
        .limit(1);
      if (!user) continue;
      buyers.push(user);
      const [saved] = await db
        .select({ id: customerAddresses.id })
        .from(customerAddresses)
        .where(eq(customerAddresses.customerId, user.id))
        .limit(1);
      const [hit] = saved || !addresses ? [] : await addresses.autocomplete(b.address);
      if (hit && addresses)
        await createCustomerAddressService({ db, addresses }).create(user.id, {
          providerId: hit.id,
          label: 'Hjem',
        });
    }

    let orders = 0;
    let live = 0;
    for (const [i, { restaurant, merchant }] of rows.entries()) {
      const key = restaurant.slug.replace(/^demo-/, '');
      const staff = {} as Record<StaffRole, User>;
      for (const [j, role] of ROLES.entries()) {
        const [first, last] = STAFF_NAMES[(i * ROLES.length + j) % STAFF_NAMES.length]!;
        const { user, created } = await ensureUser(
          db,
          passwordHash,
          demoStaffEmail(role, key).split('@')[0]!,
          first,
          last,
          role === 'driver' ? `+45203040${String(i + 10)}` : undefined,
        );
        if (created)
          await memberships.addMember({
            merchantId: merchant.id,
            userId: user.id,
            roles: [{ restaurantId: restaurant.id, role }],
          });
        staff[role] = user;
      }
      const shop: Shop = {
        restaurant,
        merchant,
        key,
        staff,
        ...(await loadDishes(db, restaurant.id)),
        zones: await db
          .select()
          .from(deliveryZones)
          .where(eq(deliveryZones.restaurantId, restaurant.id)),
      };
      await ensureCombo(db, storage, comboService, shop);
      const [coupon] = await db
        .select({ id: coupons.id })
        .from(coupons)
        .where(and(eq(coupons.restaurantId, restaurant.id), eq(coupons.code, DEMO.couponCode)))
        .limit(1);
      if (!coupon)
        await couponService.create(
          { restaurantId: restaurant.id, merchantId: restaurant.merchantId },
          createCouponBody.parse({
            code: DEMO.couponCode,
            type: 'percent',
            percent: 10,
            maxDiscountOre: 5000,
            minSubtotalOre: 10000,
          }),
          SYSTEM_ACTOR,
        );
      // Each buyer has a past to look back on in their own city.
      const buyer =
        buyers.find((_, n) => DEMO.buyers[n]!.postcodes.test(restaurant.addressPostcode ?? '')) ??
        null;
      const past = await seedHistory(db, shop, people, buyer);
      const open = await seedLive(db, shop, people, again);
      orders += past;
      live += open;
      if (buyer && i % 3 === 0)
        await db
          .insert(favorites)
          .values({ userId: buyer.id, restaurantId: restaurant.id })
          .onConflictDoNothing();
      console.log(
        `  ${restaurant.name.padEnd(24)} ${String(past).padStart(2)} past orders, ${open} in progress   *.${key}@${DEMO.domain}`,
      );
    }
    await seedComplaints(db);
    console.log(
      `\n${rows.length} restaurants ready: ${orders} past orders and ${live} in progress added.`,
    );
    console.log(
      `\nStaff logins (password ${DEMO.password}): <role>.<restaurant>@${DEMO.domain}, e.g. ${demoStaffEmail('manager', rows[0]!.restaurant.slug.replace(/^demo-/, ''))}`,
    );
    console.log(`  roles: ${ROLES.join(', ')}`);
    console.log(
      `Order as: ${DEMO.buyers.map((b) => `${b.local}@${DEMO.domain}`).join(', ')}   coupon everywhere: ${DEMO.couponCode}`,
    );
  } finally {
    await pool.end();
    redis.disconnect();
  }
}

await main();
