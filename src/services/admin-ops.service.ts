import { likePattern, phoneOf } from '../utils/search.js';
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { ADMIN_PAGE_SIZE, ADMIN_SEARCH_LIMIT } from '../config/admin.js';
import type { Db } from '../config/db.js';
import { adminHasPermission, type AdminPermission } from '../config/permissions.js';
import { LOST_STATUSES } from '../config/reports.js';
import { complaints } from '../models/admin.js';
import { refreshTokens } from '../models/auth.js';
import {
  deliveryAssignments,
  deliveryStatusHistory,
  paymentTransactions,
  refunds,
} from '../models/delivery.js';
import {
  merchantMemberships,
  membershipRestaurantRoles,
  merchants,
  restaurants,
} from '../models/merchants.js';
import { posDevices } from '../models/onboarding.js';
import {
  blockedPhones,
  checkouts,
  OPEN_ORDER_STATUSES,
  orderStatusHistory,
  payments,
  restaurantOrders,
  type Checkout,
} from '../models/orders.js';
import { adminUsers, customers, users, type AdminRole } from '../models/users.js';
import { AppError, Errors } from '../utils/errors.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { loadOrderParts } from './order-read.js';
import { businessDateOf, businessRange } from './report.service.js';
import { outboxMetrics } from './outbox.service.js';

/*
 * Admin back-office reads (F21): live metrics, one search box across orders, customers and
 * restaurants, and the investigation screens. Admins see personal data only through the
 * permissions that cover it (orders and customers: super and support).
 */

export const AdminErrors = {
  notCustomer: () =>
    new AppError('NOT_A_CUSTOMER', 409, 'Only customer accounts can be blocked here'),
  alreadyBlocked: () => new AppError('ALREADY_BLOCKED', 409, 'The account is already blocked'),
  notBlocked: () => new AppError('NOT_BLOCKED', 409, 'The account is not blocked'),
};

export { likePattern, phoneOf } from '../utils/search.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOST = sql.raw(LOST_STATUSES.map((s) => `'${s}'`).join(', '));
const n = (v: unknown) => Number(v ?? 0);
const page = (p: number) => ({ limit: ADMIN_PAGE_SIZE, offset: (p - 1) * ADMIN_PAGE_SIZE });
const nameOf = (u: { firstName: string | null; lastName: string | null }) =>
  [u.firstName, u.lastName].filter(Boolean).join(' ') || null;

/** Orders matching a search: number, contact phone, customer email, or an id. */
function orderMatch(q: string): SQL {
  const phone = phoneOf(q);
  const parts: SQL[] = [sql`o.order_number ilike ${likePattern(q)}`];
  if (phone) parts.push(sql`c.contact_phone = ${phone}`);
  if (q.includes('@')) parts.push(sql`lower(u.email) = lower(${q})`);
  if (UUID.test(q)) parts.push(sql`(o.id = ${q}::uuid or c.id = ${q}::uuid)`);
  return sql.join(parts, sql` or `);
}

export function createAdminOpsService({ db }: { db: Db }) {
  async function searchOrders(q: string, limit: number) {
    const res = await db.execute<{
      checkout_id: string;
      order_id: string;
      order_number: string;
      status: string;
      total: number;
      created_at: Date;
      restaurant_id: string;
      restaurant_name: string;
      contact_name: string;
    }>(sql`
      select c.id as checkout_id, o.id as order_id, o.order_number, o.status, o.total_ore as total,
             o.created_at, r.id as restaurant_id, r.name as restaurant_name,
             o.contact->>'name' as contact_name
      from restaurant_orders o
      join checkouts c on c.id = o.checkout_id
      join restaurants r on r.id = o.restaurant_id
      left join users u on u.id = c.customer_id
      where ${orderMatch(q)}
      order by o.created_at desc
      limit ${limit}`);
    return res.rows.map((r) => ({
      checkoutId: r.checkout_id,
      orderId: r.order_id,
      orderNumber: r.order_number,
      status: r.status,
      totalOre: n(r.total),
      createdAt: new Date(r.created_at).toISOString(),
      restaurant: { id: r.restaurant_id, name: r.restaurant_name },
      contactName: r.contact_name,
    }));
  }

  async function searchCustomers(q: string, limit: number, offset = 0) {
    const phone = phoneOf(q);
    const parts: SQL[] = [
      sql`(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')) ilike ${likePattern(q)}`,
      sql`u.email::text ilike ${likePattern(q)}`,
    ];
    if (phone) parts.push(sql`u.phone_e164 = ${phone}`);
    if (UUID.test(q)) parts.push(sql`u.id = ${q}::uuid`);
    const res = await db.execute<{
      id: string;
      first_name: string | null;
      last_name: string | null;
      email: string | null;
      phone: string | null;
      status: string;
      created_at: Date;
      orders: number;
    }>(sql`
      select u.id, u.first_name, u.last_name, u.email, u.phone_e164 as phone, u.status, u.created_at,
             (select count(*) from restaurant_orders o where o.customer_id = u.id)::int as orders
      from users u join customers cu on cu.user_id = u.id
      where ${sql.join(parts, sql` or `)}
      order by u.created_at desc
      limit ${limit} offset ${offset}`);
    return res.rows.map((r) => ({
      id: r.id,
      name: nameOf({ firstName: r.first_name, lastName: r.last_name }),
      email: r.email,
      phone: r.phone,
      status: r.status,
      orders: n(r.orders),
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  async function searchRestaurants(
    q: string | undefined,
    status: string | undefined,
    limit: number,
    offset = 0,
  ) {
    const where: SQL[] = [];
    if (q) {
      const parts: SQL[] = [
        sql`r.name ilike ${likePattern(q)}`,
        sql`r.slug ilike ${likePattern(q)}`,
        sql`m.legal_name ilike ${likePattern(q)}`,
      ];
      if (/^\d{8}$/.test(q)) parts.push(sql`m.cvr = ${q}`);
      if (UUID.test(q)) parts.push(sql`(r.id = ${q}::uuid or m.id = ${q}::uuid)`);
      where.push(sql`(${sql.join(parts, sql` or `)})`);
    }
    if (status) where.push(sql`r.status = ${status}`);
    const res = await db.execute<{
      id: string;
      name: string;
      slug: string;
      status: string;
      city: string | null;
      created_at: Date;
      merchant_id: string;
      legal_name: string;
      cvr: string;
      merchant_status: string;
    }>(sql`
      select r.id, r.name, r.slug, r.status, r.address_city as city, r.created_at,
             m.id as merchant_id, m.legal_name, m.cvr, m.status as merchant_status
      from restaurants r join merchants m on m.id = r.merchant_id
      ${where.length ? sql`where ${sql.join(where, sql` and `)}` : sql``}
      order by r.created_at desc
      limit ${limit} offset ${offset}`);
    return res.rows.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      status: r.status,
      city: r.city,
      createdAt: new Date(r.created_at).toISOString(),
      merchant: {
        id: r.merchant_id,
        legalName: r.legal_name,
        cvr: r.cvr,
        status: r.merchant_status,
      },
    }));
  }

  /** Everything that happened to a checkout and its orders, oldest first. */
  async function timeline(checkout: Checkout, orderIds: string[]) {
    const ids = orderIds.length ? orderIds : ['00000000-0000-0000-0000-000000000000'];
    const aggregateIds = [checkout.id, ...orderIds];
    const [history, delivery, money, notes, audits, cases] = await Promise.all([
      db
        .select()
        .from(orderStatusHistory)
        .where(inArray(orderStatusHistory.restaurantOrderId, ids)),
      db
        .select({ h: deliveryStatusHistory, orderId: deliveryAssignments.restaurantOrderId })
        .from(deliveryStatusHistory)
        .innerJoin(
          deliveryAssignments,
          eq(deliveryAssignments.id, deliveryStatusHistory.assignmentId),
        )
        .where(inArray(deliveryAssignments.restaurantOrderId, ids)),
      db.execute<{
        id: string;
        order_id: string;
        type: string;
        amount: number;
        terminal_ref: string | null;
        created_at: Date;
      }>(sql`
        select t.id, p.restaurant_order_id as order_id, t.type, t.amount_ore as amount,
               t.terminal_ref, t.created_at
        from payment_transactions t join payments p on p.id = t.payment_id
        where p.restaurant_order_id in (${sql.join(
          ids.map((i) => sql`${i}::uuid`),
          sql`, `,
        )})`),
      db.execute<{
        id: string;
        template_key: string;
        channel: string;
        status: string;
        error: string | null;
        created_at: Date;
        sent_at: Date | null;
        aggregate_id: string;
      }>(sql`
        select nt.id, nt.template_key, nt.channel, nt.status, nt.error, nt.created_at, nt.sent_at,
               ob.aggregate_id
        from notifications nt
        join outbox ob on nt.event_key = 'outbox:' || ob.id
        where ob.aggregate_id in (${sql.join(
          aggregateIds.map((i) => sql`${i}`),
          sql`, `,
        )})`),
      db.execute<{
        id: string;
        action: string;
        actor_role: string;
        reason: string | null;
        entity_id: string;
        created_at: Date;
      }>(sql`
        select a.id, a.action, a.actor_role, a.reason, a.entity_id, a.created_at
        from audit_logs a
        where a.entity in ('restaurant_order', 'checkout', 'payment')
          and a.entity_id in (${sql.join(
            aggregateIds.map((i) => sql`${i}`),
            sql`, `,
          )})
          and a.created_at >= ${checkout.createdAt.toISOString()}::timestamptz - interval '1 minute'`),
      db
        .select({ id: complaints.id, subject: complaints.subject, createdAt: complaints.createdAt })
        .from(complaints)
        .where(eq(complaints.checkoutId, checkout.id)),
    ]);
    const events = [
      ...history.map((h) => ({
        at: h.createdAt,
        kind: 'order_status' as const,
        orderId: h.restaurantOrderId,
        from: h.fromStatus,
        to: h.toStatus,
        actorRole: h.actorRole,
        reason: h.reason,
      })),
      ...delivery.map(({ h, orderId }) => ({
        at: h.createdAt,
        kind: 'delivery_status' as const,
        orderId,
        from: h.fromStatus,
        to: h.toStatus,
        actorRole: h.actorRole,
        reason: h.reason,
      })),
      ...money.rows.map((t) => ({
        at: new Date(t.created_at),
        kind: 'payment' as const,
        orderId: t.order_id,
        type: t.type,
        amountOre: n(t.amount),
        terminalRef: t.terminal_ref,
      })),
      ...notes.rows.map((m) => ({
        at: new Date(m.created_at),
        kind: 'notification' as const,
        orderId: m.aggregate_id === checkout.id ? null : m.aggregate_id,
        template: m.template_key,
        channel: m.channel,
        status: m.status,
        error: m.error,
      })),
      ...audits.rows.map((a) => ({
        at: new Date(a.created_at),
        kind: 'audit' as const,
        orderId: a.entity_id === checkout.id ? null : a.entity_id,
        action: a.action,
        actorRole: a.actor_role,
        reason: a.reason,
      })),
      ...cases.map((c) => ({
        at: c.createdAt,
        kind: 'complaint' as const,
        orderId: null,
        complaintId: c.id,
        subject: c.subject,
      })),
    ];
    return events
      .sort((a, b) => a.at.getTime() - b.at.getTime())
      .map((e) => ({ ...e, at: e.at.toISOString() }));
  }

  return {
    /** The dashboard (F21 §3), counted per business day (04:00 cut-off, F20). */
    async metrics(now = new Date()) {
      const today = businessDateOf(now);
      const { start } = businessRange(today, today);
      const since = start.toISOString();
      const [orders, waiting, restaurantsLive, failed, open] = await Promise.all([
        db.execute<Record<string, unknown>>(sql`
          select count(*)::int as n,
                 (count(*) filter (where o.status = 'completed'))::int as completed,
                 (count(*) filter (where o.status = 'rejected'))::int as rejected,
                 (count(*) filter (where o.status = 'expired'))::int as expired,
                 (count(*) filter (where o.status in (${LOST})))::int as lost,
                 coalesce(sum(o.total_ore) filter (where o.status not in (${LOST})), 0)::bigint as gmv,
                 avg(extract(epoch from o.accepted_at - o.released_at))
                   filter (where o.accepted_at is not null and o.released_at is not null) as accept_s
          from restaurant_orders o
          where o.created_at >= ${since}::timestamptz`),
        db.execute<Record<string, unknown>>(sql`
          select count(*)::int as n,
                 (count(*) filter (where o.escalated_at is not null))::int as escalated,
                 min(o.released_at) as oldest
          from restaurant_orders o
          where o.status = 'placed' and o.released_at is not null`),
        db.execute<Record<string, unknown>>(sql`
          select (count(*) filter (where r.status = 'live'))::int as live,
                 (count(*) filter (where r.status = 'paused'))::int as paused
          from restaurants r join merchants m on m.id = r.merchant_id
          where m.status = 'verified'`),
        db.execute<Record<string, unknown>>(sql`
          select count(*)::int as n from delivery_assignments a
          where a.failed_at >= ${since}::timestamptz`),
        db.execute<Record<string, unknown>>(sql`
          select (select count(*) from complaints where status <> 'resolved')::int as complaints,
                 (select count(*) from merchant_applications where status = 'pending')::int as applications`),
      ]);
      const o = orders.rows[0] ?? {};
      const w = waiting.rows[0] ?? {};
      const total = n(o.n);
      return {
        businessDate: today,
        generatedAt: now.toISOString(),
        ordersToday: total,
        completedToday: n(o.completed),
        gmvTodayOre: n(o.gmv),
        rejectedToday: n(o.rejected),
        expiredToday: n(o.expired),
        rejectionRate: total
          ? Math.round(((n(o.rejected) + n(o.expired)) / total) * 1000) / 1000
          : null,
        averageAcceptanceSeconds: o.accept_s === null ? null : Math.round(Number(o.accept_s)),
        unacceptedNow: n(w.n),
        escalatedNow: n(w.escalated),
        oldestUnacceptedAt: w.oldest ? new Date(w.oldest as string).toISOString() : null,
        liveRestaurants: n(restaurantsLive.rows[0]?.live),
        pausedRestaurants: n(restaurantsLive.rows[0]?.paused),
        failedDeliveriesToday: n(failed.rows[0]?.n),
        openComplaints: n(open.rows[0]?.complaints),
        pendingApplications: n(open.rows[0]?.applications),
        // F30 A: the event pipeline (alerts: oldest pending > 60 s, any dead event).
        outbox: await outboxMetrics(db, now),
      };
    },

    /** One box for everything; each section only for admins whose permissions cover it. */
    async search(q: string, role: AdminRole) {
      const can = (p: AdminPermission) => adminHasPermission(role, p);
      const [orders, customersFound, restaurantsFound] = await Promise.all([
        can('admin.order.read') ? searchOrders(q, ADMIN_SEARCH_LIMIT) : null,
        can('admin.customer.read') ? searchCustomers(q, ADMIN_SEARCH_LIMIT) : null,
        can('admin.merchant.read') ? searchRestaurants(q, undefined, ADMIN_SEARCH_LIMIT) : null,
      ]);
      return { q, orders, customers: customersFound, restaurants: restaurantsFound };
    },

    // ---------- merchants and restaurants ----------

    async merchants(query: { q?: string; status?: string; page: number }) {
      const where: SQL[] = [];
      if (query.q) {
        where.push(
          sql`(${merchants.legalName} ilike ${likePattern(query.q)} or ${merchants.cvr} = ${query.q})`,
        );
      }
      if (query.status) where.push(sql`${merchants.status} = ${query.status}`);
      const { limit, offset } = page(query.page);
      const rows = await db
        .select({
          merchant: merchants,
          restaurants: sql<number>`(select count(*) from restaurants r where r.merchant_id = ${merchants.id})::int`,
        })
        .from(merchants)
        .where(where.length ? and(...where) : undefined)
        .orderBy(desc(merchants.createdAt))
        .limit(limit)
        .offset(offset);
      return rows.map((r) => ({ ...r.merchant, restaurants: n(r.restaurants) }));
    },

    async merchant(id: string) {
      const [merchant] = await db.select().from(merchants).where(eq(merchants.id, id)).limit(1);
      if (!merchant) throw Errors.notFound('Merchant');
      const [restaurantRows, members, roles, devices] = await Promise.all([
        db
          .select({
            id: restaurants.id,
            name: restaurants.name,
            slug: restaurants.slug,
            status: restaurants.status,
            createdAt: restaurants.createdAt,
          })
          .from(restaurants)
          .where(eq(restaurants.merchantId, id))
          .orderBy(asc(restaurants.name)),
        db
          .select({ membership: merchantMemberships, user: users })
          .from(merchantMemberships)
          .innerJoin(users, eq(users.id, merchantMemberships.userId))
          .where(eq(merchantMemberships.merchantId, id))
          .orderBy(desc(merchantMemberships.isOwner), asc(users.firstName)),
        db
          .select()
          .from(membershipRestaurantRoles)
          .innerJoin(
            merchantMemberships,
            eq(merchantMemberships.id, membershipRestaurantRoles.membershipId),
          )
          .where(eq(merchantMemberships.merchantId, id)),
        db.select().from(posDevices).where(eq(posDevices.merchantId, id)),
      ]);
      return {
        merchant,
        restaurants: restaurantRows,
        members: members.map(({ membership, user }) => ({
          membershipId: membership.id,
          userId: user.id,
          name: nameOf(user),
          email: user.email,
          phone: user.phoneE164,
          kind: user.kind,
          isOwner: membership.isOwner,
          status: membership.status,
          roles: roles
            .filter((r) => r.membership_restaurant_roles.membershipId === membership.id)
            .map((r) => ({
              restaurantId: r.membership_restaurant_roles.restaurantId,
              role: r.membership_restaurant_roles.role,
            })),
        })),
        posDevices: devices,
      };
    },

    restaurants: (query: { q?: string; status?: string; page: number }) =>
      searchRestaurants(query.q, query.status, page(query.page).limit, page(query.page).offset),

    async restaurant(id: string, now = new Date()) {
      const [row] = await db
        .select({ restaurant: restaurants, merchant: merchants })
        .from(restaurants)
        .innerJoin(merchants, eq(merchants.id, restaurants.merchantId))
        .where(eq(restaurants.id, id))
        .limit(1);
      if (!row) throw Errors.notFound('Restaurant');
      const today = businessDateOf(now);
      const { start } = businessRange(today, today);
      const month = new Date(now.getTime() - 30 * 24 * 3600_000);
      const [stats, counts, sessions] = await Promise.all([
        db.execute<Record<string, unknown>>(sql`
          select (count(*) filter (where o.created_at >= ${start.toISOString()}::timestamptz))::int as today,
                 count(*)::int as month,
                 (count(*) filter (where o.status = 'completed'))::int as completed,
                 (count(*) filter (where o.status in (${LOST})))::int as lost,
                 (count(*) filter (where o.status = 'placed'))::int as waiting
          from restaurant_orders o
          where o.restaurant_id = ${id} and o.created_at >= ${month.toISOString()}::timestamptz`),
        db.execute<Record<string, unknown>>(sql`
          select (select count(*) from menu_items mi where mi.restaurant_id = ${id})::int as items,
                 (select count(*) from delivery_zones z where z.restaurant_id = ${id} and z.active)::int as zones,
                 (select count(*) from complaints c where c.restaurant_id = ${id} and c.status <> 'resolved')::int as complaints`),
        db.execute<{
          id: string;
          admin_user_id: string;
          reason: string;
          started_at: Date;
          expires_at: Date;
        }>(sql`
          select s.id, s.admin_user_id, s.reason, s.started_at, s.expires_at
          from support_sessions s
          where s.restaurant_id = ${id} and s.ended_at is null and s.expires_at > now()
          order by s.started_at desc`),
      ]);
      const s = stats.rows[0] ?? {};
      const c = counts.rows[0] ?? {};
      return {
        restaurant: row.restaurant,
        merchant: {
          id: row.merchant.id,
          legalName: row.merchant.legalName,
          cvr: row.merchant.cvr,
          status: row.merchant.status,
        },
        orders: {
          today: n(s.today),
          last30Days: n(s.month),
          completed30Days: n(s.completed),
          lost30Days: n(s.lost),
          waitingNow: n(s.waiting),
        },
        menuItems: n(c.items),
        activeZones: n(c.zones),
        openComplaints: n(c.complaints),
        activeSupportSessions: sessions.rows.map((x) => ({
          id: x.id,
          adminUserId: x.admin_user_id,
          reason: x.reason,
          startedAt: new Date(x.started_at).toISOString(),
          expiresAt: new Date(x.expires_at).toISOString(),
        })),
      };
    },

    // ---------- checkouts ----------

    async checkouts(query: {
      q?: string;
      page: number;
      state?: 'open' | 'done' | 'cancelled';
      from?: string;
      to?: string;
    }) {
      const { limit, offset } = page(query.page);
      const open = sql.join(
        OPEN_ORDER_STATUSES.map((st) => sql`${st}`),
        sql`, `,
      );
      const filters: SQL[] = [];
      if (query.q) {
        filters.push(
          sql`exists (select 1 from restaurant_orders o where o.checkout_id = c.id and (${orderMatch(query.q)}))`,
        );
      }
      if (query.state === 'open') {
        filters.push(
          sql`exists (select 1 from restaurant_orders o where o.checkout_id = c.id and o.status in (${open}))`,
        );
      } else if (query.state === 'done') {
        filters.push(
          sql`exists (select 1 from restaurant_orders o where o.checkout_id = c.id and o.status in ('delivered', 'completed'))`,
        );
      } else if (query.state === 'cancelled') {
        filters.push(
          sql`exists (select 1 from restaurant_orders o where o.checkout_id = c.id)
              and not exists (select 1 from restaurant_orders o where o.checkout_id = c.id
                and o.status not in ('rejected', 'cancelled_by_customer', 'cancelled_by_restaurant', 'cancelled_by_admin', 'expired', 'payment_expired'))`,
        );
      }
      if (query.from)
        filters.push(
          sql`c.created_at >= (${query.from}::date)::timestamp at time zone 'Europe/Copenhagen'`,
        );
      if (query.to) {
        filters.push(
          sql`c.created_at < ((${query.to}::date + 1)::timestamp at time zone 'Europe/Copenhagen')`,
        );
      }
      const res = await db.execute<{
        id: string;
        created_at: Date;
        total: number;
        contact_name: string;
        contact_phone: string;
        customer_id: string | null;
        orders: { id: string; orderNumber: string; status: string; restaurant: string }[];
      }>(sql`
        select c.id, c.created_at, c.total_ore as total, c.contact->>'name' as contact_name,
               c.contact_phone, c.customer_id,
               (select json_agg(json_build_object('id', o2.id, 'orderNumber', o2.order_number,
                         'status', o2.status, 'restaurant', r2.name) order by o2.created_at)
                  from restaurant_orders o2 join restaurants r2 on r2.id = o2.restaurant_id
                 where o2.checkout_id = c.id) as orders
        from checkouts c
        left join users u on u.id = c.customer_id
        where ${filters.length ? sql.join(filters, sql` and `) : sql`true`}
        order by c.created_at desc
        limit ${limit} offset ${offset}`);
      return res.rows.map((r) => ({
        id: r.id,
        createdAt: new Date(r.created_at).toISOString(),
        totalOre: n(r.total),
        contact: { name: r.contact_name, phone: r.contact_phone },
        customerId: r.customer_id,
        orders: r.orders ?? [],
      }));
    },

    /** The whole checkout: orders with lines, payments, deliveries, and one merged timeline. */
    async checkout(id: string) {
      const [checkout] = await db.select().from(checkouts).where(eq(checkouts.id, id)).limit(1);
      if (!checkout) throw Errors.notFound('Checkout');
      const orders = await db
        .select({ order: restaurantOrders, slug: restaurants.slug })
        .from(restaurantOrders)
        .innerJoin(restaurants, eq(restaurants.id, restaurantOrders.restaurantId))
        .where(eq(restaurantOrders.checkoutId, id))
        .orderBy(asc(restaurantOrders.createdAt));
      const orderIds = orders.map((o) => o.order.id);
      const [parts, assignments, refundRows, transactions, customer] = await Promise.all([
        loadOrderParts(db, orders),
        orderIds.length
          ? db
              .select()
              .from(deliveryAssignments)
              .where(inArray(deliveryAssignments.restaurantOrderId, orderIds))
          : [],
        orderIds.length
          ? db.select().from(refunds).where(inArray(refunds.restaurantOrderId, orderIds))
          : [],
        orderIds.length
          ? db
              .select({ t: paymentTransactions })
              .from(paymentTransactions)
              .innerJoin(payments, eq(payments.id, paymentTransactions.paymentId))
              .where(inArray(payments.restaurantOrderId, orderIds))
          : [],
        checkout.customerId
          ? db
              .select({
                id: users.id,
                firstName: users.firstName,
                lastName: users.lastName,
                email: users.email,
                phone: users.phoneE164,
                status: users.status,
              })
              .from(users)
              .where(eq(users.id, checkout.customerId))
              .limit(1)
          : [],
      ]);
      return {
        checkout,
        customer: customer[0] ? { ...customer[0], name: nameOf(customer[0]) } : null,
        orders: parts.map((p) => ({
          ...p,
          assignments: assignments.filter((a) => a.restaurantOrderId === p.order.id),
          refunds: refundRows.filter((r) => r.restaurantOrderId === p.order.id),
          transactions: transactions
            .map((x) => x.t)
            .filter((t) => p.payment && t.paymentId === p.payment.id),
        })),
        timeline: await timeline(checkout, orderIds),
      };
    },

    // ---------- customers ----------

    customers: (query: { q?: string; page: number }) =>
      searchCustomers(query.q ?? '', page(query.page).limit, page(query.page).offset),

    async customer(id: string) {
      const [row] = await db
        .select({ user: users, customer: customers })
        .from(users)
        .innerJoin(customers, eq(customers.userId, users.id))
        .where(eq(users.id, id))
        .limit(1);
      if (!row) throw Errors.notFound('Customer');
      const [stats, recent, cases, blockedPhone] = await Promise.all([
        db.execute<Record<string, unknown>>(sql`
          select count(*)::int as n,
                 (count(*) filter (where o.status = 'completed'))::int as completed,
                 (count(*) filter (where o.status in (${LOST})))::int as lost,
                 coalesce(sum(o.total_ore) filter (where o.status = 'completed'), 0)::bigint as spent
          from restaurant_orders o where o.customer_id = ${id}`),
        db.execute<{
          id: string;
          created_at: Date;
          total: number;
          orders: { orderNumber: string; status: string; restaurant: string }[];
        }>(sql`
          select c.id, c.created_at, c.total_ore as total,
                 (select json_agg(json_build_object('orderNumber', o.order_number, 'status', o.status,
                           'restaurant', r.name))
                    from restaurant_orders o join restaurants r on r.id = o.restaurant_id
                   where o.checkout_id = c.id) as orders
          from checkouts c where c.customer_id = ${id}
          order by c.created_at desc limit 20`),
        db
          .select({
            id: complaints.id,
            subject: complaints.subject,
            status: complaints.status,
            createdAt: complaints.createdAt,
          })
          .from(complaints)
          .where(eq(complaints.customerUserId, id))
          .orderBy(desc(complaints.createdAt)),
        row.user.phoneE164
          ? db
              .select()
              .from(blockedPhones)
              .where(eq(blockedPhones.phoneE164, row.user.phoneE164))
              .limit(1)
          : [],
      ]);
      const s = stats.rows[0] ?? {};
      const u = row.user;
      return {
        id: u.id,
        name: nameOf(u),
        email: u.email,
        emailVerified: u.emailVerifiedAt !== null,
        phone: u.phoneE164,
        phoneVerified: u.phoneVerifiedAt !== null,
        locale: u.locale,
        status: u.status,
        phoneBlocked: blockedPhone.length > 0,
        lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
        createdAt: u.createdAt.toISOString(),
        orders: {
          total: n(s.n),
          completed: n(s.completed),
          lost: n(s.lost),
          spentOre: n(s.spent),
        },
        recentCheckouts: recent.rows.map((c) => ({
          id: c.id,
          createdAt: new Date(c.created_at).toISOString(),
          totalOre: n(c.total),
          orders: c.orders ?? [],
        })),
        complaints: cases.map((c) => ({ ...c, createdAt: c.createdAt.toISOString() })),
      };
    },

    /**
     * Blocks login and ordering (F21 §3): status `blocked`, every session ended, and optionally
     * the phone number too (so a guest checkout with it is refused as well).
     */
    async block(id: string, body: { reason: string; blockPhone: boolean }, ctx: AuditContext) {
      await db.transaction(async (tx) => {
        const [row] = await tx
          .select({ user: users, admin: adminUsers.userId })
          .from(users)
          .innerJoin(customers, eq(customers.userId, users.id))
          .leftJoin(adminUsers, eq(adminUsers.userId, users.id))
          .where(eq(users.id, id))
          .limit(1)
          .for('update', { of: users });
        if (!row) throw Errors.notFound('Customer');
        if (row.admin) throw AdminErrors.notCustomer();
        if (row.user.status === 'blocked') throw AdminErrors.alreadyBlocked();
        if (row.user.status !== 'active') throw AdminErrors.notCustomer();
        await tx.update(users).set({ status: 'blocked' }).where(eq(users.id, id));
        await tx
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(and(eq(refreshTokens.userId, id), isNull(refreshTokens.revokedAt)));
        const phone = body.blockPhone ? row.user.phoneE164 : null;
        if (phone) {
          await tx
            .insert(blockedPhones)
            .values({ phoneE164: phone, reason: body.reason, createdBy: ctx.actorUserId ?? null })
            .onConflictDoNothing();
        }
        await recordAudit(tx, ctx, {
          action: 'admin.customer_blocked',
          entity: 'user',
          entityId: id,
          before: { status: 'active' },
          after: { status: 'blocked' },
          reason: body.reason,
          metadata: { phoneBlocked: phone !== null },
        });
      });
    },

    /** Lifts the block (and the phone block, if any). */
    async unblock(id: string, body: { reason: string }, ctx: AuditContext) {
      await db.transaction(async (tx) => {
        const [row] = await tx
          .select({ user: users })
          .from(users)
          .innerJoin(customers, eq(customers.userId, users.id))
          .where(eq(users.id, id))
          .limit(1)
          .for('update', { of: users });
        if (!row) throw Errors.notFound('Customer');
        if (row.user.status !== 'blocked') throw AdminErrors.notBlocked();
        await tx.update(users).set({ status: 'active' }).where(eq(users.id, id));
        const removed = row.user.phoneE164
          ? await tx
              .delete(blockedPhones)
              .where(eq(blockedPhones.phoneE164, row.user.phoneE164))
              .returning()
          : [];
        await recordAudit(tx, ctx, {
          action: 'admin.customer_unblocked',
          entity: 'user',
          entityId: id,
          before: { status: 'blocked' },
          after: { status: 'active' },
          reason: body.reason,
          metadata: { phoneUnblocked: removed.length > 0 },
        });
      });
    },
  };
}

export type AdminOpsService = ReturnType<typeof createAdminOpsService>;
