import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import { ADMIN_PAGE_SIZE, CUSTOMER_COMPLAINT_WINDOW_DAYS } from '../config/admin.js';
import type { Db } from '../config/db.js';
import {
  complaints,
  type Complaint,
  type ComplaintCategory,
  type ComplaintMessage,
  type ComplaintSource,
  type ComplaintStatus,
} from '../models/admin.js';
import { restaurants } from '../models/merchants.js';
import { checkouts, HIDDEN_ORDER_STATUSES, restaurantOrders } from '../models/orders.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import type { CheckoutActor } from './checkout.service.js';
import { adminUsers, customers } from '../models/users.js';
import { AppError, Errors } from '../utils/errors.js';
import { recordAudit, type AuditContext } from './audit.service.js';

/*
 * Complaints (F21 §4): support opens a case from a call or email and links it to the order,
 * checkout, customer or restaurant. Messages are appended, never edited. Status moves
 * open → in_progress → resolved (a resolution text is required) and may be reopened.
 */

export const ComplaintErrors = {
  versionConflict: (version: number) =>
    new AppError(
      'COMPLAINT_VERSION_CONFLICT',
      409,
      'Someone else changed this complaint; reload and try again',
      { version },
    ),
  assigneeNotSupport: () =>
    new AppError(
      'ASSIGNEE_NOT_SUPPORT',
      400,
      'Complaints can be assigned to super or support admins',
    ),
  resolutionRequired: () =>
    new AppError('RESOLUTION_REQUIRED', 400, 'Say how the complaint was resolved'),
  windowClosed: (days: number) =>
    new AppError(
      'COMPLAINT_WINDOW_CLOSED',
      409,
      `Problems can be reported up to ${days} days after the order; contact support instead`,
      { days },
    ),
  alreadyOpen: () =>
    new AppError(
      'COMPLAINT_ALREADY_OPEN',
      409,
      'You already reported a problem with this order; support will get back to you',
    ),
  notReportable: () =>
    new AppError(
      'ORDER_NOT_REPORTABLE',
      409,
      'This order cannot be reported (it was never placed)',
    ),
  noLink: () =>
    new AppError(
      'COMPLAINT_LINK_REQUIRED',
      400,
      'Link the complaint to an order, checkout, customer or restaurant',
    ),
};

/** C11: what a customer may see of their own report (no internal notes, no assignee). */
export const customerComplaintView = (c: Complaint) => ({
  id: c.id,
  orderId: c.restaurantOrderId,
  category: c.category,
  status: c.status,
  createdAt: c.createdAt.toISOString(),
  resolvedAt: c.resolvedAt?.toISOString() ?? null,
});

export interface CustomerComplaintBody {
  category: ComplaintCategory;
  message: string;
}

export interface CreateComplaint {
  category: ComplaintCategory;
  subject: string;
  message?: string | undefined;
  restaurantOrderId?: string | undefined;
  checkoutId?: string | undefined;
  customerUserId?: string | undefined;
  restaurantId?: string | undefined;
  assignedTo?: string | undefined;
}

export interface UpdateComplaint {
  version: number;
  status?: ComplaintStatus | undefined;
  category?: ComplaintCategory | undefined;
  assignedTo?: string | null | undefined;
  resolution?: string | undefined;
}

export function createComplaintService({ db }: { db: Db }) {
  async function assertAssignee(userId: string) {
    const [admin] = await db
      .select({ role: adminUsers.role })
      .from(adminUsers)
      .where(eq(adminUsers.userId, userId))
      .limit(1);
    if (!admin || admin.role === 'sales') throw ComplaintErrors.assigneeNotSupport();
  }

  /** Fills the links from the most specific one: an order knows its checkout, customer, restaurant. */
  async function links(body: CreateComplaint) {
    let checkoutId = body.checkoutId ?? null;
    let customerUserId = body.customerUserId ?? null;
    let restaurantId = body.restaurantId ?? null;
    const restaurantOrderId = body.restaurantOrderId ?? null;
    if (restaurantOrderId) {
      const [order] = await db
        .select()
        .from(restaurantOrders)
        .where(eq(restaurantOrders.id, restaurantOrderId))
        .limit(1);
      if (!order) throw Errors.notFound('Order');
      checkoutId ??= order.checkoutId;
      restaurantId ??= order.restaurantId;
      customerUserId ??= order.customerId;
    }
    if (checkoutId) {
      const [checkout] = await db
        .select()
        .from(checkouts)
        .where(eq(checkouts.id, checkoutId))
        .limit(1);
      if (!checkout) throw Errors.notFound('Checkout');
      customerUserId ??= checkout.customerId;
    }
    if (customerUserId) {
      const [c] = await db
        .select({ id: customers.userId })
        .from(customers)
        .where(eq(customers.userId, customerUserId))
        .limit(1);
      if (!c) throw Errors.notFound('Customer');
    }
    if (restaurantId) {
      const [r] = await db
        .select({ id: restaurants.id })
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId))
        .limit(1);
      if (!r) throw Errors.notFound('Restaurant');
    }
    if (!restaurantOrderId && !checkoutId && !customerUserId && !restaurantId) {
      throw ComplaintErrors.noLink();
    }
    return { restaurantOrderId, checkoutId, customerUserId, restaurantId };
  }

  async function get(id: string): Promise<Complaint> {
    const [row] = await db.select().from(complaints).where(eq(complaints.id, id)).limit(1);
    if (!row) throw Errors.notFound('Complaint');
    return row;
  }

  /** The order if it belongs to the caller (customer account, or guest by checkout phone). */
  async function customerOrder(tx: DbOrTx, actor: CheckoutActor, orderId: string) {
    const [row] = await tx
      .select({ order: restaurantOrders, checkout: checkouts })
      .from(restaurantOrders)
      .innerJoin(checkouts, eq(checkouts.id, restaurantOrders.checkoutId))
      .where(eq(restaurantOrders.id, orderId))
      .limit(1);
    const mine =
      row &&
      (actor.kind === 'customer'
        ? row.checkout.customerId === actor.userId
        : row.checkout.customerId === null && row.checkout.contactPhone === actor.phone);
    if (!mine) throw Errors.notFound('Order');
    return row;
  }

  return {
    get,

    /** C11: the caller's reports about one of their orders, newest first. */
    async customerList(actor: CheckoutActor | null, orderId: string) {
      if (!actor) throw Errors.unauthorized();
      const { order } = await customerOrder(db, actor, orderId);
      return db
        .select()
        .from(complaints)
        .where(and(eq(complaints.restaurantOrderId, order.id), eq(complaints.source, 'customer')))
        .orderBy(desc(complaints.createdAt));
    },

    /**
     * C11: a customer or guest reports a problem with their order. It lands in the support queue
     * (AD08) linked to the order, checkout, customer and restaurant. One open report per order.
     */
    async customerReport(
      actor: CheckoutActor | null,
      orderId: string,
      body: CustomerComplaintBody,
      ctx: AuditContext,
      now = new Date(),
    ) {
      if (!actor) throw Errors.unauthorized();
      return db.transaction(async (tx) => {
        const { order, checkout } = await customerOrder(tx, actor, orderId);
        if ((HIDDEN_ORDER_STATUSES as readonly string[]).includes(order.status)) {
          throw ComplaintErrors.notReportable();
        }
        const ageMs = now.getTime() - order.createdAt.getTime();
        if (ageMs > CUSTOMER_COMPLAINT_WINDOW_DAYS * 86_400_000) {
          throw ComplaintErrors.windowClosed(CUSTOMER_COMPLAINT_WINDOW_DAYS);
        }
        // Serialise reports per order, then refuse a second open one.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`complaint:${order.id}`}))`);
        const [open] = await tx
          .select({ id: complaints.id })
          .from(complaints)
          .where(
            and(
              eq(complaints.restaurantOrderId, order.id),
              eq(complaints.source, 'customer'),
              sql`${complaints.status} <> 'resolved'`,
            ),
          )
          .limit(1);
        if (open) throw ComplaintErrors.alreadyOpen();
        const userId = actor.kind === 'customer' ? actor.userId : null;
        const [row] = await tx
          .insert(complaints)
          .values({
            restaurantOrderId: order.id,
            checkoutId: checkout.id,
            customerUserId: checkout.customerId,
            restaurantId: order.restaurantId,
            category: body.category,
            source: 'customer',
            subject: `Customer report · #${order.orderNumber}`,
            messages: [
              { at: now.toISOString(), authorUserId: userId, kind: 'customer', text: body.message },
            ],
            createdBy: userId,
            createdAt: now,
          })
          .returning();
        await recordAudit(tx, ctx, {
          action: 'customer.complaint_opened',
          entity: 'complaint',
          entityId: row!.id,
          restaurantId: order.restaurantId,
          after: { category: row!.category, orderId: order.id },
        });
        return row!;
      });
    },

    async list(query: {
      status?: ComplaintStatus | undefined;
      source?: ComplaintSource | undefined;
      assignedTo?: string | undefined;
      restaurantId?: string | undefined;
      customerUserId?: string | undefined;
      page: number;
    }) {
      const where: SQL[] = [];
      if (query.status) where.push(eq(complaints.status, query.status));
      if (query.source) where.push(eq(complaints.source, query.source));
      if (query.assignedTo) where.push(eq(complaints.assignedTo, query.assignedTo));
      if (query.restaurantId) where.push(eq(complaints.restaurantId, query.restaurantId));
      if (query.customerUserId) where.push(eq(complaints.customerUserId, query.customerUserId));
      return db
        .select()
        .from(complaints)
        .where(where.length ? and(...where) : undefined)
        .orderBy(desc(complaints.createdAt), desc(complaints.id))
        .limit(ADMIN_PAGE_SIZE)
        .offset((query.page - 1) * ADMIN_PAGE_SIZE);
    },

    async create(body: CreateComplaint, ctx: AuditContext) {
      const linked = await links(body);
      if (body.assignedTo) await assertAssignee(body.assignedTo);
      const messages: ComplaintMessage[] = body.message
        ? [
            {
              at: new Date().toISOString(),
              authorUserId: ctx.actorUserId ?? null,
              kind: 'customer',
              text: body.message,
            },
          ]
        : [];
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(complaints)
          .values({
            ...linked,
            category: body.category,
            subject: body.subject,
            assignedTo: body.assignedTo ?? null,
            status: body.assignedTo ? 'in_progress' : 'open',
            messages,
            createdBy: ctx.actorUserId ?? null,
          })
          .returning();
        await recordAudit(tx, ctx, {
          action: 'admin.complaint_opened',
          entity: 'complaint',
          entityId: row!.id,
          restaurantId: row!.restaurantId,
          after: { category: row!.category, status: row!.status, subject: row!.subject },
        });
        return row!;
      });
    },

    async update(id: string, body: UpdateComplaint, ctx: AuditContext) {
      if (body.assignedTo) await assertAssignee(body.assignedTo);
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(complaints)
          .where(eq(complaints.id, id))
          .limit(1)
          .for('update');
        if (!row) throw Errors.notFound('Complaint');
        if (row.version !== body.version) throw ComplaintErrors.versionConflict(row.version);
        const status = body.status ?? row.status;
        const resolution = body.resolution ?? (status === 'resolved' ? row.resolution : null);
        if (status === 'resolved' && !resolution) throw ComplaintErrors.resolutionRequired();
        const next = {
          status,
          category: body.category ?? row.category,
          assignedTo: body.assignedTo === undefined ? row.assignedTo : body.assignedTo,
          resolution: status === 'resolved' ? resolution : null,
          resolvedAt:
            status === 'resolved'
              ? row.status === 'resolved'
                ? row.resolvedAt
                : new Date()
              : null,
        };
        const [updated] = await tx
          .update(complaints)
          .set({ ...next, version: row.version + 1, updatedAt: new Date() })
          .where(eq(complaints.id, id))
          .returning();
        await recordAudit(tx, ctx, {
          action: 'admin.complaint_updated',
          entity: 'complaint',
          entityId: id,
          restaurantId: row.restaurantId,
          before: {
            status: row.status,
            category: row.category,
            assignedTo: row.assignedTo,
            resolution: row.resolution,
          },
          after: {
            status: next.status,
            category: next.category,
            assignedTo: next.assignedTo,
            resolution: next.resolution,
          },
        });
        return updated!;
      });
    },

    /** Appends a note (what the customer said, or what support did). */
    async addMessage(
      id: string,
      body: { kind: ComplaintMessage['kind']; text: string },
      ctx: AuditContext,
    ) {
      const message: ComplaintMessage = {
        at: new Date().toISOString(),
        authorUserId: ctx.actorUserId ?? null,
        kind: body.kind,
        text: body.text,
      };
      const [row] = await db
        .update(complaints)
        .set({
          messages: sql`${complaints.messages} || ${JSON.stringify([message])}::jsonb`,
          version: sql`${complaints.version} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(complaints.id, id))
        .returning();
      if (!row) throw Errors.notFound('Complaint');
      return row;
    },
  };
}

export type ComplaintService = ReturnType<typeof createComplaintService>;
