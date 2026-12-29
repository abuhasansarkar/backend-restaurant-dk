import { z } from 'zod';
import {
  REPORT_GROUPINGS,
  REPORT_MAX_DAYS,
  TOP_ITEMS_DEFAULT,
  TOP_ITEMS_MAX,
} from '../config/reports.js';
import { addDays } from '../utils/time.js';

const date = z.iso.date();

type Range = { from?: string | undefined; to?: string | undefined };
const fromBeforeTo = (q: Range) => !q.from || !q.to || q.from <= q.to;
const withinMax = (q: Range) => !q.from || !q.to || addDays(q.from, REPORT_MAX_DAYS - 1) >= q.to;
const ORDER_MSG = { message: '`from` must not be after `to`', path: ['from'] };
const MAX_MSG = { message: `At most ${REPORT_MAX_DAYS} days`, path: ['to'] };

/** Business days (Copenhagen, 04:00 cut-off), inclusive. Default: the last 7 days up to today. */
const range = { from: date.optional(), to: date.optional() };

export const reportRangeQuery = z
  .object(range)
  .refine(fromBeforeTo, ORDER_MSG)
  .refine(withinMax, MAX_MSG);

export const reportSummaryQuery = z
  .object({ ...range, groupBy: z.enum(REPORT_GROUPINGS).default('day') })
  .refine(fromBeforeTo, ORDER_MSG)
  .refine(withinMax, MAX_MSG);

export const reportItemsQuery = z
  .object({
    ...range,
    limit: z.coerce.number().int().min(1).max(TOP_ITEMS_MAX).default(TOP_ITEMS_DEFAULT),
  })
  .refine(fromBeforeTo, ORDER_MSG)
  .refine(withinMax, MAX_MSG);

export const reportCsvQuery = z
  .object({ ...range, lang: z.enum(['da', 'en']).default('da') })
  .refine(fromBeforeTo, ORDER_MSG)
  .refine(withinMax, MAX_MSG);

/** A calendar month, YYYY-MM. */
export const statementPeriod = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Expected YYYY-MM');

export const statementParams = z.object({ restaurantId: z.uuid(), period: statementPeriod });

export const statementPdfQuery = z.object({ lang: z.enum(['da', 'en']).default('da') });

export type ReportRangeQuery = z.infer<typeof reportRangeQuery>;
export type ReportSummaryQuery = z.infer<typeof reportSummaryQuery>;
export type ReportItemsQuery = z.infer<typeof reportItemsQuery>;
export type ReportCsvQuery = z.infer<typeof reportCsvQuery>;
export type StatementPdfQuery = z.infer<typeof statementPdfQuery>;
