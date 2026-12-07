import { describe, expect, it } from 'vitest';
import { roleHasPermission } from '../../src/config/permissions.js';
import { customerPayload } from '../../src/jobs/handlers/order-events.handler.js';
import { ORDER_STATUSES, type OrderStatus } from '../../src/models/orders.js';
import {
  allowedTransition,
  CANCELLING_STATUSES,
  TERMINAL_STATUSES,
  type TransitionActor,
} from '../../src/services/order-state.js';
import {
  acceptOrderBody,
  merchantOrdersQuery,
  orderStatusBody,
  rejectOrderBody,
} from '../../src/validators/order.validators.js';

const ACTORS: TransitionActor[] = ['staff', 'customer', 'system', 'driver', 'admin'];
const FULFILMENTS = ['delivery', 'pickup'] as const;

/** The F14 §3 table, written out by hand: from, to, actor, only for this fulfilment. */
const ALLOWED: [OrderStatus, OrderStatus, TransitionActor, ('delivery' | 'pickup')?][] = [
  ['placed', 'accepted', 'staff'],
  ['placed', 'rejected', 'staff'],
  ['placed', 'cancelled_by_customer', 'customer'],
  ['placed', 'expired', 'system'],
  ['accepted', 'preparing', 'staff'],
  ['accepted', 'ready', 'staff'],
  ['accepted', 'cancelled_by_restaurant', 'staff'],
  ['preparing', 'ready', 'staff'],
  ['preparing', 'cancelled_by_restaurant', 'staff'],
  ['ready', 'picked_up', 'staff', 'pickup'],
  ['ready', 'out_for_delivery', 'driver', 'delivery'],
  ['out_for_delivery', 'delivered', 'driver'],
  ['out_for_delivery', 'delivery_failed', 'driver'],
  ['out_for_delivery', 'ready', 'system'], // the driver was removed (F16)
  ['delivery_failed', 'ready', 'staff'], // retry after a failed delivery (F16)
  ['picked_up', 'completed', 'system'],
  ['delivered', 'completed', 'system'],
  // Admins cancel anything unfinished, except an online order still waiting for its payment (F25).
  ...ORDER_STATUSES.filter((s) => !TERMINAL_STATUSES.includes(s) && s !== 'awaiting_payment').map(
    (s) => [s, 'cancelled_by_admin', 'admin'] as [OrderStatus, OrderStatus, TransitionActor],
  ),
];

const isAllowed = (
  from: OrderStatus,
  to: OrderStatus,
  actor: TransitionActor,
  fulfilment: 'delivery' | 'pickup',
) =>
  ALLOWED.some(
    ([f, t, a, only]) => f === from && t === to && a === actor && (!only || only === fulfilment),
  );

describe('order state machine: the full matrix', () => {
  let checked = 0;
  for (const from of ORDER_STATUSES) {
    it(`from ${from}`, () => {
      for (const to of ORDER_STATUSES) {
        for (const actor of ACTORS) {
          for (const fulfilment of FULFILMENTS) {
            const rule = allowedTransition(from, to, actor, fulfilment);
            expect(rule !== null, `${from} → ${to} by ${actor} (${fulfilment})`).toBe(
              isAllowed(from, to, actor, fulfilment),
            );
            checked++;
          }
        }
      }
    });
  }
  it('covers every combination', () => {
    expect(checked).toBe(ORDER_STATUSES.length ** 2 * ACTORS.length * FULFILMENTS.length);
  });

  it('nothing leaves a final state (except nothing)', () => {
    for (const from of TERMINAL_STATUSES) {
      for (const to of ORDER_STATUSES) {
        for (const actor of ACTORS) {
          expect(allowedTransition(from, to, actor, 'delivery')).toBeNull();
        }
      }
    }
  });

  it('reasons are required for rejecting and cancelling by staff, admins and failed deliveries', () => {
    expect(allowedTransition('placed', 'rejected', 'staff', 'pickup')?.reasonRequired).toBe(true);
    expect(
      allowedTransition('accepted', 'cancelled_by_restaurant', 'staff', 'pickup')?.reasonRequired,
    ).toBe(true);
    expect(
      allowedTransition('ready', 'cancelled_by_admin', 'admin', 'pickup')?.reasonRequired,
    ).toBe(true);
    expect(allowedTransition('placed', 'accepted', 'staff', 'pickup')?.reasonRequired).toBeFalsy();
  });

  it('every cancelling end is final', () => {
    for (const s of CANCELLING_STATUSES) expect(TERMINAL_STATUSES).toContain(s);
  });
});

describe('who may do which staff transition', () => {
  const can = (
    role: 'owner' | 'manager' | 'cashier' | 'kitchen' | 'driver',
    from: OrderStatus,
    to: OrderStatus,
    f: 'delivery' | 'pickup' = 'pickup',
  ) => {
    const rule = allowedTransition(from, to, 'staff', f);
    return !!rule && (!rule.permission || roleHasPermission(role, rule.permission));
  };
  it('kitchen accepts and cooks but does not reject, hand over or cancel', () => {
    expect(can('kitchen', 'placed', 'accepted')).toBe(true);
    expect(can('kitchen', 'accepted', 'preparing')).toBe(true);
    expect(can('kitchen', 'preparing', 'ready')).toBe(true);
    expect(can('kitchen', 'placed', 'rejected')).toBe(false);
    expect(can('kitchen', 'ready', 'picked_up')).toBe(false);
    expect(can('kitchen', 'accepted', 'cancelled_by_restaurant')).toBe(false);
  });
  it('cashier hands over; only managers and owners cancel accepted orders; drivers do none', () => {
    expect(can('cashier', 'ready', 'picked_up')).toBe(true);
    expect(can('cashier', 'accepted', 'cancelled_by_restaurant')).toBe(false);
    expect(can('manager', 'accepted', 'cancelled_by_restaurant')).toBe(true);
    expect(can('owner', 'preparing', 'cancelled_by_restaurant')).toBe(true);
    expect(can('driver', 'placed', 'accepted')).toBe(false);
  });
});

describe('customer event payload', () => {
  it('drops the internal note and anything not listed', () => {
    const p = customerPayload({
      orderId: 'o',
      checkoutId: 'c',
      orderNumber: 'DP-1001',
      status: 'rejected',
      version: 2,
      reason: 'too_busy',
      note: 'kunden er sur',
      totalOre: 100,
      restaurantId: 'r',
    });
    expect(p).not.toHaveProperty('note');
    expect(p).not.toHaveProperty('totalOre');
    expect(p).toMatchObject({ status: 'rejected', version: 2, reason: 'too_busy' });
  });
});

describe('order validators', () => {
  it('prep time 5–120 and a version are required to accept', () => {
    expect(acceptOrderBody.safeParse({ prepMinutes: 20, version: 1 }).success).toBe(true);
    expect(acceptOrderBody.safeParse({ prepMinutes: 4, version: 1 }).success).toBe(false);
    expect(acceptOrderBody.safeParse({ prepMinutes: 121, version: 1 }).success).toBe(false);
    expect(acceptOrderBody.safeParse({ prepMinutes: 20 }).success).toBe(false);
  });
  it('rejecting needs a known reason', () => {
    expect(rejectOrderBody.safeParse({ reason: 'too_busy', version: 1 }).success).toBe(true);
    expect(rejectOrderBody.safeParse({ reason: 'tired', version: 1 }).success).toBe(false);
  });
  it('the status endpoint only takes staff targets; cancelling needs a reason', () => {
    expect(orderStatusBody.safeParse({ to: 'ready', version: 3 }).success).toBe(true);
    expect(orderStatusBody.safeParse({ to: 'accepted', version: 3 }).success).toBe(false);
    expect(orderStatusBody.safeParse({ to: 'delivered', version: 3 }).success).toBe(false);
    expect(orderStatusBody.safeParse({ to: 'cancelled_by_restaurant', version: 3 }).success).toBe(
      false,
    );
    expect(
      orderStatusBody.safeParse({
        to: 'cancelled_by_restaurant',
        version: 3,
        reason: 'kitchen_problem',
      }).success,
    ).toBe(true);
  });
  it('list query: defaults to active; from must be before to; bad cursors refused', () => {
    expect(merchantOrdersQuery.parse({}).status).toBe('active');
    expect(
      merchantOrdersQuery.safeParse({ from: '2026-12-06T12:00:00Z', to: '2026-12-06T10:00:00Z' })
        .success,
    ).toBe(false);
    expect(merchantOrdersQuery.safeParse({ status: 'completed', cursor: 'xx' }).success).toBe(
      false,
    );
  });
});
