import { nativeDevices } from '../models/mobile.js';
import { verify } from '@node-rs/argon2';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { ACTIVE_ASSIGNMENT_STATUSES } from '../config/delivery.js';
import type { Db } from '../config/db.js';
import {
  DELETED_NAME,
  EXPORT_COOLDOWN_MINUTES,
  EXPORT_FORMAT,
  EXPORT_TTL_HOURS,
  PRIVACY_EVENTS,
  REAUTH_OTP_PURPOSE,
  RETENTION,
} from '../config/privacy.js';
import { customerAddresses } from '../models/addresses.js';
import { complaintPhotos, complaints } from '../models/admin.js';
import { media } from '../models/media.js';
import { emailTokens, otpCodes, refreshTokens, userIdentities } from '../models/auth.js';
import { carts } from '../models/cart.js';
import { deliveryAssignments, refunds } from '../models/delivery.js';
import {
  merchantMemberships,
  merchants,
  membershipRestaurantRoles,
  restaurants,
} from '../models/merchants.js';
import { coupons } from '../models/coupons.js';
import { loyaltyCards, loyaltyStamps } from '../models/loyalty.js';
import { orderMessages } from '../models/messages.js';
import { notifications, pushSubscriptions } from '../models/notifications.js';
import {
  checkouts,
  OPEN_ORDER_STATUSES,
  orderItems,
  restaurantOrders,
  type OrderContact,
} from '../models/orders.js';
import { idempotencyKeys, outbox } from '../models/platform.js';
import {
  consents,
  CONSENT_TYPES,
  dataExports,
  deletionRequests,
  type ConsentType,
  type DataExport,
} from '../models/privacy.js';
import { favorites, reviewReports, reviews } from '../models/reviews.js';
import { staffInvites } from '../models/staff.js';
import { adminUsers, customers, users, type User } from '../models/users.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { decrypt, encrypt, sha256 } from '../utils/crypto.js';
import { AppError, Errors } from '../utils/errors.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { pushKeyForGuest } from './notification.service.js';
import { loadOrderParts } from './order-read.js';
import type { OtpService } from './otp.service.js';
import { enqueueEvent } from './outbox.service.js';

/*
 * Privacy & GDPR (F22): consents, "download my data", account deletion (anonymisation) and the
 * retention sweep. What each column gets is listed in `config/privacy.ts` (PII_REGISTRY).
 */

export const PrivacyErrors = {
  reauthRequired: () =>
    new AppError('REAUTH_REQUIRED', 400, 'Confirm with your password or an SMS code'),
  reauthFailed: () => new AppError('REAUTH_FAILED', 403, 'The password or code is not right'),
  openOrders: () =>
    new AppError(
      'ACCOUNT_HAS_OPEN_ORDERS',
      409,
      'Orders are still in progress: try again when they are finished',
    ),
  isOwner: () =>
    new AppError(
      'ACCOUNT_IS_OWNER',
      409,
      'You own a business on the platform: contact us to close it first',
    ),
  isAdmin: () => new AppError('ACCOUNT_IS_ADMIN', 409, 'Admin access must be removed first'),
  exportInProgress: (exportId: string) =>
    new AppError('EXPORT_IN_PROGRESS', 409, 'An export is already being made', { exportId }),
  exportTooSoon: (retryAfterSeconds: number) =>
    new AppError('EXPORT_TOO_SOON', 429, 'You asked for an export recently', {
      retryAfterSeconds,
    }),
  exportNotReady: () => new AppError('EXPORT_NOT_READY', 409, 'The export is not ready'),
  exportExpired: () => new AppError('EXPORT_EXPIRED', 410, 'The export has expired'),
};

export interface ReauthBody {
  password?: string | undefined;
  otp?: string | undefined;
}

const DELETED_CONTACT: OrderContact = { name: DELETED_NAME, phone: '' };
const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

/** Checkouts that belong to the person: their own, and guest checkouts with their verified phone. */
function checkoutsOf(user: Pick<User, 'id' | 'phoneE164' | 'phoneVerifiedAt'>): SQL {
  const own = eq(checkouts.customerId, user.id);
  return user.phoneE164 && user.phoneVerifiedAt
    ? or(own, and(isNull(checkouts.customerId), eq(checkouts.contactPhone, user.phoneE164)))!
    : own;
}

// ---------- export ----------

/** Everything we hold about the person, as plain JSON (F22 §3). */
export async function buildExport(db: DbOrTx, userId: string, now = new Date()) {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw Errors.notFound('User');
  const [customer] = await db.select().from(customers).where(eq(customers.userId, userId));
  const [
    addresses,
    consentRows,
    checkoutRows,
    sessions,
    push,
    complaintRows,
    memberships,
    identities,
  ] = await Promise.all([
    db.select().from(customerAddresses).where(eq(customerAddresses.customerId, userId)),
    db.select().from(consents).where(eq(consents.userId, userId)).orderBy(desc(consents.createdAt)),
    db.select().from(checkouts).where(checkoutsOf(user)).orderBy(desc(checkouts.createdAt)),
    db
      .select()
      .from(refreshTokens)
      .where(and(eq(refreshTokens.userId, userId), gt(refreshTokens.expiresAt, now))),
    db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId)),
    db.select().from(complaints).where(eq(complaints.customerUserId, userId)),
    db
      .select({ membership: merchantMemberships, legalName: merchants.legalName })
      .from(merchantMemberships)
      .innerJoin(merchants, eq(merchants.id, merchantMemberships.merchantId))
      .where(eq(merchantMemberships.userId, userId)),
    db.select().from(userIdentities).where(eq(userIdentities.userId, userId)),
  ]);
  const checkoutIds = checkoutRows.map((c) => c.id);
  const orderRows = checkoutIds.length
    ? await db
        .select()
        .from(restaurantOrders)
        .where(inArray(restaurantOrders.checkoutId, checkoutIds))
    : [];
  const parts = await loadOrderParts(
    db,
    orderRows.map((order) => ({ order, slug: null })),
  );
  const refundRows = orderRows.length
    ? await db
        .select()
        .from(refunds)
        .where(
          inArray(
            refunds.restaurantOrderId,
            orderRows.map((o) => o.id),
          ),
        )
    : [];
  const chatRows = orderRows.length
    ? await db
        .select()
        .from(orderMessages)
        .where(
          inArray(
            orderMessages.restaurantOrderId,
            orderRows.map((o) => o.id),
          ),
        )
        .orderBy(orderMessages.createdAt)
    : [];
  const [cardRows, rewardRows] = await Promise.all([
    db
      .select({ card: loyaltyCards, restaurant: restaurants.name })
      .from(loyaltyCards)
      .innerJoin(restaurants, eq(restaurants.id, loyaltyCards.restaurantId))
      .where(eq(loyaltyCards.customerUserId, userId)),
    db
      .select({ coupon: coupons, restaurant: restaurants.name })
      .from(coupons)
      .innerJoin(restaurants, eq(restaurants.id, coupons.restaurantId))
      .where(eq(coupons.customerUserId, userId)),
  ]);
  const roles = memberships.length
    ? await db
        .select({ role: membershipRestaurantRoles, restaurant: restaurants.name })
        .from(membershipRestaurantRoles)
        .innerJoin(restaurants, eq(restaurants.id, membershipRestaurantRoles.restaurantId))
        .where(
          inArray(
            membershipRestaurantRoles.membershipId,
            memberships.map((m) => m.membership.id),
          ),
        )
    : [];
  const messages = await db
    .select()
    .from(notifications)
    .where(eq(notifications.userId, userId))
    .orderBy(desc(notifications.createdAt))
    .limit(1000);
  const [deliveries] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(deliveryAssignments)
    .where(eq(deliveryAssignments.driverUserId, userId));
  const [reviewRows, favoriteRows, reportRows] = await Promise.all([
    db
      .select({ review: reviews, restaurant: restaurants.name })
      .from(reviews)
      .innerJoin(restaurants, eq(restaurants.id, reviews.restaurantId))
      .where(eq(reviews.customerUserId, userId))
      .orderBy(desc(reviews.createdAt)),
    db
      .select({ restaurant: restaurants.name, at: favorites.createdAt })
      .from(favorites)
      .innerJoin(restaurants, eq(restaurants.id, favorites.restaurantId))
      .where(eq(favorites.userId, userId)),
    db.select().from(reviewReports).where(eq(reviewReports.reporterUserId, userId)),
  ]);

  return {
    format: EXPORT_FORMAT,
    exportedAt: now.toISOString(),
    profile: {
      id: user.id,
      email: user.email,
      emailVerifiedAt: iso(user.emailVerifiedAt),
      pendingEmail: user.pendingEmail,
      phone: user.phoneE164,
      phoneVerifiedAt: iso(user.phoneVerifiedAt),
      firstName: user.firstName,
      lastName: user.lastName,
      locale: user.locale,
      status: user.status,
      createdAt: user.createdAt.toISOString(),
      lastLoginAt: iso(user.lastLoginAt),
      customer: customer
        ? {
            since: customer.createdAt.toISOString(),
            noShows: customer.noShowCount,
            marketingConsentAt: iso(customer.marketingConsentAt),
          }
        : null,
      /** Sign-in accounts from other providers (F02 §13), e.g. Google. */
      linkedAccounts: identities.map((i) => ({
        provider: i.provider,
        email: i.email,
        linkedAt: i.createdAt.toISOString(),
        lastUsedAt: iso(i.lastUsedAt),
      })),
    },
    addresses: addresses.map((a) => ({
      label: a.label,
      street: a.street,
      houseNo: a.houseNo,
      floor: a.floor,
      door: a.door,
      postcode: a.postcode,
      city: a.city,
      location: a.location,
      instructions: a.instructions,
      isDefault: a.isDefault,
      createdAt: a.createdAt.toISOString(),
    })),
    checkouts: checkoutRows.map((c) => ({
      id: c.id,
      createdAt: c.createdAt.toISOString(),
      contact: c.contact,
      totalOre: c.totalOre,
      asGuest: c.customerId === null,
      orders: parts
        .filter((p) => p.order.checkoutId === c.id)
        .map(({ order: o, payment, items, changes }) => ({
          orderNumber: o.orderNumber,
          restaurant: o.restaurantSnapshot.name,
          fulfilment: o.fulfilment,
          status: o.status,
          scheduledFor: iso(o.scheduledFor),
          address: o.address,
          note: o.note,
          items: items.map(({ item, modifiers }) => ({
            name: item.nameDa,
            variant: item.variant?.nameDa ?? null,
            options: modifiers.map((m) => m.nameDa),
            qty: item.qty,
            unitPriceOre: item.unitPriceOre,
            lineTotalOre: item.lineTotalOre,
            ...(item.offer ? { offer: item.offer.nameDa } : {}),
            note: item.note,
            forName: item.forName,
          })),
          changes: changes.map((x) => ({
            at: x.createdAt.toISOString(),
            lines: x.lines,
            amountOre: x.amountOre,
            refundOre: x.refundOre,
          })),
          messages: chatRows
            .filter((m) => m.restaurantOrderId === o.id)
            .map((m) => ({ from: m.sender, text: m.text, at: m.createdAt.toISOString() })),
          itemsSubtotalOre: o.itemsSubtotalOre,
          deliveryFeeOre: o.deliveryFeeOre,
          serviceFeeOre: o.serviceFeeOre,
          discountOre: o.discountOre,
          totalOre: o.totalOre,
          payment: payment
            ? {
                method: payment.method,
                status: payment.status,
                amountPaidOre: payment.amountPaidOre,
                paidAt: iso(payment.paidAt),
              }
            : null,
          refunds: refundRows
            .filter((r) => r.restaurantOrderId === o.id)
            .map((r) => ({ amountOre: r.amountOre, at: r.createdAt.toISOString() })),
          createdAt: o.createdAt.toISOString(),
          completedAt: iso(o.completedAt),
          cancelReason: o.cancelReason,
        })),
    })),
    complaints: complaintRows.map((c) => ({
      category: c.category,
      subject: c.subject,
      status: c.status,
      messages: c.messages.map((m) => ({ at: m.at, kind: m.kind, text: m.text })),
      resolution: c.resolution,
      createdAt: c.createdAt.toISOString(),
    })),
    reviews: reviewRows.map(({ review: r, restaurant }) => ({
      restaurant,
      rating: r.rating,
      comment: r.comment,
      status: r.status,
      reply: r.reply,
      createdAt: r.createdAt.toISOString(),
      editedAt: iso(r.editedAt),
    })),
    reviewReports: reportRows.map((r) => ({
      reason: r.reason,
      note: r.note,
      createdAt: r.createdAt.toISOString(),
    })),
    stampCards: cardRows.map(({ card, restaurant }) => ({
      restaurant,
      stamps: card.stamps,
      rewardsEarned: card.rewardsEarned,
    })),
    rewards: rewardRows.map(({ coupon: c, restaurant }) => ({
      restaurant,
      code: c.code,
      validUntil: iso(c.validUntil),
      used: c.usedCount > 0,
    })),
    favorites: favoriteRows.map((f) => ({ restaurant: f.restaurant, since: f.at.toISOString() })),
    consents: consentRows.map((c) => ({
      type: c.type,
      granted: c.granted,
      version: c.version,
      at: c.createdAt.toISOString(),
    })),
    notifications: messages.map((n) => ({
      channel: n.channel,
      template: n.templateKey,
      recipient: n.recipient.startsWith('user:') ? null : n.recipient,
      values: n.payload,
      status: n.status,
      createdAt: n.createdAt.toISOString(),
      readAt: iso(n.readAt),
    })),
    sessions: sessions.map((t) => ({
      createdAt: t.createdAt.toISOString(),
      expiresAt: t.expiresAt.toISOString(),
      revokedAt: iso(t.revokedAt),
      ip: t.ip,
      userAgent: t.userAgent,
    })),
    pushSubscriptions: push.map((p) => ({
      createdAt: p.createdAt.toISOString(),
      lastUsedAt: iso(p.lastUsedAt),
      userAgent: p.userAgent,
    })),
    staff: {
      memberships: memberships.map((m) => ({
        business: m.legalName,
        owner: m.membership.isOwner,
        status: m.membership.status,
        roles: roles
          .filter((r) => r.role.membershipId === m.membership.id)
          .map((r) => ({ restaurant: r.restaurant, role: r.role.role })),
        since: m.membership.createdAt.toISOString(),
      })),
      deliveries: deliveries?.n ?? 0,
    },
  };
}

export type DataExportContent = Awaited<ReturnType<typeof buildExport>>;

/** Worker: makes a pending export, encrypts it and tells the person (idempotent). */
export async function processExport(
  db: Db,
  encryptionKey: Buffer,
  exportId: string,
  now = new Date(),
): Promise<DataExport | null> {
  const [row] = await db.select().from(dataExports).where(eq(dataExports.id, exportId)).limit(1);
  if (!row || row.status !== 'pending') return row ?? null;
  try {
    const json = JSON.stringify(await buildExport(db, row.userId, now), null, 2);
    const expiresAt = new Date(now.getTime() + EXPORT_TTL_HOURS * 3600_000);
    return await db.transaction(async (tx) => {
      const [ready] = await tx
        .update(dataExports)
        .set({
          status: 'ready',
          contentEnc: encrypt(encryptionKey, json),
          bytes: Buffer.byteLength(json),
          readyAt: now,
          expiresAt,
        })
        .where(and(eq(dataExports.id, exportId), eq(dataExports.status, 'pending')))
        .returning();
      if (ready) {
        await enqueueEvent(tx, {
          aggregate: 'user',
          aggregateId: row.userId,
          eventType: PRIVACY_EVENTS.exportReady,
          payload: { userId: row.userId, exportId, expiresAt: expiresAt.toISOString() },
        });
      }
      return ready ?? null;
    });
  } catch (err) {
    const [failed] = await db
      .update(dataExports)
      .set({ status: 'failed', error: err instanceof Error ? err.message.slice(0, 500) : 'error' })
      .where(eq(dataExports.id, exportId))
      .returning();
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { failed });
  }
}

// ---------- anonymisation ----------

/** F32: deletes the photos of these complaints; without an owner, the hourly cleanup removes the files. */
async function removeComplaintPhotos(tx: DbOrTx, where: SQL) {
  const gone = await tx
    .delete(complaintPhotos)
    .where(
      inArray(
        complaintPhotos.complaintId,
        tx.select({ id: complaints.id }).from(complaints).where(where),
      ),
    )
    .returning({ id: complaintPhotos.id });
  if (!gone.length) return;
  await tx
    .update(media)
    .set({ attachedToType: null, attachedToId: null, attachedAt: null })
    .where(
      and(
        eq(media.attachedToType, 'complaint_photo'),
        inArray(
          media.attachedToId,
          gone.map((g) => g.id),
        ),
      ),
    );
}

/**
 * Removes a deleted account's personal data (F22 §3). Orders stay for the restaurants'
 * bookkeeping (amounts, items, dates, restaurant) without the customer's name, phone, address or
 * notes. Idempotent; the hourly sweep finishes any that did not complete.
 */
export async function anonymiseUser(db: Db, userId: string, now = new Date()): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).limit(1).for('update');
    if (!user || user.status !== 'deleted') return false;
    const phone = user.phoneE164;
    const verifiedPhone = user.phoneVerifiedAt ? phone : null;

    const theirCheckouts = tx.select({ id: checkouts.id }).from(checkouts).where(checkoutsOf(user));
    const theirOrders = tx
      .select({ id: restaurantOrders.id })
      .from(restaurantOrders)
      .where(inArray(restaurantOrders.checkoutId, theirCheckouts));
    await tx
      .update(orderItems)
      .set({ note: null, forName: null })
      .where(
        and(
          inArray(orderItems.restaurantOrderId, theirOrders),
          or(isNotNull(orderItems.note), isNotNull(orderItems.forName)),
        ),
      );
    // F38: the whole conversation about their orders; F40: cards, and rewards nobody else can use.
    await tx.delete(orderMessages).where(inArray(orderMessages.restaurantOrderId, theirOrders));
    await tx.delete(loyaltyCards).where(eq(loyaltyCards.customerUserId, userId));
    await tx.delete(loyaltyStamps).where(eq(loyaltyStamps.customerUserId, userId));
    await tx
      .update(coupons)
      .set({ active: false, deletedAt: now, updatedAt: now })
      .where(and(eq(coupons.customerUserId, userId), isNull(coupons.deletedAt)));
    await tx
      .update(restaurantOrders)
      .set({ contact: DELETED_CONTACT, address: null, addressPoint: null, note: null })
      .where(inArray(restaurantOrders.checkoutId, theirCheckouts));
    await tx
      .update(checkouts)
      .set({ contact: DELETED_CONTACT, contactPhone: '' })
      .where(checkoutsOf(user));

    // F32: complaint photos go (the cleanup deletes the files); the written case stays for disputes.
    await removeComplaintPhotos(
      tx,
      or(
        inArray(complaints.restaurantOrderId, theirOrders),
        eq(complaints.customerUserId, userId),
      )!,
    );

    await tx.delete(customerAddresses).where(eq(customerAddresses.customerId, userId));
    await tx.delete(carts).where(eq(carts.customerId, userId));
    const recipients = [user.email, phone, phone ? pushKeyForGuest(phone) : null].filter(
      (r): r is string => !!r,
    );
    await tx
      .delete(notifications)
      .where(
        recipients.length
          ? or(eq(notifications.userId, userId), inArray(notifications.recipient, recipients))
          : eq(notifications.userId, userId),
      );
    await tx
      .delete(pushSubscriptions)
      .where(
        verifiedPhone
          ? or(
              eq(pushSubscriptions.userId, userId),
              eq(pushSubscriptions.guestKey, sha256(verifiedPhone)),
            )
          : eq(pushSubscriptions.userId, userId),
      );
    await tx.delete(nativeDevices).where(eq(nativeDevices.userId, userId));
    await tx.delete(refreshTokens).where(eq(refreshTokens.userId, userId));
    await tx.delete(userIdentities).where(eq(userIdentities.userId, userId));
    await tx.delete(emailTokens).where(eq(emailTokens.userId, userId));
    await tx
      .delete(otpCodes)
      .where(
        phone
          ? or(eq(otpCodes.userId, userId), eq(otpCodes.phoneE164, phone))
          : eq(otpCodes.userId, userId),
      );
    await tx
      .delete(idempotencyKeys)
      .where(
        verifiedPhone
          ? inArray(idempotencyKeys.scope, [`u:${userId}`, `g:${sha256(verifiedPhone)}`])
          : eq(idempotencyKeys.scope, `u:${userId}`),
      );
    await tx.delete(dataExports).where(eq(dataExports.userId, userId));
    // F23: favourites and the user's own reports go; reviews stay, shown as "Anonym kunde".
    await tx.delete(favorites).where(eq(favorites.userId, userId));
    await tx.delete(reviewReports).where(eq(reviewReports.reporterUserId, userId));
    await tx
      .update(staffInvites)
      .set({ email: null, phoneE164: null, firstName: null, tokenHash: null })
      .where(eq(staffInvites.acceptedUserId, userId));
    await tx
      .update(customers)
      .set({ marketingConsentAt: null })
      .where(eq(customers.userId, userId));
    await tx
      .update(users)
      .set({
        email: null,
        emailVerifiedAt: null,
        phoneE164: null,
        phoneVerifiedAt: null,
        passwordHash: null,
        pendingEmail: null,
        firstName: DELETED_NAME,
        lastName: null,
        updatedAt: now,
      })
      .where(eq(users.id, userId));
    await tx
      .update(deletionRequests)
      .set({ completedAt: now })
      .where(and(eq(deletionRequests.userId, userId), isNull(deletionRequests.completedAt)));
    return true;
  });
}

// ---------- retention ----------

const daysAgo = (now: Date, days: number) => new Date(now.getTime() - days * 86_400_000);

/** The retention sweep (F22 §3), run by the worker's hourly housekeeping. Idempotent. */
export async function runRetentionSweep(db: Db, now = new Date()) {
  // Deletions whose anonymisation did not finish (crash between the two steps).
  const open = await db
    .select({ userId: deletionRequests.userId })
    .from(deletionRequests)
    .where(
      and(
        isNull(deletionRequests.completedAt),
        lte(deletionRequests.requestedAt, new Date(now.getTime() - 5 * 60_000)),
      ),
    )
    .limit(100);
  let anonymised = 0;
  for (const r of open) if (await anonymiseUser(db, r.userId, now)) anonymised++;

  // Guest checkouts after 12 months, once every order is finished.
  const oldGuest = sql`select c.id from checkouts c
    where c.customer_id is null and c.contact_phone <> ''
      and c.created_at < ${daysAgo(now, RETENTION.guestContactDays).toISOString()}::timestamptz
      and not exists (select 1 from restaurant_orders o where o.checkout_id = c.id and o.closed_at is null)
    limit 1000`;
  const guestIds = (await db.execute<{ id: string }>(oldGuest)).rows.map((r) => r.id);
  if (guestIds.length) {
    await db.transaction(async (tx) => {
      await tx
        .update(orderItems)
        .set({ note: null, forName: null })
        .where(
          inArray(
            orderItems.restaurantOrderId,
            tx
              .select({ id: restaurantOrders.id })
              .from(restaurantOrders)
              .where(inArray(restaurantOrders.checkoutId, guestIds)),
          ),
        );
      await tx
        .update(restaurantOrders)
        .set({ contact: DELETED_CONTACT, address: null, addressPoint: null, note: null })
        .where(inArray(restaurantOrders.checkoutId, guestIds));
      await tx
        .update(checkouts)
        .set({ contact: DELETED_CONTACT, contactPhone: '' })
        .where(inArray(checkouts.id, guestIds));
    });
  }

  await db.transaction((tx) =>
    removeComplaintPhotos(
      tx,
      and(
        eq(complaints.status, 'resolved'),
        lte(complaints.resolvedAt, daysAgo(now, RETENTION.complaintPhotoDays)),
      )!,
    ),
  );

  await db
    .delete(orderMessages)
    .where(lte(orderMessages.createdAt, daysAgo(now, RETENTION.orderMessageDays)));

  const notificationsDeleted = await db
    .delete(notifications)
    .where(lte(notifications.createdAt, daysAgo(now, RETENTION.notificationDays)))
    .returning({ id: notifications.id });
  const outboxDeleted = await db
    .delete(outbox)
    .where(lte(outbox.publishedAt, daysAgo(now, RETENTION.outboxDays)))
    .returning({ id: outbox.id });
  const pushDeleted = await db
    .delete(pushSubscriptions)
    .where(
      and(
        isNotNull(pushSubscriptions.guestKey),
        sql`coalesce(${pushSubscriptions.lastUsedAt}, ${pushSubscriptions.createdAt}) < ${daysAgo(now, RETENTION.guestPushDays).toISOString()}::timestamptz`,
      ),
    )
    .returning({ id: pushSubscriptions.id });
  const exportsExpired = await db
    .update(dataExports)
    .set({ status: 'expired', contentEnc: null })
    .where(and(isNotNull(dataExports.contentEnc), lte(dataExports.expiresAt, now)))
    .returning({ id: dataExports.id });
  await db
    .delete(dataExports)
    .where(
      and(
        inArray(dataExports.status, ['expired', 'failed']),
        lte(dataExports.createdAt, daysAgo(now, RETENTION.exportRowDays)),
      ),
    );
  await db
    .delete(deletionRequests)
    .where(lte(deletionRequests.completedAt, daysAgo(now, RETENTION.deletionRequestDays)));

  return {
    anonymised,
    guestCheckouts: guestIds.length,
    notifications: notificationsDeleted.length,
    outbox: outboxDeleted.length,
    guestPush: pushDeleted.length,
    exportsExpired: exportsExpired.length,
  };
}

// ---------- the service (/me) ----------

export function createPrivacyService(deps: { db: Db; otp: OtpService; encryptionKey: Buffer }) {
  const { db, otp } = deps;

  async function activeUser(userId: string): Promise<User> {
    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user || user.status !== 'active' || user.kind !== 'person') throw Errors.unauthorized();
    return user;
  }

  /** Password, or an SMS code (purpose `reauth`) to the account's verified phone. */
  async function reauth(user: User, body: ReauthBody): Promise<'password' | 'otp'> {
    if (body.password) {
      if (!user.passwordHash || !(await verify(user.passwordHash, body.password))) {
        throw PrivacyErrors.reauthFailed();
      }
      return 'password';
    }
    if (body.otp) {
      if (!user.phoneE164 || !user.phoneVerifiedAt) throw PrivacyErrors.reauthFailed();
      await otp.verify({
        phone: user.phoneE164,
        purpose: REAUTH_OTP_PURPOSE,
        code: body.otp,
        userId: user.id,
      });
      return 'otp';
    }
    throw PrivacyErrors.reauthRequired();
  }

  async function getExport(userId: string, id: string) {
    const [row] = await db
      .select()
      .from(dataExports)
      .where(and(eq(dataExports.id, id), eq(dataExports.userId, userId)))
      .limit(1);
    if (!row) throw Errors.notFound('Export');
    return row;
  }

  async function consentState(userId: string) {
    const rows = await db
      .select()
      .from(consents)
      .where(eq(consents.userId, userId))
      .orderBy(desc(consents.createdAt));
    return CONSENT_TYPES.map((type) => {
      const last = rows.find((r) => r.type === type);
      return {
        type,
        granted: last?.granted ?? false,
        version: last?.version ?? null,
        updatedAt: iso(last?.createdAt),
      };
    });
  }

  return {
    consents: consentState,

    /** Records the changed consents (history rows); marketing also sets the customer's flag. */
    async saveConsents(
      userId: string,
      body: { version: string } & Partial<Record<ConsentType, boolean>>,
    ) {
      await activeUser(userId);
      const current = await consentState(userId);
      const changed = CONSENT_TYPES.filter((type) => {
        const value = body[type];
        const now = current.find((c) => c.type === type)!;
        return value !== undefined && (value !== now.granted || now.version !== body.version);
      });
      if (changed.length) {
        await db.transaction(async (tx) => {
          await tx.insert(consents).values(
            changed.map((type) => ({
              userId,
              type,
              granted: body[type]!,
              version: body.version,
            })),
          );
          if (body.marketing !== undefined && changed.includes('marketing')) {
            await tx
              .update(customers)
              .set({ marketingConsentAt: body.marketing ? new Date() : null })
              .where(eq(customers.userId, userId));
          }
        });
      }
      return consentState(userId);
    },

    async requestExport(userId: string, body: ReauthBody, ctx: AuditContext, now = new Date()) {
      const user = await activeUser(userId);
      await reauth(user, body);
      const [last] = await db
        .select()
        .from(dataExports)
        .where(eq(dataExports.userId, userId))
        .orderBy(desc(dataExports.createdAt))
        .limit(1);
      if (last?.status === 'pending') throw PrivacyErrors.exportInProgress(last.id);
      const nextAt = last ? last.createdAt.getTime() + EXPORT_COOLDOWN_MINUTES * 60_000 : 0;
      if (nextAt > now.getTime()) {
        throw PrivacyErrors.exportTooSoon(Math.ceil((nextAt - now.getTime()) / 1000));
      }
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(dataExports).values({ userId, createdAt: now }).returning();
        await enqueueEvent(tx, {
          aggregate: 'user',
          aggregateId: userId,
          eventType: PRIVACY_EVENTS.exportRequested,
          payload: { userId, exportId: row!.id },
        });
        await recordAudit(tx, ctx, {
          action: 'account.export_requested',
          entity: 'user',
          entityId: userId,
        });
        return row!;
      });
    },

    listExports: (userId: string) =>
      db
        .select()
        .from(dataExports)
        .where(eq(dataExports.userId, userId))
        .orderBy(desc(dataExports.createdAt))
        .limit(10),

    getExport,

    /** The decrypted JSON while the export is ready and not expired. */
    async download(userId: string, id: string, now = new Date()) {
      const row = await getExport(userId, id);
      if (row.status === 'expired' || (row.expiresAt && row.expiresAt <= now)) {
        throw PrivacyErrors.exportExpired();
      }
      if (row.status !== 'ready' || !row.contentEnc) throw PrivacyErrors.exportNotReady();
      return { row, json: decrypt(deps.encryptionKey, row.contentEnc) };
    },

    /**
     * Closes the account at once (status `deleted`, sessions ended) and anonymises it right
     * after (F22 §3). Refused while orders or deliveries are open, for owners and for admins.
     */
    async deleteAccount(userId: string, body: ReauthBody, ctx: AuditContext, now = new Date()) {
      const user = await activeUser(userId);
      const method = await reauth(user, body);
      await db.transaction(async (tx) => {
        await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
        const [admin] = await tx
          .select({ id: adminUsers.userId })
          .from(adminUsers)
          .where(eq(adminUsers.userId, userId));
        if (admin) throw PrivacyErrors.isAdmin();
        const [owner] = await tx
          .select({ id: merchantMemberships.id })
          .from(merchantMemberships)
          .where(
            and(
              eq(merchantMemberships.userId, userId),
              eq(merchantMemberships.isOwner, true),
              eq(merchantMemberships.status, 'active'),
            ),
          )
          .limit(1);
        if (owner) throw PrivacyErrors.isOwner();
        const [openOrder] = await tx
          .select({ id: restaurantOrders.id })
          .from(restaurantOrders)
          .innerJoin(checkouts, eq(checkouts.id, restaurantOrders.checkoutId))
          .where(
            and(
              checkoutsOf(user),
              inArray(restaurantOrders.status, [...OPEN_ORDER_STATUSES]),
              isNull(restaurantOrders.closedAt),
            ),
          )
          .limit(1);
        const [openTask] = await tx
          .select({ id: deliveryAssignments.id })
          .from(deliveryAssignments)
          .where(
            and(
              eq(deliveryAssignments.driverUserId, userId),
              inArray(deliveryAssignments.status, [...ACTIVE_ASSIGNMENT_STATUSES]),
            ),
          )
          .limit(1);
        if (openOrder || openTask) throw PrivacyErrors.openOrders();

        await tx
          .update(users)
          .set({ status: 'deleted', updatedAt: now })
          .where(eq(users.id, userId));
        await tx.delete(refreshTokens).where(eq(refreshTokens.userId, userId));
        // Apple wants its tokens revoked when the account goes (the worker does it, with retries).
        const gone = await tx
          .delete(userIdentities)
          .where(eq(userIdentities.userId, userId))
          .returning({ tokenEnc: userIdentities.refreshTokenEnc });
        for (const { tokenEnc } of gone) {
          if (!tokenEnc) continue;
          await enqueueEvent(tx, {
            aggregate: 'user',
            aggregateId: userId,
            eventType: PRIVACY_EVENTS.appleRevoke,
            payload: { userId, tokenEnc },
          });
        }
        await tx
          .update(merchantMemberships)
          .set({ status: 'removed', updatedAt: now })
          .where(eq(merchantMemberships.userId, userId));
        await tx
          .insert(deletionRequests)
          .values({ userId, method, requestedAt: now })
          .onConflictDoNothing();
        // No personal data in the entry: only that the account was deleted, and how it was confirmed.
        await recordAudit(tx, ctx, {
          action: 'account.deleted',
          entity: 'user',
          entityId: userId,
          metadata: { method },
        });
      });
      await anonymiseUser(db, userId, now);
    },
  };
}

export type PrivacyService = ReturnType<typeof createPrivacyService>;
