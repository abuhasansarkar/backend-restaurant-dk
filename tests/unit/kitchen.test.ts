import { describe, expect, it } from 'vitest';
import { kitchenEvent } from '../../src/jobs/handlers/kitchen-events.handler.js';
import type { OrderItem, OrderItemModifier, RestaurantOrder } from '../../src/models/orders.js';
import {
  dueAtOf,
  needsAcknowledgement,
  sortTickets,
  warnAtOf,
  type KitchenTicket,
} from '../../src/services/kitchen.service.js';
import { kitchenStatusBody } from '../../src/validators/kitchen.validators.js';
import { kitchenTicketView } from '../../src/views/kitchen.view.js';

const T0 = new Date('2026-12-07T17:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

function order(over: Partial<RestaurantOrder> = {}): RestaurantOrder {
  return {
    id: '0190a3c2-7e1b-7c55-9b1e-3f2a1d9c8e77',
    checkoutId: '0190a3c2-7e1b-7c55-9b1e-3f2a1d9c8e00',
    restaurantId: '0190a3c2-7e1b-7c55-9b1e-3f2a1d9c8e11',
    customerId: null,
    orderNumber: 'DP-1042',
    fulfilment: 'delivery',
    scheduledFor: null,
    status: 'placed',
    contact: { name: 'Mette Hansen', phone: '+4561234567' },
    restaurantSnapshot: {
      name: 'Pizzeria',
      cvr: '12345678',
      legalName: 'Pizzeria ApS',
      phone: null,
      street: null,
      postcode: null,
      city: null,
    },
    address: { street: 'Vestergade', houseNumber: '7', postcode: '5000', city: 'Odense C' },
    addressPoint: null,
    zoneId: null,
    note: 'Ingen løg',
    itemsSubtotalOre: 10000,
    deliveryFeeOre: 2900,
    serviceFeeOre: 0,
    discountOre: 0,
    marketplaceCommissionOre: 0,
    totalOre: 12900,
    vatBreakdown: [],
    prepMinutes: 20,
    etaMin: null,
    etaMax: null,
    releasedAt: T0,
    escalatedAt: null,
    acceptedAt: null,
    estimatedReadyAt: null,
    estimatedDeliveryAt: null,
    readyAt: null,
    completedAt: null,
    cancelReason: null,
    cancelNote: 'Internal: driver sick',
    closedAt: null,
    kitchenAckAt: null,
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  } as RestaurantOrder;
}

function ticket(o: RestaurantOrder): KitchenTicket {
  const dueAt = dueAtOf(o);
  const item = {
    id: '0190a3c2-7e1b-7c55-9b1e-3f2a1d9c8e22',
    restaurantOrderId: o.id,
    restaurantId: o.restaurantId,
    itemId: '0190a3c2-7e1b-7c55-9b1e-3f2a1d9c8e33',
    nameDa: 'Margherita',
    nameEn: null,
    variant: { id: 'v', nameDa: 'Stor', nameEn: 'Large' },
    unitPriceOre: 10000,
    qty: 1,
    lineTotalOre: 10000,
    vatRateBp: 2500,
    vatOre: 2000,
    note: 'Godt bagt',
    allergens: [
      { code: 'gluten', level: 'contains' },
      { code: 'milk', level: 'may_contain' },
    ],
    sort: 0,
  } as OrderItem;
  const second = {
    ...item,
    id: '0190a3c2-7e1b-7c55-9b1e-3f2a1d9c8e44',
    nameDa: 'Tiramisu',
    variant: null,
    note: null,
    allergens: [{ code: 'milk', level: 'contains' }],
  } as OrderItem;
  const mod = { nameDa: 'Ekstra ost', nameEn: 'Extra cheese' } as OrderItemModifier;
  return {
    parts: {
      order: o,
      slug: null,
      payment: null,
      changes: [],
      unread: { customer: 0, restaurant: 0 },
      items: [
        { item, modifiers: [mod] },
        { item: second, modifiers: [] },
      ],
    },
    progress: [{ orderItemId: second.id, restaurantOrderId: o.id, doneAt: at(5), doneBy: null }],
    dueAt,
    warnAt: warnAtOf(o, dueAt),
    ackRequired: needsAcknowledgement(o),
  };
}

describe('due and warning times', () => {
  it('placed ASAP: release + quoted prep; amber at 80 %', () => {
    const o = order();
    expect(dueAtOf(o)).toEqual(at(20));
    expect(warnAtOf(o, at(20))).toEqual(at(16));
  });

  it('accepted: the promise, counted from acceptance', () => {
    const o = order({ status: 'accepted', acceptedAt: at(2), estimatedReadyAt: at(12) });
    expect(dueAtOf(o)).toEqual(at(12));
    expect(warnAtOf(o, at(12))).toEqual(at(10));
  });

  it('scheduled and placed: the scheduled time; ready: when it became ready', () => {
    expect(dueAtOf(order({ scheduledFor: at(60) }))).toEqual(at(60));
    expect(dueAtOf(order({ status: 'ready', readyAt: at(9), estimatedReadyAt: at(12) }))).toEqual(
      at(9),
    );
  });

  it('a due time already passed at the start warns at once', () => {
    const o = order({ acceptedAt: at(30), estimatedReadyAt: at(20), status: 'accepted' });
    expect(warnAtOf(o, at(20))).toEqual(at(20));
  });
});

describe('cancelled tickets', () => {
  it('need acknowledging only when cancelled after acceptance and not yet seen', () => {
    const cancelled = { status: 'cancelled_by_restaurant' as const, acceptedAt: at(1) };
    expect(needsAcknowledgement(order(cancelled))).toBe(true);
    expect(needsAcknowledgement(order({ ...cancelled, status: 'cancelled_by_admin' }))).toBe(true);
    expect(needsAcknowledgement(order({ ...cancelled, kitchenAckAt: at(3) }))).toBe(false);
    expect(needsAcknowledgement(order({ status: 'cancelled_by_customer' }))).toBe(false);
    expect(needsAcknowledgement(order({ status: 'rejected' }))).toBe(false);
  });

  it('sort first, then by due time, then by age', () => {
    const late = ticket(order({ orderNumber: 'B', estimatedReadyAt: at(30), status: 'accepted' }));
    const soon = ticket(order({ orderNumber: 'A', estimatedReadyAt: at(10), status: 'accepted' }));
    const gone = ticket(
      order({ orderNumber: 'C', status: 'cancelled_by_restaurant', acceptedAt: at(1) }),
    );
    expect(sortTickets([late, soon, gone]).map((t) => t.parts.order.orderNumber)).toEqual([
      'C',
      'A',
      'B',
    ]);
  });
});

describe('ticket view (F19 §3)', () => {
  it('has what the kitchen needs and no customer data, prices or internal note', () => {
    const view = kitchenTicketView(ticket(order()));
    const text = JSON.stringify(view);
    for (const secret of ['Mette', '+4561234567', 'Vestergade', 'Odense', 'Internal', '12900']) {
      expect(text).not.toContain(secret);
    }
    expect(view).not.toHaveProperty('contact');
    expect(view).not.toHaveProperty('address');
    expect(view).toMatchObject({
      orderNumber: 'DP-1042',
      fulfilment: 'delivery',
      note: 'Ingen løg',
      dueAt: at(20).toISOString(),
      warnAt: at(16).toISOString(),
      cancelled: null,
    });
    expect(view.items[0]).toMatchObject({
      qty: 1,
      name: 'Margherita',
      variant: { name: 'Stor', nameEn: 'Large' },
      modifiers: [{ name: 'Ekstra ost', nameEn: 'Extra cheese' }],
      note: 'Godt bagt',
      doneAt: null,
    });
    expect(view.items[0]).not.toHaveProperty('unitPriceOre');
    expect(view.items[1]!.doneAt).toBe(at(5).toISOString());
    // The strongest level per allergen across the ticket.
    expect(view.allergens).toEqual([
      { code: 'gluten', level: 'contains' },
      { code: 'milk', level: 'contains' },
    ]);
  });

  it('a cancelled ticket says why and asks for a tap', () => {
    const view = kitchenTicketView(
      ticket(
        order({
          status: 'cancelled_by_restaurant',
          acceptedAt: at(1),
          cancelReason: 'kitchen_problem',
          closedAt: at(4),
        }),
      ),
    );
    expect(view.cancelled).toEqual({
      reason: 'kitchen_problem',
      at: at(4).toISOString(),
      ackRequired: true,
    });
  });
});

describe('kitchen socket events', () => {
  const base = {
    orderId: 'o1',
    restaurantId: 'r1',
    orderNumber: 'DP-1',
    version: 2,
    fulfilment: 'pickup',
    note: 'internal note',
    totalOre: 9900,
    reason: null,
  };

  it.each([
    ['order.placed', { status: 'placed', scheduledFor: null }, 'order.placed'],
    ['order.placed', { status: 'placed', scheduledFor: '2026-12-07T19:00:00Z' }, null],
    ['order.released', { status: 'placed' }, 'order.placed'],
    ['order.updated', { status: 'accepted', previousStatus: 'placed' }, 'order.accepted'],
    ['order.updated', { status: 'ready', previousStatus: 'preparing' }, 'order.updated'],
    [
      'order.updated',
      { status: 'cancelled_by_restaurant', previousStatus: 'preparing' },
      'order.cancelled',
    ],
    ['order.updated', { status: 'cancelled_by_admin', previousStatus: 'ready' }, 'order.cancelled'],
    ['order.updated', { status: 'rejected', previousStatus: 'placed' }, 'order.updated'],
    ['kitchen.item_done', { itemId: 'i1', doneAt: 'x' }, 'kitchen.item_done'],
    ['kitchen.acknowledged', {}, 'kitchen.acknowledged'],
    ['order.escalated', {}, null],
    ['delivery.assigned', {}, null],
  ])('%s %j → %s', (type, extra, expected) => {
    expect(kitchenEvent(type, { ...base, ...extra })?.event ?? null).toBe(expected);
  });

  it('flags printing and acknowledgement; never sends the internal note or amounts', () => {
    const accepted = kitchenEvent('order.updated', {
      ...base,
      status: 'accepted',
      previousStatus: 'placed',
    })!;
    expect(accepted.payload).toMatchObject({ autoPrint: true, orderNumber: 'DP-1' });
    const cancelled = kitchenEvent('order.updated', {
      ...base,
      status: 'cancelled_by_restaurant',
      previousStatus: 'accepted',
      reason: 'kitchen_problem',
    })!;
    expect(cancelled.payload).toMatchObject({ ackRequired: true, reason: 'kitchen_problem' });
    for (const out of [accepted, cancelled]) {
      expect(out.payload).not.toHaveProperty('note');
      expect(out.payload).not.toHaveProperty('totalOre');
    }
  });
});

describe('kitchen status body', () => {
  it('allows preparing and ready only', () => {
    expect(kitchenStatusBody.safeParse({ to: 'ready', version: 2 }).success).toBe(true);
    expect(kitchenStatusBody.safeParse({ to: 'picked_up', version: 2 }).success).toBe(false);
    expect(kitchenStatusBody.safeParse({ to: 'cancelled_by_restaurant', version: 2 }).success).toBe(
      false,
    );
  });
});
