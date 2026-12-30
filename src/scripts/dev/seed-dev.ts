import 'dotenv/config';
import { hash } from '@node-rs/argon2';
import { and, eq, inArray, like, or, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { authConfigFromEnv } from '../../config/app-config.js';
import { createDb, createPool, type Db } from '../../config/db.js';
import { loadEnv } from '../../config/env.js';
import { originalKey, variantFolder, variantKey } from '../../config/media.js';
import { createAddressProvider } from '../../config/providers.js';
import { createRedis } from '../../config/redis.js';
import { UnconfiguredAddressProvider } from '../../integrations/address/address-provider.js';
import type { Redis } from 'ioredis';
import { openingHours, restaurantCuisines } from '../../models/hours.js';
import { media, type MediaVariants } from '../../models/media.js';
import { merchants, restaurants, type StaffRole } from '../../models/merchants.js';
import { comboSlotChoices, comboSlots, combos } from '../../models/combos.js';
import { menuItems } from '../../models/menu.js';
import { checkouts, orderItems, payments, restaurantOrders } from '../../models/orders.js';
import { reviews } from '../../models/reviews.js';
import { paymentTransactions } from '../../models/delivery.js';
import { terminalTransactions } from '../../models/pos.js';
import { paymentAccounts } from '../../models/online-payments.js';
import { coupons } from '../../models/coupons.js';
import { appSettings } from '../../models/platform.js';
import { ONLINE_ENABLED_SETTING } from '../../config/online-payments.js';
import { refreshRatingStats } from '../../services/review.service.js';
import { posDevices, soldTerminals } from '../../models/onboarding.js';
import { staffDevices } from '../../models/staff.js';
import { adminUsers, customers, users } from '../../models/users.js';
import { SYSTEM_ACTOR } from '../../services/audit.service.js';
import { createAccessService } from '../../services/access.service.js';
import { createAddressService, syncPostcodes } from '../../services/address.service.js';
import { createCustomerAddressService } from '../../services/customer-address.service.js';
import { mediaFolder } from '../../services/media.service.js';
import { createMembershipService } from '../../services/membership.service.js';
import { createMenuImportService } from '../../services/menu-import.service.js';
import { createZoneService } from '../../services/zone.service.js';
import type { CreateZoneBody } from '../../validators/zone.validators.js';
import { createMenuService } from '../../services/menu.service.js';
import { encrypt } from '../../utils/crypto.js';
import { otpauthUrl } from '../../utils/totp.js';
import { cityTerminalSerial, DEMO, demoStaffEmail } from './demo-data.js';

/**
 * Local demo data for trying the API by hand (Postman, the docs UI). Development only.
 *   npm run db:seed:dev            creates the demo accounts once (skips if they exist)
 *   npm run db:seed:dev -- --reset deletes the demo data first, then seeds again
 *
 * All demo accounts share one password. The admin's TOTP secret is fixed so the Postman
 * collection can compute the code itself; never use this in a shared or production database.
 */
/* eslint-disable no-console -- CLI output */

const email = (local: string) => `${local}@${DEMO.domain}`;
const STAFF: StaffRole[] = ['manager', 'cashier', 'kitchen', 'driver'];

const MENU_CSV = [
  'category;sku;name_da;name_en;price;allergens;dietary;variants;modifier_groups',
  'Pizza;P1;Margherita;Margherita;79;"gluten;milk";vegetarian;"Lille=79;Stor=99*;Familie=189";"toppings;dressing"',
  'Pizza;P2;Pepperoni;Pepperoni;89;"gluten;milk";spicy_1;"Lille=89;Stor=109*;Familie=199";"toppings;dressing"',
  'Pizza;P3;Vegetariana;Vegetarian;85;"gluten;milk;celery";vegetarian;"Lille=85;Stor=105*";"toppings;dressing"',
  'Salater;S1;Kyllingesalat;Chicken salad;75;"eggs;mustard";;;dressing',
  'Drikke;D1;Coca-Cola 0,5 l;Coca-Cola 0.5 l;25;none;;;',
  'Drikke;D2;Danskvand 0,5 l;Sparkling water 0.5 l;20;none;vegan;;',
].join('\n');

const DEMO_ZONES: CreateZoneBody[] = [
  {
    kind: 'radius',
    name: 'Indre by (3 km)',
    radiusM: 3000,
    deliveryFeeOre: 2900,
    minOrderOre: 10000,
    extraMinutes: 0,
    priority: 0,
    active: true,
  },
  {
    kind: 'radius',
    name: 'Ydre zone (6 km)',
    radiusM: 6000,
    deliveryFeeOre: 4900,
    minOrderOre: 20000,
    extraMinutes: 10,
    priority: 1,
    active: true,
  },
];

const MENU_GROUPS = [
  {
    code: 'toppings',
    nameDa: 'Ekstra fyld',
    nameEn: 'Extra toppings',
    minSelect: 0,
    maxSelect: 5,
    options: ['Skinke', 'Pepperoni', 'Champignon', 'Oliven', 'Jalapeño'].map((nameDa) => ({
      nameDa,
      priceDeltaOre: 1000,
    })),
  },
  {
    code: 'dressing',
    nameDa: 'Vælg dressing',
    nameEn: 'Choose dressing',
    minSelect: 1,
    maxSelect: 1,
    options: [
      { nameDa: 'Hvidløg', priceDeltaOre: 0 },
      { nameDa: 'Chili', priceDeltaOre: 0 },
      { nameDa: 'Uden dressing', priceDeltaOre: 0 },
    ],
  },
];

/** F24: the demo terminal's id at the (sandbox) vendor. */
const DEMO_TERMINAL_ID = 'TID-DEMO-0001';
const DEMO_PAYMENT_ACCOUNT_ID = 'sbx_acct_demo_pizzeria';

/** F23: demo reviewers, so the pizzeria shows a rating (5 reviews, average 4.2). */
const REVIEWERS = [
  {
    local: 'reviewer1',
    firstName: 'Mette',
    lastName: 'Larsen',
    rating: 5,
    comment: 'Sprød bund og masser af fyld. Kommer igen!',
  },
  {
    local: 'reviewer2',
    firstName: 'Jonas',
    lastName: 'Holm',
    rating: 4,
    comment: 'God pizza, lidt ventetid ved disken.',
  },
  { local: 'reviewer3', firstName: 'Sara', lastName: 'Nielsen', rating: 5, comment: null },
  {
    local: 'reviewer4',
    firstName: 'Ali',
    lastName: 'Demir',
    rating: 4,
    comment: 'Fin margherita til prisen.',
  },
  {
    local: 'reviewer5',
    firstName: 'Freja',
    lastName: 'Møller',
    rating: 3,
    comment: 'Smagte godt, men var lunken.',
  },
] as const;

/**
 * Completed pickup orders at the pizzeria: one per reviewer (with a review, the last one with the
 * restaurant's reply), and one for the demo customer without a review (Postman reviews and
 * re-orders it). Local demo data only.
 */
async function seedReviews(
  db: Db,
  input: {
    restaurant: { id: string; name: string };
    merchant: { cvr: string; legalName: string };
    merchantId: string;
    customerId: string;
    customerPhone: string;
    ownerId: string;
    passwordHash: string;
  },
) {
  const [dish] = await db
    .select()
    .from(menuItems)
    .where(eq(menuItems.restaurantId, input.restaurant.id))
    .limit(1);
  if (!dish) return;
  const snapshot = {
    name: input.restaurant.name,
    cvr: input.merchant.cvr,
    legalName: input.merchant.legalName,
    phone: null,
    street: null,
    postcode: null,
    city: null,
  };
  const vatOre = Math.round(dish.basePriceOre - dish.basePriceOre / (1 + dish.vatRateBp / 10_000));
  const order = async (
    userId: string,
    name: string,
    phone: string,
    n: number,
    daysAgo: number,
    collection: 'cash' | 'terminal' = 'cash',
  ) => {
    const at = new Date(Date.now() - daysAgo * 86_400_000);
    await db.insert(customers).values({ userId }).onConflictDoNothing();
    const [checkout] = await db
      .insert(checkouts)
      .values({
        customerId: userId,
        contact: { name, phone },
        contactPhone: phone,
        idempotencyScope: `u:${userId}`,
        idempotencyKey: `demo-review-${n}`,
        totalOre: dish.basePriceOre,
        createdAt: at,
      })
      .returning();
    const [o] = await db
      .insert(restaurantOrders)
      .values({
        checkoutId: checkout!.id,
        restaurantId: input.restaurant.id,
        customerId: userId,
        orderNumber: `DEMO-${String(n).padStart(3, '0')}`,
        fulfilment: 'pickup',
        status: 'completed',
        contact: { name, phone },
        restaurantSnapshot: snapshot,
        itemsSubtotalOre: dish.basePriceOre,
        totalOre: dish.basePriceOre,
        vatBreakdown: [{ rateBp: dish.vatRateBp, grossOre: dish.basePriceOre, vatOre }],
        prepMinutes: 15,
        releasedAt: at,
        acceptedAt: at,
        readyAt: at,
        completedAt: at,
        closedAt: at,
        createdAt: at,
      })
      .returning();
    await db.insert(orderItems).values({
      restaurantOrderId: o!.id,
      restaurantId: input.restaurant.id,
      itemId: dish.id,
      nameDa: dish.nameDa,
      unitPriceOre: dish.basePriceOre,
      qty: 1,
      lineTotalOre: dish.basePriceOre,
      vatRateBp: dish.vatRateBp,
      vatOre,
    });
    const [pay] = await db
      .insert(payments)
      .values({
        restaurantOrderId: o!.id,
        restaurantId: input.restaurant.id,
        method: 'pay_at_pickup',
        status: 'paid',
        amountDueOre: dish.basePriceOre,
        amountPaidOre: dish.basePriceOre,
        paidConfirmedBy: 'cashier',
        collectionMethod: collection,
        paidAt: at,
      })
      .returning();
    if (collection === 'terminal') {
      // F24: what the cashier recorded; the terminal transaction is matched to it.
      await db.insert(paymentTransactions).values({
        paymentId: pay!.id,
        restaurantId: input.restaurant.id,
        type: 'terminal_collection',
        amountOre: dish.basePriceOre,
        createdAt: at,
      });
    }
    return { order: o!, at, amountOre: dish.basePriceOre };
  };

  let n = 900;
  for (const [i, r] of REVIEWERS.entries()) {
    const [u] = await db
      .insert(users)
      .values({
        email: email(r.local),
        emailVerifiedAt: new Date(),
        passwordHash: input.passwordHash,
        firstName: r.firstName,
        lastName: r.lastName,
      })
      .returning();
    const { order: o, at } = await order(u!.id, r.firstName, `+4520000${90 + i}`, n++, 10 - i);
    const last = i === REVIEWERS.length - 1;
    await db.insert(reviews).values({
      restaurantOrderId: o.id,
      restaurantId: input.restaurant.id,
      customerUserId: u!.id,
      rating: r.rating,
      comment: r.comment,
      status: 'published',
      createdAt: at,
      updatedAt: at,
      ...(last
        ? {
            reply: 'Tak for besøget! Vi har skruet op for ovnen.',
            replyBy: input.ownerId,
            repliedAt: at,
          }
        : {}),
    });
  }
  // The demo customer: completed yesterday, no review yet.
  await order(input.customerId, 'Kunde', input.customerPhone, n++, 1);
  await refreshRatingStats(db, input.restaurant.id);

  // F24: the demo terminal is connected to the pizzeria. An order paid by terminal two hours ago,
  // and its terminal transaction 25 minutes later (too far for automatic matching): the manager
  // matches it by hand in Postman ("Terminal transactions").
  await db
    .update(posDevices)
    .set({ restaurantId: input.restaurant.id, terminalId: DEMO_TERMINAL_ID })
    .where(
      and(eq(posDevices.merchantId, input.merchantId), eq(posDevices.serialNo, 'SN-DEMO-0001')),
    );
  const paid = await order(input.customerId, 'Kunde', input.customerPhone, n, 2 / 24, 'terminal');
  await db.insert(terminalTransactions).values({
    provider: 'default',
    providerTxId: 'demo-tx-0001',
    merchantId: input.merchantId,
    restaurantId: input.restaurant.id,
    terminalId: DEMO_TERMINAL_ID,
    amountOre: paid.amountOre,
    method: 'card',
    status: 'approved',
    occurredAt: new Date(paid.at.getTime() + 25 * 60_000),
    maskedPan: '•••• 4242',
    source: 'import',
  });

  // F25: the pizzeria finished onboarding at the sandbox payment provider, and online payments
  // are switched on locally. They show at checkout only when PAYMENTS_SANDBOX_WEBHOOK_SECRET is
  // set (the sandbox provider); Postman's "Online payments" folder pays with a signed webhook.
  await db.insert(paymentAccounts).values({
    restaurantId: input.restaurant.id,
    provider: 'default',
    accountId: DEMO_PAYMENT_ACCOUNT_ID,
    status: 'enabled',
    chargesEnabled: true,
    payoutsEnabled: true,
  });
  await db
    .insert(appSettings)
    .values({ key: ONLINE_ENABLED_SETTING, value: 1 })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: 1 } });

  // F27: a restaurant-funded welcome code (Postman's checkout folder uses it).
  await db.insert(coupons).values({
    restaurantId: input.restaurant.id,
    code: DEMO.couponCode,
    type: 'percent',
    percent: 10,
    maxDiscountOre: 5000,
    minSubtotalOre: 10000,
  });

  // F28: a meal deal: any pizza (Pepperoni +10 kr) and a drink, 119 kr.
  const dishes = await db
    .select({ id: menuItems.id, sku: menuItems.sku })
    .from(menuItems)
    .where(eq(menuItems.restaurantId, input.restaurant.id));
  const bySku = (sku: string) => dishes.find((d) => d.sku === sku)!.id;
  const [combo] = await db
    .insert(combos)
    .values({
      restaurantId: input.restaurant.id,
      nameDa: 'Pizzamenu',
      nameEn: 'Pizza deal',
      descriptionDa: 'En stor pizza og en drik',
      descriptionEn: 'A large pizza and a drink',
      priceOre: 11900,
    })
    .returning();
  const slot = async (
    sort: number,
    nameDa: string,
    nameEn: string,
    choices: { sku: string; supplementOre?: number }[],
  ) => {
    const [row] = await db
      .insert(comboSlots)
      .values({ restaurantId: input.restaurant.id, comboId: combo!.id, nameDa, nameEn, sort })
      .returning();
    await db.insert(comboSlotChoices).values(
      choices.map((c, i) => ({
        restaurantId: input.restaurant.id,
        slotId: row!.id,
        itemId: bySku(c.sku),
        supplementOre: c.supplementOre ?? 0,
        sort: i,
      })),
    );
  };
  await slot(0, 'Vælg en pizza', 'Choose a pizza', [
    { sku: 'P1' },
    { sku: 'P2', supplementOre: 1000 },
    { sku: 'P3' },
  ]);
  await slot(1, 'Vælg en drik', 'Choose a drink', [{ sku: 'D1' }, { sku: 'D2' }]);
}

async function reset(db: Db, redis: Redis) {
  const demoUsers = await db
    .select({ id: users.id })
    .from(users)
    .where(
      or(
        // `npm run db:seed:ecosystem`: one login per role and restaurant.
        ...STAFF.map((r) => like(users.email, demoStaffEmail(r, '%'))),
        inArray(users.email, [
          email('admin'),
          ...DEMO.extraAdmins.map((a) => email(a.local)),
          email('owner'),
          email('customer'),
          // Created by accepting the Postman staff invite (F15).
          email('invitee'),
          ...STAFF.map((r) => email(r)),
          ...REVIEWERS.map((r) => email(r.local)),
          // `npm run db:seed:food`: city owners and test customers.
          ...DEMO.cityOwners.map((o) => email(o.local)),
          ...DEMO.cityCustomers.map((c) => email(c.local)),
          ...DEMO.orderCustomers.map((c) => email(c.local)),
        ]),
      ),
    );
  // The demo merchant, and the one created by approving the demo application (Postman).
  const demoMerchants = await db
    .select({ id: merchants.id })
    .from(merchants)
    .where(
      inArray(merchants.cvr, [
        DEMO.merchantCvr,
        DEMO.applyCvr,
        ...DEMO.cityOwners.map((o) => o.cvr),
      ]),
    );
  // Kitchen screen logins (F15) are users of their own; collect them before their devices go.
  const deviceUsers = demoMerchants.length
    ? await db
        .select({ id: staffDevices.userId })
        .from(staffDevices)
        .where(
          inArray(
            staffDevices.merchantId,
            demoMerchants.map((m) => m.id),
          ),
        )
    : [];
  demoUsers.push(...deviceUsers);
  // Restaurant children cascade, except inside the menu (restrict FKs between menu tables).
  for (const merchant of demoMerchants) {
    const rs = await db
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(eq(restaurants.merchantId, merchant.id));
    for (const r of rs) {
      // r.id is a uuid read from the database, never user input.
      // Orders keep restaurants (restrict FK): demo checkouts go first (their orders cascade).
      await db.execute(
        sql.raw(`delete from checkouts where id in
           (select checkout_id from restaurant_orders where restaurant_id = '${r.id}');`),
      );
      await db.execute(
        sql.raw(`delete from combos where restaurant_id = '${r.id}';
         delete from menu_item_allergens where restaurant_id = '${r.id}';
         delete from menu_item_modifier_groups where restaurant_id = '${r.id}';
         delete from item_variants where restaurant_id = '${r.id}';
         delete from menu_items where restaurant_id = '${r.id}';
         delete from menu_categories where restaurant_id = '${r.id}';
         delete from modifier_options where restaurant_id = '${r.id}';
         delete from modifier_groups where restaurant_id = '${r.id}';
         delete from payment_transactions where restaurant_id = '${r.id}';`),
      );
    }
    await db.delete(restaurants).where(eq(restaurants.merchantId, merchant.id));
    await db.delete(merchants).where(eq(merchants.id, merchant.id));
  }
  if (demoUsers.length) {
    await db.delete(users).where(
      inArray(
        users.id,
        demoUsers.map((u) => u.id),
      ),
    );
  }
  await db
    .delete(soldTerminals)
    .where(
      inArray(soldTerminals.serialNo, [
        'SN-DEMO-0001',
        'SN-DEMO-0002',
        ...DEMO.cityOwners.map((o) => cityTerminalSerial(o.cvr)),
      ]),
    );
  // Local auth rate limits (login, TOTP, password reset): repeated Postman runs hit them quickly.
  const keys = [...(await redis.keys('rl:auth:*')), ...(await redis.keys('rl:staff:*'))];
  if (keys.length) await redis.del(...keys);
  console.log('Demo data removed.');
}

const fakeVariants = (folder: string): MediaVariants =>
  Object.fromEntries(
    (['thumb', 'card', 'full'] as const).map((name) => [
      name,
      {
        width: 256,
        height: 256,
        webp: { key: variantKey(folder, name, 'webp'), bytes: 1 },
        avif: { key: variantKey(folder, name, 'avif'), bytes: 1 },
      },
    ]),
  );

async function main() {
  const env = loadEnv();
  if (env.NODE_ENV === 'production') {
    console.error('Refusing to seed demo data in production.');
    process.exit(1);
  }
  const pool = createPool(env.DATABASE_URL, 2);
  const db = createDb(pool);
  const redis = createRedis(env.REDIS_URL, 'seed-dev');
  const access = createAccessService({ db, redis });
  const memberships = createMembershipService({ db, access });
  const menu = createMenuService({ db, redis });
  const imports = createMenuImportService({ db, menu });

  try {
    if (process.argv.includes('--reset')) await reset(db, redis);

    const [existing] = await db
      .select()
      .from(users)
      .where(eq(users.email, email('owner')));
    if (existing) {
      console.log('Demo data already exists (use `npm run db:seed:dev -- --reset` to recreate).');
      return;
    }

    const passwordHash = await hash(DEMO.password);
    const newUser = async (local: string, firstName: string) => {
      const [u] = await db
        .insert(users)
        .values({ email: email(local), emailVerifiedAt: new Date(), passwordHash, firstName })
        .returning();
      return u!;
    };

    // Platform admin (super) with a fixed TOTP secret.
    const admin = await newUser('admin', 'Admin');
    await db.insert(adminUsers).values({
      userId: admin.id,
      role: 'super',
      totpSecretEnc: encrypt(authConfigFromEnv(env).encryptionKey, DEMO.adminTotpSecret),
    });
    for (const extra of DEMO.extraAdmins) {
      const u = await newUser(extra.local, extra.firstName);
      await db.update(users).set({ lastName: 'Admin' }).where(eq(users.id, u.id));
      await db.insert(adminUsers).values({
        userId: u.id,
        role: extra.role,
        totpSecretEnc: encrypt(authConfigFromEnv(env).encryptionKey, extra.totpSecret),
      });
    }

    // Customer.
    const customer = await newUser('customer', 'Kunde');
    // A verified phone, so the customer can check out (F13).
    await db
      .update(users)
      .set({ phoneE164: DEMO.customerPhone, phoneVerifiedAt: new Date() })
      .where(eq(users.id, customer.id));
    await db.insert(customers).values({ userId: customer.id });

    // Verified merchant with a verified POS terminal.
    const [merchant] = await db
      .insert(merchants)
      .values({
        legalName: 'Demo Restaurant ApS',
        cvr: DEMO.merchantCvr,
        cvrVerified: true,
        status: 'verified',
        verifiedAt: new Date(),
        addressStreet: 'Vesterbrogade 1',
        addressPostcode: '1620',
        addressCity: 'København V',
        contactEmail: email('owner'),
      })
      .returning();
    const batch = uuidv7();
    await db.insert(soldTerminals).values([
      {
        provider: 'default',
        serialNo: 'SN-DEMO-0001',
        invoiceNo: 'INV-DEMO-0001',
        soldToCvr: DEMO.merchantCvr,
        importedBatchId: batch,
      },
      // Unclaimed terminal for trying the onboarding application flow (CVR 20000007).
      {
        provider: 'default',
        serialNo: 'SN-DEMO-0002',
        invoiceNo: 'INV-DEMO-0002',
        soldToCvr: DEMO.applyCvr,
        importedBatchId: batch,
      },
    ]);
    await db.insert(posDevices).values({
      merchantId: merchant!.id,
      provider: 'default',
      serialNo: 'SN-DEMO-0001',
      invoiceNo: 'INV-DEMO-0001',
      status: 'verified',
      matchResult: 'match',
    });

    const restaurant = async (name: string, slug: string, cuisine: string, street: string) => {
      const [r] = await db
        .insert(restaurants)
        .values({
          merchantId: merchant!.id,
          name,
          slug,
          phone: '+4533123456',
          addressStreet: street,
          addressPostcode: '1620',
          addressCity: 'København V',
          location: { lng: 12.5646, lat: 55.6736 },
          descriptionDa: `${name} — demo-restaurant til lokal test.`,
          // Joined three months ago, so closed months have statements to open (F20).
          createdAt: new Date(Date.now() - 90 * 24 * 3600_000),
        })
        .returning();
      await db.insert(restaurantCuisines).values({ restaurantId: r!.id, cuisineCode: cuisine });
      await db.insert(openingHours).values(
        [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
          restaurantId: r!.id,
          weekday,
          opensAt: process.argv.includes('--e2e') ? '00:00' : '10:00',
          closesAt: process.argv.includes('--e2e') ? '24:00' : '23:00',
        })),
      );
      return r!;
    };
    // Live, with a menu and a (placeholder) logo: try the public endpoints and menu editing.
    const pizzeria = await restaurant(
      'Demo Pizzeria',
      'demo-pizzeria',
      'pizza',
      'Vesterbrogade 10',
    );
    // Draft, no menu and no logo: try building a menu and the go-live check.
    const burger = await restaurant('Demo Burger', 'demo-burger', 'burger', 'Vesterbrogade 20');

    const owner = await newUser('owner', 'Ejer');
    await memberships.addMember({ merchantId: merchant!.id, userId: owner.id, isOwner: true });
    for (const role of STAFF) {
      const u = await newUser(role, role[0]!.toUpperCase() + role.slice(1));
      await memberships.addMember({
        merchantId: merchant!.id,
        userId: u.id,
        roles: [
          { restaurantId: pizzeria.id, role },
          { restaurantId: burger.id, role },
        ],
      });
    }

    const scope = { restaurantId: pizzeria.id, merchantId: merchant!.id };
    for (const group of MENU_GROUPS) await menu.createGroup(scope, group, SYSTEM_ACTOR);
    await imports.run(
      scope,
      { format: 'csv', body: MENU_CSV, dryRun: false, mode: 'merge' },
      SYSTEM_ACTOR,
      owner.id,
    );

    const logoId = uuidv7();
    const logoKey = originalKey(await mediaFolder(db, pizzeria.id), 'logo', logoId);
    await db.insert(media).values({
      id: logoId,
      restaurantId: pizzeria.id,
      purpose: 'logo',
      status: 'ready',
      contentType: 'image/png',
      declaredBytes: 1,
      originalKey: logoKey,
      variants: fakeVariants(variantFolder(logoKey, 'logo')),
      width: 256,
      height: 256,
      processedAt: new Date(),
      attachedToType: 'restaurant_logo',
      attachedToId: pizzeria.id,
      attachedAt: new Date(),
    });
    // Delivery zones (F10): inner ring cheaper, outer ring with a higher minimum order.
    const zones = createZoneService({ db });
    for (const zone of DEMO_ZONES) await zones.create(scope, zone, SYSTEM_ACTOR);
    await db.update(restaurants).set({ status: 'live' }).where(eq(restaurants.id, pizzeria.id));
    // Reviews (F23): completed demo orders with reviews, so the pizzeria has a rating.
    await seedReviews(db, {
      restaurant: { id: pizzeria.id, name: 'Demo Pizzeria' },
      merchant: { cvr: merchant!.cvr, legalName: merchant!.legalName },
      merchantId: merchant!.id,
      customerId: customer.id,
      customerPhone: DEMO.customerPhone,
      ownerId: owner.id,
      passwordHash,
    });

    // Postcodes and a saved home address for the customer (F09), when a provider is configured.
    const provider = createAddressProvider(env);
    let home = 'none (ADDRESS_PROVIDER not configured)';
    if (!(provider instanceof UnconfiguredAddressProvider)) {
      await syncPostcodes(db, provider);
      const addresses = createAddressService({ db, redis, provider });
      const [first] = await addresses.autocomplete('Vesterbrogade 10');
      if (first) {
        const saved = await createCustomerAddressService({ db, addresses }).create(customer.id, {
          providerId: first.id,
          label: 'Hjem',
          floor: '3',
          door: 'th',
          instructions: 'Ring på hos Kunde',
        });
        home = `${saved.street} ${saved.houseNo}, ${saved.postcode} ${saved.city}`;
      }
    }

    console.log(`
Demo data created. Password for every account: ${DEMO.password}

  admin (super, TOTP)   ${email('admin')}
${DEMO.extraAdmins.map((a) => `  ${`${a.local} (${a.role}, TOTP)`.padEnd(22)}${email(a.local)}`).join('\n')}
  owner                ${email('owner')}
  manager / cashier / kitchen / driver   ${STAFF.map((r) => email(r)).join(', ')}
  customer              ${email('customer')}   phone ${DEMO.customerPhone} (verified)   saved address: ${home}

  Demo Pizzeria (live)  ${pizzeria.id}   public slug: demo-pizzeria
                        delivery zones: 3 km (29 kr, min. 100 kr) and 6 km (49 kr, min. 200 kr)
  Demo Burger  (draft)  ${burger.id}
  Unclaimed POS terminal for an application: serial SN-DEMO-0002, invoice INV-DEMO-0002, CVR ${DEMO.applyCvr}

Admin TOTP (skipped when DEV_SKIP_ADMIN_TOTP=true; otherwise Postman computes it, or add to an authenticator app):
  ${otpauthUrl(DEMO.adminTotpSecret, email('admin'))}
${DEMO.extraAdmins.map((a) => `  ${otpauthUrl(a.totpSecret, email(a.local))}`).join('\n')}
`);
  } finally {
    await pool.end();
    redis.disconnect();
  }
}

await main();
