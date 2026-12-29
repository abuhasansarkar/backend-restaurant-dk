import type { OrderAllergen } from '../models/orders.js';
import type { KitchenTicket } from '../services/kitchen.service.js';

const iso = (d: Date | null) => d?.toISOString() ?? null;
const LEVEL_RANK = { may_contain: 1, contains: 2 } as const;

/**
 * A kitchen ticket (F19): what the cook needs, nothing more. No customer name, phone or address,
 * no prices, no internal notes. The same shape is the print payload.
 */
export function kitchenTicketView(t: KitchenTicket) {
  const { order, items } = t.parts;
  const doneAt = new Map(t.progress.map((p) => [p.orderItemId, p.doneAt]));
  const allergens = new Map<string, OrderAllergen['level']>();
  for (const { item } of items) {
    for (const a of item.allergens) {
      const seen = allergens.get(a.code);
      if (!seen || LEVEL_RANK[a.level] > LEVEL_RANK[seen]) allergens.set(a.code, a.level);
    }
  }
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    fulfilment: order.fulfilment,
    status: order.status,
    version: order.version,
    scheduledFor: iso(order.scheduledFor),
    placedAt: order.createdAt.toISOString(),
    releasedAt: iso(order.releasedAt),
    acceptedAt: iso(order.acceptedAt),
    readyAt: iso(order.readyAt),
    prepMinutes: order.prepMinutes,
    dueAt: iso(t.dueAt),
    warnAt: iso(t.warnAt),
    /** The customer's note for the kitchen ("no onions"). */
    note: order.note,
    /** F37: ask for ID at handover. */
    minAge: order.minAge,
    items: items.map(({ item, modifiers }) => ({
      id: item.id,
      qty: item.qty,
      name: item.nameDa,
      nameEn: item.nameEn,
      variant: item.variant ? { name: item.variant.nameDa, nameEn: item.variant.nameEn } : null,
      modifiers: modifiers.map((m) => ({ name: m.nameDa, nameEn: m.nameEn })),
      /** F28: what goes into a combo, per slot (empty for plain items). */
      components: (item.combo?.components ?? []).map((c) => ({
        slot: c.slotNameDa,
        slotEn: c.slotNameEn,
        qty: c.qty,
        name: c.nameDa,
        nameEn: c.nameEn,
        variant: c.variant ? { name: c.variant.nameDa, nameEn: c.variant.nameEn } : null,
      })),
      note: item.note,
      /** F39: write it on the bag. */
      forName: item.forName,
      minAge: item.minAge,
      allergens: item.allergens,
      doneAt: iso(doneAt.get(item.id) ?? null),
    })),
    allergens: [...allergens].map(([code, level]) => ({ code, level })),
    cancelled: t.ackRequired
      ? { reason: order.cancelReason, at: iso(order.closedAt), ackRequired: true }
      : null,
  };
}

export type KitchenTicketView = ReturnType<typeof kitchenTicketView>;
