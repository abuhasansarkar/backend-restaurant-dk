import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import { ADMIN_PAGE_SIZE } from '../config/admin.js';
import type { Db } from '../config/db.js';
import {
  complaints,
  type Complaint,
  type ComplaintCategory,
  type ComplaintMessage,
  type ComplaintStatus,
} from '../models/admin.js';
import { restaurants } from '../models/merchants.js';
import { checkouts, restaurantOrders } from '../models/orders.js';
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
  noLink: () =>
    new AppError(
      'COMPLAINT_LINK_REQUIRED',
      400,
      'Link the complaint to an order, checkout, customer or restaurant',
    ),
};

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

  return {
    get,

    async list(query: {
      status?: ComplaintStatus | undefined;
      assignedTo?: string | undefined;
      restaurantId?: string | undefined;
      customerUserId?: string | undefined;
      page: number;
    }) {
      const where: SQL[] = [];
      if (query.status) where.push(eq(complaints.status, query.status));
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
