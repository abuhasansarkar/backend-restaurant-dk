import { z } from 'zod';
import { CSV_MAX_ROWS, REPORT_MAX_DAYS } from '../../config/reports.js';
import * as ov from '../../validators/order.validators.js';
import * as rv from '../../validators/report.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, route, tenantErrors } from './merchant.docs.js';

// ---------- Schemas (F20) ----------

const ore = z.number().int();
const rate = z.number().nullable().openapi({ description: '0–1, null without data' });
const range = { from: z.iso.date(), to: z.iso.date() };

const VatTotalSchema = z.object({ rateBp: z.number().int(), grossOre: ore, vatOre: ore });

const FiguresSchema = registry.register(
  'ReportFigures',
  z
    .object({
      ...range,
      orders: z.object({
        total: z.number().int(),
        completed: z.number().int(),
        lost: z.number().int().openapi({ description: 'Rejected, expired or cancelled' }),
        open: z.number().int().openapi({ description: 'Not finished yet' }),
        lostOre: ore,
        byStatus: z.record(z.string(), z.number().int()),
      }),
      grossOre: ore.openapi({ description: 'Completed orders: what customers paid, incl. VAT' }),
      itemsOre: ore,
      deliveryFeesOre: ore,
      serviceFeesOre: ore,
      discountsOre: ore,
      refundsOre: ore.openapi({ description: 'Refunds recorded in the range (offline, F17)' }),
      processingFeesOre: ore.openapi({ description: 'Always 0 (cash on delivery)' }),
      commissionOre: ore.openapi({ description: 'Always 0 (zero commission)' }),
      netOre: ore.openapi({ description: 'gross − refunds − processing fees − commission' }),
      averageOrderOre: ore,
      vat: z.array(VatTotalSchema).openapi({ description: 'Completed orders, per VAT rate' }),
      payments: z.object({
        cashOre: ore,
        terminalOre: ore,
        tipsOre: ore,
        uncollectedOre: ore,
        unpaidOre: ore,
      }),
    })
    .openapi({
      description:
        'Business days: the Copenhagen date of placement with a 04:00 cut-off (an order at 01:30 belongs to the day before).',
    }),
);

const SummarySchema = FiguresSchema.extend({
  groupBy: z.enum(['day', 'week', 'month']),
  series: z.array(
    z.object({
      bucket: z.iso.date().openapi({ description: 'First day of the day, ISO week or month' }),
      orders: z.number().int(),
      completed: z.number().int(),
      grossOre: ore,
    }),
  ),
});

const ItemsSchema = z.object({
  ...range,
  totalQty: z.number().int(),
  totalRevenueOre: ore,
  items: z.array(
    z.object({
      itemId: z.uuid(),
      kind: z
        .enum(['item', 'combo'])
        .openapi({ description: 'F28: combos list their combo id as itemId' }),
      name: z.string(),
      nameEn: z.string().nullable(),
      qty: z.number().int(),
      revenueOre: ore,
      orders: z.number().int(),
      share: rate,
    }),
  ),
});

const FulfilmentSchema = z.object({
  ...range,
  fulfilment: z.array(
    z.object({
      fulfilment: z.enum(['delivery', 'pickup']),
      orders: z.number().int(),
      completed: z.number().int(),
      lost: z.number().int(),
      grossOre: ore,
      averageOrderOre: ore,
      averagePrepMinutes: z.number().nullable().openapi({ description: 'Accepted → ready' }),
      readyOnTimeRate: rate,
      deliveredOnTimeRate: rate,
      averageMinutesToDoor: z.number().nullable().openapi({ description: 'Placed → delivered' }),
    }),
  ),
});

const CancellationsSchema = z.object({
  ...range,
  orders: z.number().int(),
  lost: z.number().int(),
  lostRate: rate,
  lostOre: ore,
  byStatus: z.record(z.string(), z.number().int()),
  byReason: z.array(
    z.object({
      status: z.string(),
      reason: z.string().nullable(),
      count: z.number().int(),
      lostOre: ore,
    }),
  ),
  recent: z.array(
    z.object({
      id: z.uuid(),
      orderNumber: z.string(),
      status: z.string(),
      reason: z.string().nullable(),
      totalOre: ore,
      createdAt: z.iso.datetime(),
      closedAt: z.iso.datetime().nullable(),
    }),
  ),
});

const DriversSchema = z.object({
  ...range,
  drivers: z.array(
    z.object({
      driverUserId: z.uuid(),
      name: z.string().nullable(),
      assignments: z.number().int(),
      delivered: z.number().int(),
      failed: z.number().int(),
      unassigned: z.number().int(),
      successRate: rate,
      averageDriveMinutes: z.number().nullable().openapi({ description: 'On the way → delivered' }),
      averageAssignToDoorMinutes: z.number().nullable(),
    }),
  ),
});

const StatementSchema = registry.register(
  'MerchantStatement',
  FiguresSchema.extend({
    period: z.string().openapi({ example: '2026-11' }),
    generatedAt: z.iso.datetime(),
    merchant: z.object({ legalName: z.string(), cvr: z.string(), address: z.string().nullable() }),
    restaurant: z.object({ name: z.string(), address: z.string().nullable() }),
  }),
);

const StatementListSchema = z.object({
  items: z.array(
    z.object({
      period: z.string(),
      ...range,
      generated: z.boolean(),
      generatedAt: z.iso.datetime().nullable(),
      orders: z.number().int().nullable(),
      grossOre: ore.nullable(),
      netOre: ore.nullable(),
    }),
  ),
});

// ---------- Paths ----------

const errors = {
  400: problemResponse('VALIDATION_FAILED, REPORT_RANGE_TOO_LONG'),
  404: problemResponse('NOT_FOUND'),
  ...tenantErrors,
};
const RANGE_NOTE = `Business days \`from\`..\`to\` (inclusive, at most ${REPORT_MAX_DAYS}); default the last 7 days up to today. Sales count completed orders.`;

const doc = (
  id: Parameters<typeof route>[0],
  summary: string,
  request: Record<string, unknown>,
  responses: Record<number, unknown>,
  description: string,
) =>
  registry.registerPath({
    ...route(id),
    tags: ['Reports'],
    summary,
    description,
    request,
    responses: { ...responses, ...errors },
  } as Parameters<typeof registry.registerPath>[0]);

const params = ov.restaurantOrdersParams;
const file = (type: string) => ({
  content: { [type]: { schema: z.string().openapi({ format: 'binary' }) } },
});

doc(
  'report.summary',
  'Sales summary with a day, week or month series',
  { params, query: rv.reportSummaryQuery },
  { 200: { description: 'Summary', ...json(SummarySchema) } },
  `${RANGE_NOTE} Refunds count on the day they were recorded. Every bucket is listed, also empty ones.`,
);
doc(
  'report.items',
  'Best-selling items',
  { params, query: rv.reportItemsQuery },
  { 200: { description: 'Items by revenue', ...json(ItemsSchema) } },
  `${RANGE_NOTE} Line totals incl. VAT, before order discounts; the newest name of each item.`,
);
const overviewFigures = {
  orders: z.number().int(),
  completed: z.number().int(),
  lost: z.number().int(),
  grossOre: z.number().int(),
  refundsOre: z.number().int(),
  netOre: z.number().int(),
  averageOrderOre: z.number().int(),
  previousGrossOre: z
    .number()
    .int()
    .openapi({ description: 'The same number of days just before' }),
};
doc(
  'report.overview',
  'All my restaurants together (F41)',
  { query: rv.reportRangeQuery },
  {
    200: {
      description: 'Totals, per restaurant and per day',
      ...json(
        registry.register(
          'ReportOverview',
          z.object({
            from: z.iso.date(),
            to: z.iso.date(),
            previous: z.object({ from: z.iso.date(), to: z.iso.date() }),
            totals: z.object(overviewFigures),
            restaurants: z.array(
              z.object({
                id: z.uuid(),
                name: z.string(),
                status: z.string(),
                ...overviewFigures,
              }),
            ),
            series: z.array(
              z.object({
                day: z.iso.date(),
                completed: z.number().int(),
                grossOre: z.number().int(),
              }),
            ),
          }),
        ),
      ),
    },
  },
  `${RANGE_NOTE} The restaurants whose reports you may read, best sales first.`,
);
doc(
  'report.fulfilment',
  'Delivery vs pickup: volume, prep time, punctuality',
  { params, query: rv.reportRangeQuery },
  { 200: { description: 'Per fulfilment', ...json(FulfilmentSchema) } },
  `${RANGE_NOTE} On time: ready by the promised time; delivered by the promised delivery time.`,
);
doc(
  'report.cancellations',
  'Rejected, expired and cancelled orders with reasons',
  { params, query: rv.reportRangeQuery },
  { 200: { description: 'Cancellations', ...json(CancellationsSchema) } },
  `${RANGE_NOTE} \`recent\`: the newest 50.`,
);
doc(
  'report.drivers',
  'Driver performance',
  { params, query: rv.reportRangeQuery },
  { 200: { description: 'Per driver', ...json(DriversSchema) } },
  `${RANGE_NOTE} Assignments of the orders placed in the range.`,
);
doc(
  'report.ordersCsv',
  'All orders as CSV (owner)',
  { params, query: rv.reportCsvQuery },
  {
    200: { description: 'CSV file, streamed', ...file('text/csv') },
    422: problemResponse('EXPORT_TOO_LARGE'),
  },
  `${RANGE_NOTE} Danish spreadsheet format (\`;\`, decimal comma, UTF-8 BOM, Copenhagen times), Danish headers unless \`lang=en\`. Customer names but no phone numbers or addresses. At most ${CSV_MAX_ROWS} orders: above that 422, choose a shorter range.`,
);
doc(
  'report.statements',
  'Monthly statements (owner)',
  { params },
  { 200: { description: 'Closed months, newest first', ...json(StatementListSchema) } },
  'Closed months since the restaurant joined (at most 24). Figures appear once a statement was made (the worker makes last month’s on the 1st, or opening one makes it).',
);
doc(
  'report.statement',
  'A month’s statement (owner)',
  { params: rv.statementParams },
  {
    200: { description: 'Statement', ...json(StatementSchema) },
    409: problemResponse('STATEMENT_PERIOD_OPEN'),
  },
  'Made the first time it is asked for (or by the worker) and then frozen: later refunds land in later months. The current month → 409.',
);
doc(
  'report.statementPdf',
  'A month’s statement as PDF (owner)',
  { params: rv.statementParams, query: rv.statementPdfQuery },
  {
    200: { description: 'One-page A4 PDF', ...file('application/pdf') },
    409: problemResponse('STATEMENT_PERIOD_OPEN'),
  },
  'The same figures as the JSON statement: legal name, CVR, gross, fees (0), commission (0,00 kr.), net and the VAT breakdown. Danish unless `lang=en`.',
);
