import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DAC7_FIRST_YEAR, DAC7_SMALL_SELLER } from '../../src/config/dac7.js';
import { adminHasPermission } from '../../src/config/permissions.js';
import { SETTINGS } from '../../src/config/settings.js';
import {
  checkDac7Year,
  dac7Options,
  dac7YearRange,
  missingFieldsOf,
  parseBank,
  smallSeller,
  type Dac7Figures,
  type Dac7Plan,
  type Dac7Seller,
} from '../../src/services/dac7.service.js';
import { encrypt } from '../../src/utils/crypto.js';
import { parseCsv } from '../../src/utils/csv.js';
import { dac7ExportQuery } from '../../src/validators/admin.validators.js';
import { DAC7_COLUMNS, dac7Header, dac7Line } from '../../src/views/dac7.view.js';

const fig = (grossOre: number, refundsOre = 0, activities = 1): Dac7Figures => ({
  grossOre,
  refundsOre,
  netOre: grossOre - refundsOre,
  activities,
  feesOre: 0,
});

describe('DAC7 · periods', () => {
  it('the year is 1 Jan 00:00 to 1 Jan 00:00 Copenhagen time (CET, UTC+1)', () => {
    expect(dac7YearRange(2025)).toEqual({
      start: new Date('2024-12-31T23:00:00Z'),
      end: new Date('2025-12-31T23:00:00Z'),
    });
  });

  it('the current year needs an override; a future year never passes', () => {
    const now = new Date('2026-12-07T12:00:00Z');
    expect(() => checkDac7Year(2025, false, now)).not.toThrow();
    expect(() => checkDac7Year(2026, false, now)).toThrow(
      expect.objectContaining({ code: 'DAC7_PERIOD_INCOMPLETE', status: 422 }),
    );
    expect(() => checkDac7Year(2026, true, now)).not.toThrow();
    expect(() => checkDac7Year(2027, true, now)).toThrow(
      expect.objectContaining({ code: 'DAC7_PERIOD_INCOMPLETE' }),
    );
    // New Year's Eve 23:30 UTC is already 1 January in Copenhagen: last year is complete.
    expect(() => checkDac7Year(2026, false, new Date('2026-12-31T23:30:00Z'))).not.toThrow();
  });
});

describe('DAC7 · settings and permission', () => {
  it('the open legal choices are app settings with documented defaults', () => {
    expect(dac7Options({})).toEqual({
      considerationBasis: 'all',
      periodDate: 'completed_at',
      exclusions: 'none',
    });
    expect(
      dac7Options({ 'dac7.consideration_basis': 1, 'dac7.period_date': 1, 'dac7.exclusions': 1 }),
    ).toEqual({
      considerationBasis: 'online_only',
      periodDate: 'placed_at',
      exclusions: 'flag_small_sellers',
    });
    for (const key of ['dac7.consideration_basis', 'dac7.period_date', 'dac7.exclusions']) {
      expect(SETTINGS[key as keyof typeof SETTINGS]).toMatchObject({ default: 0, min: 0, max: 1 });
    }
  });

  it('only super admins may export', () => {
    expect(adminHasPermission('super', 'admin.export.dac7')).toBe(true);
    expect(adminHasPermission('support', 'admin.export.dac7')).toBe(false);
    expect(adminHasPermission('sales', 'admin.export.dac7')).toBe(false);
  });

  it('the query: a year from the platform start, an override with a reason, nothing else', () => {
    expect(dac7ExportQuery.parse({ year: '2025' })).toEqual({ year: 2025, override: false });
    expect(dac7ExportQuery.safeParse({ year: String(DAC7_FIRST_YEAR - 1) }).success).toBe(false);
    expect(dac7ExportQuery.safeParse({ year: '2025', override: 'true' }).success).toBe(false);
    expect(
      dac7ExportQuery.safeParse({ year: '2025', override: 'true', reason: 'too short' }).success,
    ).toBe(false);
    expect(
      dac7ExportQuery.parse({ year: '2026', override: 'true', reason: 'Preview for the auditor' }),
    ).toEqual({ year: 2026, override: true, reason: 'Preview for the auditor' });
    expect(dac7ExportQuery.safeParse({ year: '2025', format: 'xml' }).success).toBe(false);
  });
});

describe('DAC7 · sellers', () => {
  it('lists identity gaps instead of failing', () => {
    expect(
      missingFieldsOf({
        address: { street: 'Algade 1', postcode: '5000', city: 'Odense C' },
        bank: { regNo: '1234', accountNo: '0012345678' },
      }),
    ).toEqual([]);
    expect(
      missingFieldsOf({ address: { street: null, postcode: '5000', city: null }, bank: null }),
    ).toEqual(['addressStreet', 'addressCity', 'bankAccount']);
  });

  it('decrypts "regNo accountNo"; unreadable or missing counts as missing', () => {
    const key = randomBytes(32);
    expect(parseBank(key, encrypt(key, '1234 0012345678'))).toEqual({
      regNo: '1234',
      accountNo: '0012345678',
    });
    expect(parseBank(key, null)).toBeNull();
    expect(parseBank(key, encrypt(randomBytes(32), '1234 0012345678'))).toBeNull();
    expect(parseBank(key, encrypt(key, '1234'))).toBeNull();
  });

  it('small sellers: fewer than 30 activities and under EUR 2,000', () => {
    const max = DAC7_SMALL_SELLER.maxConsiderationOre;
    expect(smallSeller(fig(max - 1, 0, 29))).toBe(true);
    expect(smallSeller(fig(max - 1, 0, 30))).toBe(false);
    expect(smallSeller(fig(max, 0, 1))).toBe(false);
  });
});

describe('DAC7 · the CSV', () => {
  const plan: Dac7Plan = {
    year: 2025,
    ...dac7YearRange(2025),
    options: { considerationBasis: 'all', periodDate: 'completed_at', exclusions: 'none' },
    override: false,
    reason: null,
    sellerCount: 1,
    generatedAt: new Date('2026-01-15T09:00:00Z'),
  };
  const seller: Dac7Seller = {
    merchantId: '0190f3a2-0000-7000-8000-000000000001',
    legalName: '=1+1 "Pizza; og Grill" ApS',
    cvr: '12345678',
    status: 'verified',
    address: { street: 'Algade 1', postcode: '5000', city: 'Odense C' },
    bank: { regNo: '1234', accountNo: '0012345678' },
    restaurants: [
      { id: 'r1', name: 'Pizza' },
      { id: 'r2', name: 'Grill' },
    ],
    year: fig(68_000, 4_000, 4),
    quarters: [fig(20_000), fig(10_000), fig(8_000), fig(30_000, 4_000)],
    byMethod: {
      cod_cash: { grossOre: 15_000, refundsOre: 4_000 },
      cod_terminal: { grossOre: 23_000, refundsOre: 0 },
      online: { grossOre: 30_000, refundsOre: 0 },
    },
    missingFields: [],
    excludedReason: null,
  };

  it('a header block with the period and the open choices, then the columns', () => {
    const rows = parseCsv(dac7Header(plan));
    expect(rows[0]).toEqual(['format', 'restaurant-dk-dac7/1']);
    expect(Object.fromEntries(rows.slice(0, -1).map((r) => [r[0], r[1]]))).toMatchObject({
      reportingYear: '2025',
      periodStartUtc: '2024-12-31T23:00:00.000Z',
      'dac7.consideration_basis': 'all',
      'dac7.period_date': 'completed_at',
      'dac7.exclusions': 'none',
      override: 'no',
    });
    expect(rows.at(-1)).toEqual([...DAC7_COLUMNS]);
  });

  it('one line per seller, as many cells as columns, formulas neutralised, fees 0', () => {
    const line = dac7Line(seller);
    expect(line.endsWith('\r\n')).toBe(true);
    const [cells] = parseCsv(line);
    expect(cells).toHaveLength(DAC7_COLUMNS.length);
    const row = Object.fromEntries(DAC7_COLUMNS.map((c, i) => [c, cells![i]]));
    expect(row).toMatchObject({
      legalName: `'=1+1 "Pizza; og Grill" ApS`,
      tin: '12345678',
      tinCountry: 'DK',
      businessRegistrationNumber: '12345678',
      vatNumber: '',
      bankRegNo: '1234',
      restaurants: 'r1:Pizza | r2:Grill',
      year_gross: '680,00',
      year_refunds: '40,00',
      year_net: '640,00',
      year_activities: '4',
      year_fees: '0,00',
      q4_net: '260,00',
      cod_terminal_gross: '230,00',
      missingFields: '',
      excludedReason: '',
    });
    for (const c of DAC7_COLUMNS.filter((c) => c.endsWith('_fees'))) expect(row[c]).toBe('0,00');
  });
});
