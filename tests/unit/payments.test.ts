import { describe, expect, it } from 'vitest';
import { collectionMethodOf, needsReview } from '../../src/services/payment-collect.js';
import { collectionsOf, completeTaskBody } from '../../src/validators/delivery.validators.js';
import {
  adjustmentBody,
  markPaidBody,
  markPaidCollections,
  refundBody,
  summaryQuery,
} from '../../src/validators/payment.validators.js';

const cash = (amountOre: number) => ({ method: 'cash' as const, amountOre });
const card = (amountOre: number) => ({ method: 'terminal' as const, amountOre });

describe('payments · difference review (F17 §3)', () => {
  it('exact amounts and tips are fine; short payments are flagged', () => {
    expect(needsReview(0, [cash(100)])).toBe(false);
    expect(needsReview(500, [cash(100)])).toBe(false); // tip
    expect(needsReview(500, [card(100)])).toBe(false);
    expect(needsReview(-100, [card(100)])).toBe(true);
    expect(needsReview(-26, [cash(100)])).toBe(true);
  });

  it('cash rounding to 50 øre is not a difference worth a look', () => {
    expect(needsReview(-25, [cash(100)])).toBe(false);
    expect(needsReview(20, [cash(100)])).toBe(false);
    // Not when part of it was paid by card.
    expect(needsReview(-20, [cash(50), card(50)])).toBe(true);
  });

  it('one method or mixed', () => {
    expect(collectionMethodOf([cash(1)])).toBe('cash');
    expect(collectionMethodOf([card(1), card(2)])).toBe('terminal');
    expect(collectionMethodOf([cash(1), card(2)])).toBe('mixed');
  });
});

describe('payments · validators', () => {
  it('delivery completion: one method, or a split of 2–4 parts', () => {
    const single = completeTaskBody.parse({ method: 'cash', collectedAmountOre: 24500 });
    expect(collectionsOf(single)).toEqual([
      { method: 'cash', amountOre: 24500, terminalRef: undefined },
    ]);
    const split = completeTaskBody.parse({
      collections: [cash(10000), { method: 'terminal', amountOre: 14500, terminalRef: 'T-1' }],
      version: 3,
    });
    expect(collectionsOf(split)).toHaveLength(2);
    expect(
      collectionsOf(completeTaskBody.parse({ method: 'prepaid', collectedAmountOre: 0 })),
    ).toBe('prepaid');
    expect(completeTaskBody.safeParse({ collections: [cash(100)] }).success).toBe(false);
    expect(
      completeTaskBody.safeParse({ collections: [cash(1), cash(1), cash(1), cash(1), cash(1)] })
        .success,
    ).toBe(false);
    expect(completeTaskBody.safeParse({ collections: [cash(0), cash(1)] }).success).toBe(false);
  });

  it('counter payment: no prepaid, a split is the same shape', () => {
    expect(markPaidBody.safeParse({ method: 'prepaid', amountOre: 0 }).success).toBe(false);
    expect(
      markPaidCollections(markPaidBody.parse({ method: 'terminal', amountOre: 9900 })),
    ).toEqual([{ method: 'terminal', amountOre: 9900, terminalRef: undefined }]);
    expect(markPaidBody.safeParse({ collections: [cash(100), card(100)] }).success).toBe(true);
  });

  it('refunds need a reason; adjustments are signed and never 0', () => {
    expect(refundBody.safeParse({ amountOre: 100, reason: '' }).success).toBe(false);
    expect(refundBody.safeParse({ amountOre: 0, reason: 'Kold mad' }).success).toBe(false);
    expect(adjustmentBody.safeParse({ amountOre: -500, reason: 'Fejltælling' }).success).toBe(true);
    expect(adjustmentBody.safeParse({ amountOre: 0, reason: 'Fejltælling' }).success).toBe(false);
  });

  it('summary range: from ≤ to, at most 31 days', () => {
    expect(summaryQuery.safeParse({ from: '2026-12-01', to: '2026-12-31' }).success).toBe(true);
    expect(summaryQuery.safeParse({ from: '2026-12-01', to: '2027-01-01' }).success).toBe(false);
    expect(summaryQuery.safeParse({ from: '2026-12-06', to: '2026-12-05' }).success).toBe(false);
    expect(summaryQuery.safeParse({ from: '6/12' }).success).toBe(false);
  });
});
