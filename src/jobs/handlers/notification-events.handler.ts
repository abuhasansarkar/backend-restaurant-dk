import { and, asc, eq, inArray, isNotNull, or } from 'drizzle-orm';
import type { Db } from '../../config/db.js';
import { DELIVERY_EVENTS } from '../../config/delivery.js';
import {
  preferencesOf,
  type NotificationChannel,
  type NotificationPreferences,
} from '../../config/notifications.js';
import { ACK_ESCALATION_MINUTES } from '../../config/orders.js';
import { PAYMENT_EVENTS } from '../../config/payments.js';
import { refunds } from '../../models/delivery.js';
import {
  membershipRestaurantRoles,
  merchantMemberships,
  restaurants,
  type STAFF_ROLES,
} from '../../models/merchants.js';
import {
  checkouts,
  orderChanges,
  orderItems,
  payments,
  restaurantOrders,
  type Checkout,
  type OrderChangeLine,
  type RestaurantOrder,
} from '../../models/orders.js';
import { users, type Locale } from '../../models/users.js';
import { ORDER_EVENTS } from '../../services/checkout.service.js';
import {
  hasPushSubscription,
  pushKeyForGuest,
  pushKeyForUser,
  type Notifier,
  type PlannedNotification,
} from '../../services/notification.service.js';
import { formatOre } from '../../utils/money.js';
import { toCopenhagenParts } from '../../utils/time.js';
import { reasonText, type TemplateKey } from '../../views/notifications/templates.js';
import type { DomainEventJob } from '../queues.js';
import { SUPPORT_SESSION_STARTED } from '../../config/admin.js';
import { PRIVACY_EVENTS } from '../../config/privacy.js';
import { LOYALTY_EVENTS } from '../../config/loyalty.js';
import { ORDER_MESSAGE_EVENTS } from '../../config/messages.js';
import { coupons } from '../../models/coupons.js';
import { REVIEW_EVENTS } from '../../config/reviews.js';

export { SUPPORT_SESSION_STARTED };

/*
 * Notifications (F18 §3): domain event → who gets which template on which channels. The routing
 * is a pure function (tested as a table); recipients and template values are loaded afterwards.
 * Auth, onboarding and staff-invite messages keep their own handlers (F02, F03, F05).
 */

export type Audience =
  'customer' | 'staff' | 'counter' | 'managers' | 'escalation' | 'driver' | 'owners' | 'account';

export interface Route {
  templateKey: TemplateKey;
  audience: Audience;
  channels: NotificationChannel[];
  /** Key event: SMS as well when the customer has no browser to push to (F18 §9). */
  smsIfNoPush?: boolean;
}

export const NOTIFICATION_EVENT_TYPES = new Set<string>([
  ORDER_EVENTS.checkoutPlaced,
  ORDER_EVENTS.placed,
  ORDER_EVENTS.released,
  ORDER_EVENTS.updated,
  ORDER_EVENTS.changed,
  ORDER_EVENTS.escalated,
  DELIVERY_EVENTS.assigned,
  DELIVERY_EVENTS.failed,
  PAYMENT_EVENTS.paid,
  PAYMENT_EVENTS.refundRecorded,
  ORDER_MESSAGE_EVENTS.created,
  LOYALTY_EVENTS.rewardEarned,
  SUPPORT_SESSION_STARTED,
  PRIVACY_EVENTS.exportReady,
  REVIEW_EVENTS.published,
]);

const customer = (templateKey: TemplateKey, channels: NotificationChannel[]): Route => ({
  templateKey,
  audience: 'customer',
  channels,
});

/** The routing matrix. */
export function routeEvent(eventType: string, p: Record<string, unknown>): Route[] {
  switch (eventType) {
    case ORDER_EVENTS.checkoutPlaced:
      return [customer('checkout.confirmation', ['email', 'in_app'])];
    case ORDER_EVENTS.placed:
      // A scheduled order alarms the restaurant when it is released, not when it is placed.
      return p.scheduledFor
        ? []
        : [{ templateKey: 'staff.order_placed', audience: 'staff', channels: ['push'] }];
    case ORDER_EVENTS.released:
      return [{ templateKey: 'staff.order_placed', audience: 'staff', channels: ['push'] }];
    case ORDER_EVENTS.escalated:
      return [{ templateKey: 'staff.order_escalated', audience: 'escalation', channels: ['sms'] }];
    case ORDER_EVENTS.updated:
      switch (p.status) {
        case 'accepted':
          return [{ ...customer('order.accepted', ['push', 'in_app']), smsIfNoPush: true }];
        case 'rejected':
          return [customer('order.rejected', ['sms', 'email', 'in_app', 'push'])];
        case 'expired':
          return [customer('order.expired', ['sms', 'email', 'in_app', 'push'])];
        case 'cancelled_by_restaurant':
        case 'cancelled_by_admin':
          return [customer('order.cancelled', ['sms', 'email', 'in_app', 'push'])];
        case 'completed':
          return p.fulfilment === 'delivery' ? [customer('order.delivered', ['push'])] : [];
        case 'ready':
          return p.fulfilment === 'pickup'
            ? [customer('order.ready', ['sms', 'push', 'in_app'])]
            : [];
        case 'out_for_delivery':
          return [customer('order.out_for_delivery', ['sms', 'push', 'in_app'])];
        default:
          return [];
      }
    case ORDER_EVENTS.changed:
      return [{ ...customer('order.changed', ['push', 'in_app', 'email']), smsIfNoPush: true }];
    case ORDER_MESSAGE_EVENTS.created:
      if (p.sender === 'customer') {
        return [
          { templateKey: 'staff.order_message', audience: 'counter', channels: ['push', 'in_app'] },
        ];
      }
      // An SMS (no push) only for the first message that is waiting.
      return [
        {
          ...customer('order.message', ['push', 'in_app']),
          smsIfNoPush: p.firstUnread === true,
        },
      ];
    case LOYALTY_EVENTS.rewardEarned:
      return [
        {
          templateKey: 'loyalty.reward_earned',
          audience: 'account',
          channels: ['email', 'in_app', 'push'],
        },
      ];
    case DELIVERY_EVENTS.assigned:
      return [
        {
          templateKey: 'driver.delivery_assigned',
          audience: 'driver',
          channels: ['push', 'in_app'],
        },
      ];
    case DELIVERY_EVENTS.failed:
      return [
        customer('delivery.failed', ['sms']),
        { templateKey: 'staff.delivery_failed', audience: 'managers', channels: ['push'] },
      ];
    case PAYMENT_EVENTS.paid:
      return [customer('order.receipt', ['email', 'in_app'])];
    case PAYMENT_EVENTS.refundRecorded:
      return [customer('refund.recorded', ['email', 'in_app', 'push'])];
    case SUPPORT_SESSION_STARTED:
      return [
        {
          templateKey: 'merchant.support_session',
          audience: 'owners',
          channels: ['email', 'in_app'],
        },
      ];
    case PRIVACY_EVENTS.exportReady:
      return [
        { templateKey: 'account.export_ready', audience: 'account', channels: ['email', 'in_app'] },
      ];
    case REVIEW_EVENTS.published:
      return [
        { templateKey: 'merchant.review_received', audience: 'managers', channels: ['in_app'] },
      ];
    default:
      return [];
  }
}

export interface NotificationEventDeps {
  db: Db;
  /** null in processes that do not send (some tests). */
  notifier: Notifier | null;
  appPublicUrl: string;
}

// ---------- recipients ----------

interface Person {
  userId: string | null;
  locale: Locale;
  name: string;
  /** Verified email only. */
  email: string | null;
  phone: string | null;
  pushKey: string | null;
  /** M20: staff alert switches (staff audiences only). */
  prefs?: NotificationPreferences;
}

/**
 * M20: drops people who switched this staff alert off. The escalation SMS must reach someone:
 * if everyone switched it off, everyone gets it anyway.
 */
export function applyPreferences(route: Route, people: Person[]): Person[] {
  if (route.audience === 'escalation') {
    const wanted = people.filter((p) => p.prefs?.escalationSms !== false);
    return wanted.length ? wanted : people;
  }
  if (route.templateKey === 'staff.order_placed') {
    return people.filter((p) => p.prefs?.newOrderPush !== false);
  }
  return people;
}

async function customerOf(db: Db, checkout: Checkout): Promise<Person> {
  const contactName = checkout.contact.name.trim().split(/\s+/)[0] ?? '';
  if (checkout.customerId) {
    const [user] = await db
      .select()
      .from(users)
      .where(and(eq(users.id, checkout.customerId), eq(users.status, 'active')))
      .limit(1);
    if (user) {
      return {
        userId: user.id,
        locale: user.locale,
        name: user.firstName ?? contactName,
        email: user.emailVerifiedAt ? user.email : null,
        phone: checkout.contactPhone,
        pushKey: pushKeyForUser(user.id),
      };
    }
  }
  return {
    userId: null,
    locale: checkout.locale,
    name: contactName,
    email: null,
    phone: checkout.contactPhone,
    pushKey: pushKeyForGuest(checkout.contactPhone),
  };
}

type StaffRole = (typeof STAFF_ROLES)[number];

/** Active owners of the merchant and active staff with one of `roles` at the restaurant. */
async function staffOf(db: Db, restaurantId: string, roles: StaffRole[]): Promise<Person[]> {
  const [restaurant] = await db
    .select({ merchantId: restaurants.merchantId })
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);
  if (!restaurant) return [];
  const rows = await db
    .selectDistinct({
      id: users.id,
      locale: users.locale,
      firstName: users.firstName,
      phone: users.phoneE164,
      phoneVerifiedAt: users.phoneVerifiedAt,
      prefs: users.notificationPrefs,
    })
    .from(merchantMemberships)
    .innerJoin(users, eq(users.id, merchantMemberships.userId))
    .leftJoin(
      membershipRestaurantRoles,
      and(
        eq(membershipRestaurantRoles.membershipId, merchantMemberships.id),
        eq(membershipRestaurantRoles.restaurantId, restaurantId),
        inArray(membershipRestaurantRoles.role, roles),
      ),
    )
    .where(
      and(
        eq(merchantMemberships.merchantId, restaurant.merchantId),
        eq(merchantMemberships.status, 'active'),
        eq(users.status, 'active'),
        or(eq(merchantMemberships.isOwner, true), isNotNull(membershipRestaurantRoles.role)),
      ),
    )
    .orderBy(asc(users.id));
  return rows.map((u) => ({
    userId: u.id,
    locale: u.locale,
    name: u.firstName ?? '',
    email: null,
    phone: u.phoneVerifiedAt ? u.phone : null,
    pushKey: pushKeyForUser(u.id),
    prefs: preferencesOf(u.prefs),
  }));
}

async function userPerson(db: Db, userId: string): Promise<Person | null> {
  const [u] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, userId), eq(users.status, 'active')))
    .limit(1);
  if (!u) return null;
  return {
    userId: u.id,
    locale: u.locale,
    name: u.firstName ?? '',
    email: u.emailVerifiedAt ? u.email : null,
    phone: u.phoneVerifiedAt ? u.phoneE164 : null,
    pushKey: pushKeyForUser(u.id),
  };
}

// ---------- template values ----------

const two = (n: number) => String(n).padStart(2, '0');
const clock = (iso: Date | null) => {
  if (!iso) return '';
  const p = toCopenhagenParts(iso);
  return `${two(p.hour)}:${two(p.minute)}`;
};
const dateTime = (d: Date) => {
  const p = toCopenhagenParts(d);
  return `${p.day}.${p.month}.${p.year} ${two(p.hour)}:${two(p.minute)}`;
};

const FULFILMENT_TEXT: Record<Locale, Record<string, string>> = {
  da: { delivery: 'Levering', pickup: 'Afhentning' },
  en: { delivery: 'Delivery', pickup: 'Pickup' },
};
const METHOD_TEXT: Record<Locale, Record<string, string>> = {
  da: { cash: 'kontant', terminal: 'kort på terminal', mixed: 'kontant og kort' },
  en: { cash: 'cash', terminal: 'card on the terminal', mixed: 'cash and card' },
};
const PAYMENT_TEXT: Record<Locale, Record<string, string>> = {
  da: {
    pay_on_delivery: 'Du betaler ved levering.',
    pay_at_pickup: 'Du betaler ved afhentning.',
    mixed: 'Du betaler hver restaurant ved levering eller afhentning.',
    online_card: 'Betalt online med kort.',
    online_mobilepay: 'Betalt online.',
  },
  en: {
    pay_on_delivery: 'You pay on delivery.',
    pay_at_pickup: 'You pay at pickup.',
    mixed: 'You pay each restaurant on delivery or at pickup.',
    online_card: 'Paid online by card.',
    online_mobilepay: 'Paid online.',
  },
};

/** F34: one changed line in words, e.g. "Pizza Margherita → Pizza Roma". */
export function changeLineText(locale: Locale, l: OrderChangeLine): string {
  const nameOf = (n: { nameDa: string; nameEn: string | null }) =>
    locale === 'en' ? (n.nameEn ?? n.nameDa) : n.nameDa;
  if (l.replacement) return `${nameOf(l)} → ${nameOf(l.replacement)}`;
  if (l.qtyAfter > 0) return `${nameOf(l)}: ${l.qtyBefore} → ${l.qtyAfter}`;
  return `${nameOf(l)}: ${locale === 'en' ? 'not available' : 'kan ikke leveres'}`;
}

interface EventContext {
  checkout: Checkout;
  order: RestaurantOrder | null;
  /** Values per language (reason texts, labels and links differ). */
  vars: (locale: Locale, person: Person) => Record<string, string>;
  /** App path for push and in-app (customer: the order page). */
  url: string;
}

async function loadCheckout(db: Db, id: string) {
  const [row] = await db.select().from(checkouts).where(eq(checkouts.id, id)).limit(1);
  return row ?? null;
}

async function loadOrder(db: Db, id: unknown) {
  if (typeof id !== 'string') return null;
  const [row] = await db
    .select()
    .from(restaurantOrders)
    .where(eq(restaurantOrders.id, id))
    .limit(1);
  return row ?? null;
}

async function contextFor(
  db: Db,
  event: DomainEventJob,
  appPublicUrl: string,
): Promise<EventContext | null> {
  const p = event.payload;
  const link = (locale: Locale, checkoutId: string) =>
    `${appPublicUrl}${locale === 'da' ? '' : '/en'}/orders/${checkoutId}`;

  if (event.eventType === ORDER_EVENTS.checkoutPlaced) {
    if (typeof p.checkoutId !== 'string') return null;
    const checkout = await loadCheckout(db, p.checkoutId);
    if (!checkout) return null;
    const orders = await db
      .select()
      .from(restaurantOrders)
      .where(eq(restaurantOrders.checkoutId, checkout.id))
      .orderBy(asc(restaurantOrders.orderNumber));
    const methods = await db
      .selectDistinct({ method: payments.method })
      .from(payments)
      .innerJoin(restaurantOrders, eq(restaurantOrders.id, payments.restaurantOrderId))
      .where(eq(restaurantOrders.checkoutId, checkout.id));
    const method = methods.length === 1 ? methods[0]!.method : 'mixed';
    const total = orders.reduce((sum, o) => sum + o.totalOre, 0);
    return {
      checkout,
      order: null,
      url: `/orders/${checkout.id}`,
      vars: (locale, person) => ({
        name: person.name,
        orders: orders
          .map(
            (o) =>
              `${o.orderNumber} · ${o.restaurantSnapshot.name} · ${FULFILMENT_TEXT[locale][o.fulfilment]} · ${formatOre(o.totalOre)}`,
          )
          .join('\n'),
        total: formatOre(total),
        payment: PAYMENT_TEXT[locale][method] ?? '',
        link: link(locale, checkout.id),
      }),
    };
  }

  const order = await loadOrder(db, p.orderId);
  if (!order) return null;
  const checkout = await loadCheckout(db, order.checkoutId);
  if (!checkout) return null;
  const base = (locale: Locale, person: Person): Record<string, string> => ({
    name: person.name,
    orderNumber: order.orderNumber,
    restaurant: order.restaurantSnapshot.name,
    eta: clock(order.estimatedDeliveryAt ?? order.estimatedReadyAt),
    reason: reasonText(locale, p.reason ?? order.cancelReason),
    fulfilment: FULFILMENT_TEXT[locale][order.fulfilment] ?? order.fulfilment,
    total: formatOre(order.totalOre),
    restaurantPhone: order.restaurantSnapshot.phone ?? '',
    minutes: String(ACK_ESCALATION_MINUTES),
    link: link(locale, checkout.id),
  });

  if (event.eventType === PAYMENT_EVENTS.paid) {
    const items = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.restaurantOrderId, order.id))
      .orderBy(asc(orderItems.id));
    const paidAt = new Date(event.occurredAt);
    return {
      checkout,
      order,
      url: `/orders/${checkout.id}`,
      vars: (locale, person) => ({
        ...base(locale, person),
        date: dateTime(paidAt),
        items: items
          .map((i) => {
            const name = locale === 'en' ? (i.nameEn ?? i.nameDa) : i.nameDa;
            const variant = i.variant
              ? ` (${locale === 'en' ? (i.variant.nameEn ?? i.variant.nameDa) : i.variant.nameDa})`
              : '';
            // F42: the before price only when it may be shown.
            const before = i.offer?.beforeUnitPriceOre;
            const offer = !i.offer
              ? ''
              : before
                ? ` (${locale === 'en' ? 'offer, before' : 'tilbud, før'} ${formatOre(before * i.qty)})`
                : ` (${locale === 'en' ? 'offer' : 'tilbud'})`;
            return `${i.qty} × ${name}${variant} – ${formatOre(i.lineTotalOre)}${offer}`;
          })
          .join('\n'),
        paid: formatOre(typeof p.collectedOre === 'number' ? p.collectedOre : order.totalOre),
        method: METHOD_TEXT[locale][String(p.method)] ?? String(p.method ?? ''),
      }),
    };
  }

  if (event.eventType === ORDER_EVENTS.changed) {
    const [change] =
      typeof p.changeId === 'string'
        ? await db.select().from(orderChanges).where(eq(orderChanges.id, p.changeId)).limit(1)
        : [];
    if (!change) return null;
    return {
      checkout,
      order,
      url: `/orders/${checkout.id}`,
      vars: (locale, person) => ({
        ...base(locale, person),
        total: formatOre(typeof p.payableOre === 'number' ? p.payableOre : order.totalOre),
        changes: change.lines.map((l) => changeLineText(locale, l)).join('\n'),
      }),
    };
  }

  if (event.eventType === PAYMENT_EVENTS.refundRecorded) {
    const [refund] =
      typeof p.refundId === 'string'
        ? await db.select().from(refunds).where(eq(refunds.id, p.refundId)).limit(1)
        : [];
    return {
      checkout,
      order,
      url: `/orders/${checkout.id}`,
      vars: (locale, person) => ({
        ...base(locale, person),
        amount: formatOre(typeof p.amountOre === 'number' ? p.amountOre : (refund?.amountOre ?? 0)),
        reason: refund?.reason ?? '',
      }),
    };
  }

  return { checkout, order, url: `/orders/${checkout.id}`, vars: base };
}

// ---------- planning ----------

function staffUrl(event: DomainEventJob, audience: Audience, restaurantId: string | null) {
  const orderId = typeof event.payload.orderId === 'string' ? event.payload.orderId : '';
  if (audience === 'driver') {
    const task = event.payload.assignmentId;
    return typeof task === 'string' ? '/delivery/task/' + task : '/delivery';
  }
  return restaurantId && orderId ? '/merchant/' + restaurantId + '/orders/' + orderId : '/merchant';
}

/** Active owners of a merchant, with verified emails. */
async function ownersOf(db: Db, merchantId: string): Promise<Person[]> {
  const rows = await db
    .select()
    .from(merchantMemberships)
    .innerJoin(users, eq(users.id, merchantMemberships.userId))
    .where(
      and(
        eq(merchantMemberships.merchantId, merchantId),
        eq(merchantMemberships.isOwner, true),
        eq(merchantMemberships.status, 'active'),
        eq(users.status, 'active'),
      ),
    )
    .orderBy(asc(users.id));
  return rows.map(({ users: u }) => ({
    userId: u.id,
    locale: u.locale,
    name: u.firstName ?? '',
    email: u.emailVerifiedAt ? u.email : null,
    phone: null,
    pushKey: pushKeyForUser(u.id),
  }));
}

/** F22: the account holder hears that their data export can be downloaded. */
async function planExportReady(
  db: Db,
  event: DomainEventJob,
  appPublicUrl: string,
): Promise<PlannedNotification[]> {
  const p = event.payload;
  if (typeof p.userId !== 'string') return [];
  const [user] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, p.userId), eq(users.status, 'active')))
    .limit(1);
  if (!user) return [];
  const until = typeof p.expiresAt === 'string' ? dateTime(new Date(p.expiresAt)) : '';
  const url = '/account/privacy';
  const payload = {
    name: user.firstName ?? '',
    until,
    link: `${appPublicUrl}${user.locale === 'da' ? '' : '/en'}${url}`,
    url,
  };
  const planned: PlannedNotification[] = [];
  if (user.emailVerifiedAt && user.email) {
    planned.push({
      channel: 'email',
      recipient: user.email,
      userId: user.id,
      templateKey: 'account.export_ready',
      locale: user.locale,
      payload,
    });
  }
  planned.push({
    channel: 'in_app',
    recipient: pushKeyForUser(user.id),
    userId: user.id,
    templateKey: 'account.export_ready',
    locale: user.locale,
    payload,
  });
  return planned;
}

/** F40: the customer hears that their stamp card is full. */
async function planRewardEarned(
  db: Db,
  event: DomainEventJob,
  appPublicUrl: string,
): Promise<PlannedNotification[]> {
  const p = event.payload;
  if (typeof p.userId !== 'string' || typeof p.couponId !== 'string') return [];
  const person = await userPerson(db, p.userId);
  const [row] = await db
    .select({ coupon: coupons, restaurant: restaurants.name })
    .from(coupons)
    .innerJoin(restaurants, eq(restaurants.id, coupons.restaurantId))
    .where(eq(coupons.id, p.couponId))
    .limit(1);
  if (!person?.userId || !row) return [];
  const { coupon } = row;
  const until = coupon.validUntil ? toCopenhagenParts(coupon.validUntil) : null;
  const url = '/account/rewards';
  const payload = {
    name: person.name,
    restaurant: row.restaurant,
    code: coupon.code,
    reward: coupon.type === 'fixed' ? formatOre(coupon.amountOre ?? 0) : `${coupon.percent} %`,
    until: until ? `${until.day}.${until.month}.${until.year}` : '',
    link: `${appPublicUrl}${person.locale === 'da' ? '' : '/en'}${url}`,
    url,
  };
  const recipients = [
    ['email', person.email],
    ['in_app', pushKeyForUser(person.userId)],
    ['push', person.pushKey],
  ] as const;
  return recipients.flatMap(([channel, recipient]) =>
    recipient
      ? [
          {
            channel,
            recipient,
            userId: person.userId,
            templateKey: 'loyalty.reward_earned' as const,
            locale: person.locale,
            payload,
          },
        ]
      : [],
  );
}

/** F23: owners and managers see a new public review in the merchant app (in-app only). */
async function planReviewPublished(db: Db, event: DomainEventJob): Promise<PlannedNotification[]> {
  const p = event.payload;
  if (typeof p.restaurantId !== 'string') return [];
  const [restaurant] = await db
    .select({ name: restaurants.name })
    .from(restaurants)
    .where(eq(restaurants.id, p.restaurantId))
    .limit(1);
  if (!restaurant) return [];
  const url = `/merchant/${p.restaurantId}/reviews`;
  const planned: PlannedNotification[] = [];
  for (const person of await staffOf(db, p.restaurantId, ['manager'])) {
    if (!person.userId) continue;
    planned.push({
      channel: 'in_app',
      recipient: pushKeyForUser(person.userId),
      userId: person.userId,
      templateKey: 'merchant.review_received',
      locale: person.locale,
      payload: {
        name: person.name,
        restaurant: restaurant.name,
        rating: String(p.rating ?? ''),
        url,
      },
    });
  }
  return planned;
}

/** F21: the owners hear that support opened their restaurant. */
async function planSupportSession(db: Db, event: DomainEventJob): Promise<PlannedNotification[]> {
  const p = event.payload;
  if (typeof p.merchantId !== 'string' || typeof p.restaurantId !== 'string') return [];
  const [restaurant] = await db
    .select({ name: restaurants.name })
    .from(restaurants)
    .where(eq(restaurants.id, p.restaurantId))
    .limit(1);
  if (!restaurant) return [];
  const until = clock(typeof p.expiresAt === 'string' ? new Date(p.expiresAt) : null);
  const planned: PlannedNotification[] = [];
  for (const person of await ownersOf(db, p.merchantId)) {
    const payload = {
      name: person.name,
      restaurant: restaurant.name,
      reason: String(p.reason ?? ''),
      until,
      url: `/merchant/${p.restaurantId}/activity`,
    };
    for (const channel of ['email', 'in_app'] as const) {
      const recipient =
        channel === 'email' ? person.email : person.userId && pushKeyForUser(person.userId);
      if (!recipient) continue;
      planned.push({
        channel,
        recipient,
        userId: person.userId,
        templateKey: 'merchant.support_session',
        locale: person.locale,
        payload,
      });
    }
  }
  return planned;
}

/** Turns an event into the messages to send (no I/O besides reading recipients and values). */
export async function planNotifications(
  db: Db,
  event: DomainEventJob,
  appPublicUrl: string,
): Promise<PlannedNotification[]> {
  const routes = routeEvent(event.eventType, event.payload);
  if (!routes.length) return [];
  if (event.eventType === SUPPORT_SESSION_STARTED) return planSupportSession(db, event);
  if (event.eventType === PRIVACY_EVENTS.exportReady) {
    return planExportReady(db, event, appPublicUrl);
  }
  if (event.eventType === REVIEW_EVENTS.published) return planReviewPublished(db, event);
  if (event.eventType === LOYALTY_EVENTS.rewardEarned) {
    return planRewardEarned(db, event, appPublicUrl);
  }
  const ctx = await contextFor(db, event, appPublicUrl);
  if (!ctx) return [];
  const restaurantId = ctx.order?.restaurantId ?? null;
  const planned: PlannedNotification[] = [];

  for (const route of routes) {
    let people: Person[] = [];
    if (route.audience === 'customer') people = [await customerOf(db, ctx.checkout)];
    else if (route.audience === 'driver') {
      const id = event.payload.driverUserId;
      const driver = typeof id === 'string' ? await userPerson(db, id) : null;
      people = driver ? [driver] : [];
    } else if (restaurantId) {
      people = await staffOf(
        db,
        restaurantId,
        route.audience === 'staff'
          ? ['manager', 'cashier', 'kitchen']
          : route.audience === 'counter'
            ? ['manager', 'cashier']
            : ['manager'],
      );
    }
    people = applyPreferences(route, people);
    const url =
      route.audience === 'customer' ? ctx.url : staffUrl(event, route.audience, restaurantId);

    for (const person of people) {
      const channels = [...route.channels];
      if (
        route.smsIfNoPush &&
        !channels.includes('sms') &&
        !(person.pushKey && (await hasPushSubscription(db, person.pushKey)))
      ) {
        channels.push('sms');
      }
      const payload = { ...ctx.vars(person.locale, person), url };
      for (const channel of channels) {
        const recipient =
          channel === 'email'
            ? person.email
            : channel === 'sms'
              ? person.phone
              : channel === 'in_app'
                ? person.userId && pushKeyForUser(person.userId)
                : person.pushKey;
        if (!recipient) continue;
        planned.push({
          channel,
          recipient,
          userId: person.userId,
          templateKey: route.templateKey,
          locale: person.locale,
          payload,
        });
      }
    }
  }
  return planned;
}

/** Domain event → stored, deduplicated messages → delivery. Safe to run twice for one event. */
export async function handleNotificationEvent(event: DomainEventJob, deps: NotificationEventDeps) {
  if (!deps.notifier || !NOTIFICATION_EVENT_TYPES.has(event.eventType)) return;
  const planned = await planNotifications(deps.db, event, deps.appPublicUrl);
  if (!planned.length) return;
  // Synthetic jobs (outboxId 0) get a key of their own so they are not mistaken for each other.
  const key = event.outboxId
    ? `outbox:${event.outboxId}`
    : `event:${event.eventType}:${event.aggregateId}`;
  await deps.notifier.dispatch(key, planned);
}
