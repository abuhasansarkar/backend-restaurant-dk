import {
  ACTIVE_ASSIGNMENT_STATUSES,
  DELIVERY_PIN_ATTEMPTS,
  TASK_ADDRESS_VISIBLE_HOURS,
} from '../config/delivery.js';
import type { DeliveryAssignment, DriverShift } from '../models/delivery.js';
import type { DriverInfo, TaskRow } from '../services/delivery.service.js';
import { maskPhone } from '../utils/phone.js';

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
const ACTIVE: readonly string[] = ACTIVE_ASSIGNMENT_STATUSES;

/** Google Maps and Apple Maps deep links to the delivery point (F16 §3). */
export function navigationLinks(point: { lat: number; lng: number } | null) {
  if (!point) return null;
  const dest = `${point.lat},${point.lng}`;
  return {
    google: `https://www.google.com/maps/dir/?api=1&destination=${dest}`,
    apple: `https://maps.apple.com/?daddr=${dest}`,
  };
}

/**
 * A driver's task. While the delivery is active the driver sees the phone, the full address and
 * the way there. Afterwards the phone is masked at once, and after 24 h only the street remains
 * (F16 §8, D15).
 */
export function taskView(row: TaskRow, now = new Date()) {
  const { assignment: a, parts } = row;
  const o = parts.order;
  const active = ACTIVE.includes(a.status);
  const finishedAt = a.deliveredAt ?? a.failedAt ?? a.unassignedAt ?? a.updatedAt;
  const old = !active && now.getTime() - finishedAt.getTime() > TASK_ADDRESS_VISIBLE_HOURS * 3.6e6;
  const address = o.address
    ? old
      ? { street: o.address.street, postcode: o.address.postcode, city: o.address.city }
      : o.address
    : null;
  return {
    id: a.id,
    status: a.status,
    version: a.version,
    restaurant: { id: a.restaurantId, name: row.restaurantName },
    order: {
      id: o.id,
      orderNumber: o.orderNumber,
      status: o.status,
      note: active ? o.note : null,
      totalOre: o.totalOre,
      /** F37: ask for ID at the door. */
      minAge: o.minAge,
      estimatedReadyAt: iso(o.estimatedReadyAt),
      estimatedDeliveryAt: iso(o.estimatedDeliveryAt),
      scheduledFor: iso(o.scheduledFor),
      items: parts.items.map(({ item, modifiers }) => ({
        name: item.nameDa,
        variant: item.variant?.nameDa ?? null,
        qty: item.qty,
        options: modifiers.map((m) => m.nameDa),
      })),
    },
    customer: {
      name: o.contact.name,
      phone: active ? o.contact.phone : maskPhone(o.contact.phone),
    },
    address,
    navigation: active ? navigationLinks(o.addressPoint) : null,
    payment: parts.payment
      ? {
          method: parts.payment.method,
          status: parts.payment.status,
          amountDueOre: parts.payment.amountDueOre,
          collectionMethod: parts.payment.collectionMethod,
          collectedDifferenceOre: parts.payment.collectionDifferenceOre,
        }
      : null,
    /** F33: the customer has a 4-digit code for the driver; `pinLocked`: finish with a reason. */
    pinRequired: o.deliveryPin !== null,
    pinLocked: a.pinAttempts >= DELIVERY_PIN_ATTEMPTS,
    handover: a.handover,
    assignedAt: a.assignedAt.toISOString(),
    acceptedAt: iso(a.acceptedAt),
    pickedUpAt: iso(a.pickedUpAt),
    outForDeliveryAt: iso(a.outForDeliveryAt),
    deliveredAt: iso(a.deliveredAt),
    failedAt: iso(a.failedAt),
    failReason: a.failReason,
    unassignedAt: iso(a.unassignedAt),
  };
}

export const shiftView = (s: DriverShift) => ({
  id: s.id,
  restaurantId: s.restaurantId,
  startedAt: s.startedAt.toISOString(),
  endedAt: iso(s.endedAt),
});

export const driverView = (d: DriverInfo) => ({
  userId: d.userId,
  firstName: d.firstName,
  lastName: d.lastName,
  phone: d.phone,
  onShift: d.onShift,
  shiftStartedAt: iso(d.shiftStartedAt),
  activeTasks: d.activeTasks,
});

export const assignmentView = (a: DeliveryAssignment) => ({
  id: a.id,
  orderId: a.restaurantOrderId,
  driverUserId: a.driverUserId,
  status: a.status,
  version: a.version,
  shiftId: a.shiftId,
  assignedAt: a.assignedAt.toISOString(),
  unassignedAt: iso(a.unassignedAt),
});
