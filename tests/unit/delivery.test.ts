import { describe, expect, it } from 'vitest';
import type { TaskRow } from '../../src/services/delivery.service.js';
import {
  completeTaskBody,
  driversQuery,
  failTaskBody,
  taskStepBody,
} from '../../src/validators/delivery.validators.js';
import { navigationLinks, taskView } from '../../src/views/delivery.view.js';

const HOUR = 3_600_000;

function row(status: string, finishedAgoMs = 0): TaskRow {
  const now = Date.now();
  const finished = new Date(now - finishedAgoMs);
  const active = ['assigned', 'accepted', 'picked_up', 'out_for_delivery'].includes(status);
  return {
    restaurantName: 'Pizza',
    assignment: {
      id: 'a1',
      restaurantId: 'r1',
      restaurantOrderId: 'o1',
      driverUserId: 'd1',
      status,
      version: 3,
      assignedAt: new Date(now - 2 * HOUR),
      acceptedAt: null,
      pickedUpAt: null,
      outForDeliveryAt: null,
      deliveredAt: status === 'delivered' ? finished : null,
      failedAt: null,
      failReason: null,
      unassignedAt: null,
      updatedAt: active ? new Date(now) : finished,
    },
    parts: {
      order: {
        id: 'o1',
        orderNumber: 'A-1',
        status: 'out_for_delivery',
        note: 'Ring på 2. sal',
        totalOre: 12900,
        estimatedReadyAt: null,
        estimatedDeliveryAt: null,
        scheduledFor: null,
        contact: { name: 'Mette', phone: '+4561234567' },
        address: {
          street: 'Vestergade',
          houseNo: '12',
          floor: '2',
          door: 'th',
          postcode: '5000',
          city: 'Odense C',
        },
        addressPoint: { lat: 55.3959, lng: 10.3883 },
      },
      items: [],
      payment: null,
    },
  } as unknown as TaskRow;
}

describe('delivery · task view privacy (D15)', () => {
  it('while active: full phone, full address, note and navigation', () => {
    const v = taskView(row('out_for_delivery'));
    expect(v.customer.phone).toBe('+4561234567');
    expect(v.address).toMatchObject({ houseNo: '12', floor: '2', door: 'th' });
    expect(v.order.note).toBe('Ring på 2. sal');
    expect(v.navigation?.google).toContain('55.3959,10.3883');
  });

  it('once finished: phone masked at once, no note or navigation, address kept for 24 h', () => {
    const v = taskView(row('delivered', HOUR));
    expect(v.customer.phone).toBe('+45 •• •• •• 67');
    expect(v.order.note).toBeNull();
    expect(v.navigation).toBeNull();
    expect(v.address).toMatchObject({ houseNo: '12' });
  });

  it('after 24 h only the street, postcode and city remain', () => {
    const v = taskView(row('delivered', 25 * HOUR));
    expect(v.address).toEqual({ street: 'Vestergade', postcode: '5000', city: 'Odense C' });
  });
});

describe('delivery · navigation links', () => {
  it('Google and Apple deep links; none without a point', () => {
    expect(navigationLinks({ lat: 55.1, lng: 10.2 })).toEqual({
      google: 'https://www.google.com/maps/dir/?api=1&destination=55.1,10.2',
      apple: 'https://maps.apple.com/?daddr=55.1,10.2',
    });
    expect(navigationLinks(null)).toBeNull();
  });
});

describe('delivery · validators', () => {
  it('completion: prepaid collects nothing; terminal ref optional; amounts are whole øre', () => {
    expect(completeTaskBody.safeParse({ method: 'prepaid', collectedAmountOre: 0 }).success).toBe(
      true,
    );
    expect(completeTaskBody.safeParse({ method: 'prepaid', collectedAmountOre: 5 }).success).toBe(
      false,
    );
    expect(completeTaskBody.safeParse({ method: 'cash', collectedAmountOre: 12.5 }).success).toBe(
      false,
    );
    expect(
      completeTaskBody.safeParse({ method: 'terminal', collectedAmountOre: 100, terminalRef: ' ' })
        .success,
    ).toBe(false);
  });

  it('failure: "other" needs a note', () => {
    expect(failTaskBody.safeParse({ reason: 'other' }).success).toBe(false);
    expect(failTaskBody.safeParse({ reason: 'other', note: 'Hund i haven' }).success).toBe(true);
    expect(failTaskBody.safeParse({ reason: 'no_answer' }).success).toBe(true);
  });

  it('steps accept an empty body; onShift parses from the query string', () => {
    expect(taskStepBody.parse(undefined)).toEqual({});
    expect(driversQuery.parse({ onShift: 'true' })).toEqual({ onShift: true });
    expect(driversQuery.parse({})).toEqual({ onShift: false });
  });
});
