import { describe, expect, it } from 'vitest';
import type { MerchantStatement } from '../../src/models/reports.js';
import { MERCHANT_ROUTES } from '../../src/routes/merchant/merchant-route-table.js';
import {
  bucketOf,
  bucketsBetween,
  businessDateOf,
  businessRange,
  isClosedPeriod,
  lastClosedPeriod,
  monthRange,
  netOf,
  resolveRange,
  type CsvOrderRow,
  type StatementHeader,
} from '../../src/services/report.service.js';
import { renderPdf } from '../../src/utils/pdf.js';
import {
  reportItemsQuery,
  reportSummaryQuery,
  statementParams,
} from '../../src/validators/report.validators.js';
import {
  formatKr,
  ordersCsvHeader,
  ordersCsvLine,
  statementPdf,
} from '../../src/views/report.view.js';

describe('business day (04:00 cut-off, Copenhagen)', () => {
  it.each([
    ['2026-12-07T00:30:00Z', '2026-12-06'], // 01:30 CET: still the evening before
    ['2026-12-07T02:59:00Z', '2026-12-06'], // 03:59 CET
    ['2026-12-07T03:00:00Z', '2026-12-07'], // 04:00 CET: a new day
    ['2026-12-07T22:30:00Z', '2026-12-07'], // 23:30 CET
    ['2026-07-01T01:59:00Z', '2026-06-30'], // 03:59 CEST
    ['2026-07-01T02:00:00Z', '2026-07-01'], // 04:00 CEST
  ])('%s → %s', (instant, day) => {
    expect(businessDateOf(new Date(instant))).toBe(day);
  });

  it('a range runs from 04:00 to 04:00 local time, across DST changes', () => {
    expect(businessRange('2026-12-07', '2026-12-07')).toEqual({
      start: new Date('2026-12-07T03:00:00Z'),
      end: new Date('2026-12-08T03:00:00Z'),
    });
    // Spring forward (29 March): the day before is 23 hours long.
    const spring = businessRange('2026-03-28', '2026-03-28');
    expect(spring.start).toEqual(new Date('2026-03-28T03:00:00Z'));
    expect(spring.end).toEqual(new Date('2026-03-29T02:00:00Z'));
    // Fall back (25 October): the day before is 25 hours long.
    const autumn = businessRange('2026-10-24', '2026-10-24');
    expect(autumn.end.getTime() - autumn.start.getTime()).toBe(25 * 3600_000);
  });

  it('default range: the last 7 business days; from a day: up to today; too long fails', () => {
    const now = new Date('2026-12-07T01:00:00Z'); // 02:00 CET → business day 6 December
    expect(resolveRange({}, now)).toMatchObject({ from: '2026-11-30', to: '2026-12-06' });
    expect(resolveRange({ from: '2026-12-01' }, now)).toMatchObject({ to: '2026-12-06' });
    expect(resolveRange({ from: '2026-12-20' }, now)).toMatchObject({ to: '2026-12-20' });
    expect(resolveRange({ to: '2026-01-10' }, now)).toMatchObject({ from: '2026-01-04' });
    expect(() => resolveRange({ from: '2024-01-01', to: '2026-01-01' }, now)).toThrow(
      expect.objectContaining({ code: 'REPORT_RANGE_TOO_LONG' }),
    );
  });
});

describe('series buckets', () => {
  it('weeks start on Monday, months on the 1st', () => {
    expect(bucketOf('2026-12-09', 'week')).toBe('2026-12-07');
    expect(bucketOf('2026-12-07', 'week')).toBe('2026-12-07');
    expect(bucketOf('2026-12-06', 'week')).toBe('2026-11-30');
    expect(bucketOf('2026-12-31', 'month')).toBe('2026-12-01');
    expect(bucketOf('2026-12-31', 'day')).toBe('2026-12-31');
  });

  it('every bucket is listed, also empty ones and across the new year', () => {
    expect(bucketsBetween('2026-11-15', '2027-02-02', 'month')).toEqual([
      '2026-11-01',
      '2026-12-01',
      '2027-01-01',
      '2027-02-01',
    ]);
    expect(bucketsBetween('2026-12-06', '2026-12-15', 'week')).toEqual([
      '2026-11-30',
      '2026-12-07',
      '2026-12-14',
    ]);
    expect(bucketsBetween('2026-12-30', '2027-01-02', 'day')).toHaveLength(4);
  });
});

describe('statement periods', () => {
  it('months, closed once the last business day is over', () => {
    expect(monthRange('2026-02')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(monthRange('2028-02')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(monthRange('2026-12')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    // 1 December 03:00 CET is still business day 30 November.
    expect(isClosedPeriod('2026-11', new Date('2026-12-01T02:00:00Z'))).toBe(false);
    expect(isClosedPeriod('2026-11', new Date('2026-12-01T03:00:00Z'))).toBe(true);
    expect(isClosedPeriod('2026-12', new Date('2026-12-07T12:00:00Z'))).toBe(false);
    expect(lastClosedPeriod(new Date('2027-01-15T12:00:00Z'))).toBe('2026-12');
    expect(lastClosedPeriod(new Date('2026-12-01T02:00:00Z'))).toBe('2026-10');
  });

  it('net = gross − refunds − fees − commission', () => {
    expect(
      netOf({ grossOre: 22900, refundsOre: 1500, processingFeesOre: 0, commissionOre: 0 }),
    ).toBe(21400);
  });
});

describe('report queries', () => {
  it('validate ranges, groupings and periods', () => {
    expect(reportSummaryQuery.parse({}).groupBy).toBe('day');
    expect(reportSummaryQuery.safeParse({ groupBy: 'year' }).success).toBe(false);
    expect(reportSummaryQuery.safeParse({ from: '2026-02-01', to: '2026-01-01' }).success).toBe(
      false,
    );
    expect(reportSummaryQuery.safeParse({ from: '2025-01-01', to: '2026-01-01' }).success).toBe(
      true,
    ); // 366 days
    expect(reportSummaryQuery.safeParse({ from: '2025-01-01', to: '2026-01-02' }).success).toBe(
      false,
    );
    expect(reportItemsQuery.parse({ limit: '5' }).limit).toBe(5);
    expect(reportItemsQuery.safeParse({ limit: '500' }).success).toBe(false);
    const id = '0190a3c2-7e1b-7c55-9b1e-3f2a1d9c8e77';
    expect(statementParams.safeParse({ restaurantId: id, period: '2026-11' }).success).toBe(true);
    expect(statementParams.safeParse({ restaurantId: id, period: '2026-13' }).success).toBe(false);
    expect(statementParams.safeParse({ restaurantId: id, period: '2026-11.pdf' }).success).toBe(
      false,
    );
  });

  it('the PDF route is matched before the JSON one; exports and statements are owner-only', () => {
    const ids = MERCHANT_ROUTES.map((r) => r.id as string);
    expect(ids.indexOf('report.statementPdf')).toBeLessThan(ids.indexOf('report.statement'));
    const perm = (id: string) => MERCHANT_ROUTES.find((r) => r.id === id)!.permission;
    expect(perm('report.summary')).toBe('report.read');
    expect(perm('report.ordersCsv')).toBe('report.export');
    expect(perm('report.statement')).toBe('report.export');
  });
});

const row = (over: Partial<CsvOrderRow> = {}): CsvOrderRow => ({
  id: 'o1',
  createdAt: new Date('2026-12-07T00:30:00Z'),
  businessDate: '2026-12-06',
  orderNumber: 'DP-1042',
  fulfilment: 'delivery',
  status: 'completed',
  customerName: 'Mette Ærø',
  itemsOre: 10000,
  deliveryFeeOre: 2900,
  serviceFeeOre: 0,
  discountOre: 0,
  totalOre: 12900,
  vat: [{ rateBp: 2500, grossOre: 12900, vatOre: 2580 }],
  paymentMethod: 'pay_on_delivery',
  paymentStatus: 'paid',
  paidOre: 12900,
  refundedOre: 0,
  cancelReason: null,
  ...over,
});

describe('orders CSV', () => {
  it('Danish headers, local time, decimal comma, VAT per rate', () => {
    expect(ordersCsvHeader('da')).toMatch(/^Forretningsdag;Dato;Tid;Ordrenr\.;/);
    expect(ordersCsvHeader('en')).toMatch(/^Business day;Date;Time;/);
    const line = ordersCsvLine(row(), 'da');
    expect(line.endsWith('\r\n')).toBe(true);
    const cells = line.trimEnd().split(';');
    expect(cells.slice(0, 7)).toEqual([
      '2026-12-06',
      '2026-12-07',
      '01:30',
      'DP-1042',
      'Levering',
      'Gennemført',
      'Mette Ærø',
    ]);
    expect(cells.slice(7, 14)).toEqual([
      '100,00',
      '29,00',
      '0,00',
      '0,00',
      '129,00',
      '25,80',
      '25 %: 25,80',
    ]);
    expect(cells.slice(14, 17)).toEqual(['Betaling ved levering', 'Betalt', '129,00']);
    expect(ordersCsvLine(row(), 'en')).toContain(';completed;');
  });

  it('neutralises formulas and quotes separators in names', () => {
    const line = ordersCsvLine(row({ customerName: '=HYPERLINK("x");1' }), 'da');
    expect(line).toContain(`"'=HYPERLINK(""x"");1"`);
  });
});

describe('PDF', () => {
  it('is a valid PDF: header, objects at the xref offsets, Latin-1 text', () => {
    const pdf = renderPdf([{ texts: [{ x: 50, y: 50, text: 'Æblegrød (stor) \\ 12,50 kr.' }] }]);
    const latin = pdf.toString('latin1');
    expect(latin.startsWith('%PDF-1.4\n')).toBe(true);
    expect(latin.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(latin).toContain('(\xc6blegr\xf8d \\(stor\\) \\\\ 12,50 kr.) Tj');
    const startxref = Number(/startxref\n(\d+)/.exec(latin)![1]);
    expect(latin.slice(startxref, startxref + 4)).toBe('xref');
    const offsets = [...latin.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) =>
      Number(m[1]),
    );
    expect(offsets.length).toBeGreaterThan(4);
    offsets.forEach((o, i) => expect(latin.slice(o).startsWith(`${i + 1} 0 obj`)).toBe(true));
  });

  it('the statement shows legal name, CVR, zero commission, net and VAT', () => {
    const header = {
      restaurantName: 'Pizzeria Ærø',
      restaurantStreet: 'Vestergade 7',
      restaurantPostcode: '5000',
      restaurantCity: 'Odense C',
      restaurantCreatedAt: new Date('2026-01-01'),
      merchantId: 'm1',
      legalName: 'Pizzeria Ærø ApS',
      cvr: '12345678',
      merchantStreet: null,
      merchantPostcode: null,
      merchantCity: null,
    } satisfies StatementHeader;
    const statement = {
      id: 's1',
      restaurantId: 'r1',
      merchantId: 'm1',
      period: '2026-11',
      generatedAt: new Date('2026-12-01T03:05:00Z'),
      createdAt: new Date('2026-12-01T03:05:00Z'),
      figures: {
        from: '2026-11-01',
        to: '2026-11-30',
        orders: { total: 4, completed: 2, lost: 1, open: 1, lostOre: 10000, byStatus: {} },
        grossOre: 1234550,
        itemsOre: 1200000,
        deliveryFeesOre: 34550,
        serviceFeesOre: 0,
        discountsOre: 0,
        refundsOre: 1500,
        processingFeesOre: 0,
        commissionOre: 0,
        netOre: 1233050,
        averageOrderOre: 617275,
        vat: [{ rateBp: 2500, grossOre: 1234550, vatOre: 246910 }],
        payments: { cashOre: 0, terminalOre: 0, tipsOre: 0, uncollectedOre: 0, unpaidOre: 0 },
      },
    } satisfies MerchantStatement;
    const text = statementPdf({ header, statement }, 'da').toString('latin1');
    for (const s of [
      'M\xe5nedsopg\xf8relse 2026-11',
      'Pizzeria \xc6r\xf8 ApS',
      'CVR 12345678',
      'Kommission',
      '12.345,50',
      '12.330,50',
      '2.469,10',
      '25 %',
    ]) {
      expect(text).toContain(s);
    }
    expect(formatKr(-150)).toBe('-1,50');
    expect(formatKr(0)).toBe('0,00');
  });
});
