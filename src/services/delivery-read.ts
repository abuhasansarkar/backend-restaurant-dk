import { and, desc, eq, inArray } from 'drizzle-orm';
import { ACTIVE_ASSIGNMENT_STATUSES, type HandoverMethod } from '../config/delivery.js';
import { deliveryAssignments, type AssignmentStatus } from '../models/delivery.js';
import { users } from '../models/users.js';
import type { DbOrTx } from '../repositories/users.repository.js';

const ACTIVE = [...ACTIVE_ASSIGNMENT_STATUSES];

/** Current assignment per order, for the merchant order views. */
export async function activeDeliveries(db: DbOrTx, orderIds: string[]) {
  if (orderIds.length === 0) return new Map<string, DeliverySummary>();
  const rows = await db
    .select({
      a: deliveryAssignments,
      firstName: users.firstName,
      lastName: users.lastName,
    })
    .from(deliveryAssignments)
    .innerJoin(users, eq(users.id, deliveryAssignments.driverUserId))
    .where(
      and(
        inArray(deliveryAssignments.restaurantOrderId, orderIds),
        inArray(deliveryAssignments.status, [...ACTIVE, 'delivered', 'failed']),
      ),
    )
    .orderBy(desc(deliveryAssignments.assignedAt));
  const out = new Map<string, DeliverySummary>();
  for (const r of rows) {
    if (out.has(r.a.restaurantOrderId)) continue; // newest first
    out.set(r.a.restaurantOrderId, {
      assignmentId: r.a.id,
      status: r.a.status,
      driver: {
        userId: r.a.driverUserId,
        name: [r.firstName, r.lastName].filter(Boolean).join(' ') || null,
      },
      assignedAt: r.a.assignedAt.toISOString(),
      failReason: r.a.failReason,
      handover: r.a.handover,
      idCheckedAt: r.a.idCheckedAt?.toISOString() ?? null,
    });
  }
  return out;
}

export interface DeliverySummary {
  assignmentId: string;
  status: AssignmentStatus;
  driver: { userId: string; name: string | null };
  assignedAt: string;
  failReason: string | null;
  /** F33: how it was handed over (`pin` = the customer's code matched). */
  handover: HandoverMethod | null;
  /** F37: when the driver checked the receiver's ID. */
  idCheckedAt: string | null;
}
