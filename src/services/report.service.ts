import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  CANCELLATION_LIST_MAX,
  CSV_MAX_ROWS,
  CSV_PAGE_ROWS,
  DAY_CUTOFF_MINUTES,
  LOST_STATUSES,
  REPORT_MAX_DAYS,
  STATEMENT_LIST_MONTHS,
  type ReportGrouping,
} from '../config/reports.js';
import { merchants, restaurants } from '../models/merchants.js';
import {
  merchantStatements,
  type MerchantStatement,
  type StatementFigures,
  type VatTotal,
} from '../models/reports.js';
import { AppError, Errors } from '../utils/errors.js';
import { addDays, copenhagenToUtc, isoWeekdayOf, toCopenhagenParts } from '../utils/time.js';
import type {
  ReportCsvQuery,
  ReportItemsQuery,
  ReportRangeQuery,
  ReportSummaryQuery,
} from '../validators/report.validators.js';

/*
 * Merchant reports (F20). Everything is counted per business day: the Copenhagen date of the
 * order's placement with a 04:00 cut-off, so a late-night shift stays in one day. Sales are the
 * completed orders (gross = what the customer paid incl. VAT); refunds count on the day they were
 * recorded. Statements freeze a closed month's figures the first time they are made.
 */

export const ReportErrors = {
  exportTooLarge: (rows: number) =>
    new AppError(
      'EXPORT_TOO_LARGE',
      422,
      `The export has more than ${CSV_MAX_ROWS} orders; choose a shorter range`,
      { rows, max: CSV_MAX_ROWS },
    ),
  periodOpen: (period: string) =>
    new AppError('STATEMENT_PERIOD_OPEN', 409, 'The month is not over yet', { period }),
  rangeTooLong: () =>
    new AppError('REPORT_RANGE_TOO_LONG', 400, `At most ${REPORT_MAX_DAYS} days`, {
      max: REPORT_MAX_DAYS,
    }),
};

// ---------- business days (pure) ----------

/** The business day an instant belongs to: before 04:00 it is still the previous day. */
export function businessDateOf(instant: Date): string {
  const p = toCopenhagenParts(instant);
  return p.hour * 60 + p.minute < DAY_CUTOFF_MINUTES ? addDays(p.date, -1) : p.date;
}

/** [start, end) in UTC of business days `from`..`to` (inclusive), DST-aware. */
export function businessRange(from: string, to: string) {
  return {
    start: copenhagenToUtc(from, DAY_CUTOFF_MINUTES),
    end: copenhagenToUtc(addDays(to, 1), DAY_CUTOFF_MINUTES),
  };
}

/** The requested days; by default the last 7 business days up to today. */
export function resolveRange(query: { from?: string; to?: string }, now = new Date()) {
  const today = businessDateOf(now);
  let to = query.to ?? today;
  if (!query.to && query.from) {
    // From a day: up to today, at most the longest range, never before the start.
    const longest = addDays(query.from, REPORT_MAX_DAYS - 1);
    to = longest < today ? longest : today;
    if (to < query.from) to = query.from;
  }
  const from = query.from ?? addDays(to, -6);
  if (addDays(from, REPORT_MAX_DAYS - 1) < to) throw ReportErrors.rangeTooLong();
  return { from, to, ...businessRange(from, to) };
}

/** The first day of the bucket a business day falls in (weeks start on Monday, ISO). */
export function bucketOf(date: string, groupBy: ReportGrouping): string {
  if (groupBy === 'week') return addDays(date, 1 - isoWeekdayOf(date));
  if (groupBy === 'month') return `${date.slice(0, 7)}-01`;
  return date;
}

/** Every bucket from `from` to `to`, so days without orders show as 0. */
export function bucketsBetween(from: string, to: string, groupBy: ReportGrouping): string[] {
  const out: string[] = [];
  let cur = bucketOf(from, groupBy);
  while (cur <= to) {
    out.push(cur);
    cur =
      groupBy === 'day'
        ? addDays(cur, 1)
        : groupBy === 'week'
          ? addDays(cur, 7)
          : nextMonth(cur.slice(0, 7)) + '-01';
  }
  return out;
}

function nextMonth(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

function previousMonth(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

/** First and last business day of a month. */
export function monthRange(period: string) {
  return { from: `${period}-01`, to: addDays(`${nextMonth(period)}-01`, -1) };
}

/** A month is closed once its last business day is over (after 04:00 on the 1st). */
export function isClosedPeriod(period: string, now = new Date()) {
  return businessDateOf(now) > monthRange(period).to;
}

/** The newest closed month. */
export function lastClosedPeriod(now = new Date()) {
  return previousMonth(businessDateOf(now).slice(0, 7));
}

/** Net to the restaurant: gross − refunds − processing fees − commission (both 0 here, D1). */
export function netOf(
  f: Pick<StatementFigures, 'grossOre' | 'refundsOre' | 'processingFeesOre' | 'commissionOre'>,
) {
  return f.grossOre - f.refundsOre - f.processingFeesOre - f.commissionOre;
}

// ---------- SQL ----------

/** The business day of an order, as YYYY-MM-DD text (the driver would turn a date into local midnight). */
const BUSINESS_DAY = sql.raw(
  `to_char(((o.created_at at time zone 'Europe/Copenhagen') - interval '${DAY_CUTOFF_MINUTES} minutes')::date, 'YYYY-MM-DD')`,
);

function ordersIn(restaurantId: string | string[], start: Date, end: Date): SQL {
  const ids = [restaurantId].flat().map((id) => sql`${id}::uuid`);
  // F25: online orders never paid were never the restaurant's.
  return sql`o.restaurant_id in (${sql.join(ids, sql`, `)})
    and o.created_at >= ${start.toISOString()}::timestamptz
    and o.created_at < ${end.toISOString()}::timestamptz
    and o.status not in ('awaiting_payment', 'payment_expired')`;
}

const LOST = sql.raw(LOST_STATUSES.map((s) => `'${s}'`).join(', '));
const n = (v: unknown) => Number(v ?? 0);
const minutes = (seconds: unknown) =>
  seconds === null || seconds === undefined ? null : Math.round((Number(seconds) / 60) * 10) / 10;
const ratio = (part: number, whole: number) =>
  whole ? Math.round((part / whole) * 1000) / 1000 : null;

export interface CsvOrderRow {
  id: string;
  createdAt: Date;
  businessDate: string;
  orderNumber: string;
  fulfilment: string;
  status: string;
  customerName: string | null;
  itemsOre: number;
  deliveryFeeOre: number;
  serviceFeeOre: number;
  discountOre: number;
  totalOre: number;
  vat: VatTotal[];
  paymentMethod: string | null;
  paymentStatus: string | null;
  paidOre: number;
  refundedOre: number;
  cancelReason: string | null;
}

export function createReportService({ db }: { db: Db }) {
  async function figures(
    restaurantId: string,
    from: string,
    to: string,
  ): Promise<StatementFigures> {
    const { start, end } = businessRange(from, to);
    const inRange = ordersIn(restaurantId, start, end);
    const [byStatus, vat, refunds, paid] = await Promise.all([
      db.execute<Record<string, unknown> & { status: string }>(sql`
        select o.status, count(*)::int as n,
               coalesce(sum(o.total_ore), 0)::bigint as total,
               coalesce(sum(o.items_subtotal_ore), 0)::bigint as items,
               coalesce(sum(o.delivery_fee_ore), 0)::bigint as delivery,
               coalesce(sum(o.service_fee_ore), 0)::bigint as service,
               coalesce(sum(o.discount_ore), 0)::bigint as discount,
               coalesce(sum(o.marketplace_commission_ore), 0)::bigint as commission
        from restaurant_orders o
        where ${inRange}
        group by o.status`),
      db.execute<{ rate: number; gross: string; vat: string }>(sql`
        select (v->>'rateBp')::int as rate,
               coalesce(sum((v->>'grossOre')::bigint), 0)::bigint as gross,
               coalesce(sum((v->>'vatOre')::bigint), 0)::bigint as vat
        from restaurant_orders o, jsonb_array_elements(o.vat_breakdown) v
        where ${inRange} and o.status = 'completed'
        group by 1 order by 1 desc`),
      db.execute<{ total: string }>(sql`
        select coalesce(sum(r.amount_ore), 0)::bigint as total
        from refunds r
        where r.restaurant_id = ${restaurantId}
          and r.created_at >= ${start.toISOString()}::timestamptz
          and r.created_at < ${end.toISOString()}::timestamptz`),
      db.execute<Record<string, unknown>>(sql`
        select
          coalesce(sum((select coalesce(sum(t.amount_ore), 0) from payment_transactions t
            where t.payment_id = p.id and t.type = 'cash_collection'))
            filter (where o.status = 'completed'), 0)::bigint as cash,
          coalesce(sum((select coalesce(sum(t.amount_ore), 0) from payment_transactions t
            where t.payment_id = p.id and t.type = 'terminal_collection'))
            filter (where o.status = 'completed'), 0)::bigint as terminal,
          coalesce(sum(greatest(coalesce(p.collection_difference_ore, 0), 0))
            filter (where o.status = 'completed'), 0)::bigint as tips,
          coalesce(sum(p.amount_due_ore) filter (where p.status = 'uncollected'), 0)::bigint as uncollected,
          coalesce(sum(p.amount_due_ore - p.amount_paid_ore)
            filter (where o.status = 'completed' and p.status in ('unpaid', 'pending')), 0)::bigint as unpaid
        from payments p join restaurant_orders o on o.id = p.restaurant_order_id
        where ${inRange}`),
    ]);

    const out: StatementFigures = {
      from,
      to,
      orders: { total: 0, completed: 0, lost: 0, open: 0, lostOre: 0, byStatus: {} },
      grossOre: 0,
      itemsOre: 0,
      deliveryFeesOre: 0,
      serviceFeesOre: 0,
      discountsOre: 0,
      refundsOre: n(refunds.rows[0]?.total),
      processingFeesOre: 0,
      commissionOre: 0,
      netOre: 0,
      averageOrderOre: 0,
      vat: vat.rows.map((r) => ({ rateBp: n(r.rate), grossOre: n(r.gross), vatOre: n(r.vat) })),
      payments: { cashOre: 0, terminalOre: 0, tipsOre: 0, uncollectedOre: 0, unpaidOre: 0 },
    };
    for (const r of byStatus.rows) {
      const count = n(r.n);
      out.orders.total += count;
      out.orders.byStatus[r.status] = count;
      if (r.status === 'completed') {
        out.orders.completed = count;
        out.grossOre = n(r.total);
        out.itemsOre = n(r.items);
        out.deliveryFeesOre = n(r.delivery);
        out.serviceFeesOre = n(r.service);
        out.discountsOre = n(r.discount);
        out.commissionOre = n(r.commission);
      } else if ((LOST_STATUSES as readonly string[]).includes(r.status)) {
        out.orders.lost += count;
        out.orders.lostOre += n(r.total);
      } else {
        out.orders.open += count;
      }
    }
    out.netOre = netOf(out);
    out.averageOrderOre = out.orders.completed
      ? Math.round(out.grossOre / out.orders.completed)
      : 0;
    const p = paid.rows[0] ?? {};
    out.payments = {
      cashOre: n(p.cash),
      terminalOre: n(p.terminal),
      tipsOre: n(p.tips),
      uncollectedOre: n(p.uncollected),
      unpaidOre: n(p.unpaid),
    };
    return out;
  }

  async function restaurantHeader(restaurantId: string) {
    const [row] = await db
      .select({
        restaurantName: restaurants.name,
        restaurantStreet: restaurants.addressStreet,
        restaurantPostcode: restaurants.addressPostcode,
        restaurantCity: restaurants.addressCity,
        restaurantCreatedAt: restaurants.createdAt,
        merchantId: merchants.id,
        legalName: merchants.legalName,
        cvr: merchants.cvr,
        merchantStreet: merchants.addressStreet,
        merchantPostcode: merchants.addressPostcode,
        merchantCity: merchants.addressCity,
      })
      .from(restaurants)
      .innerJoin(merchants, eq(merchants.id, restaurants.merchantId))
      .where(eq(restaurants.id, restaurantId))
      .limit(1);
    if (!row) throw Errors.notFound('Restaurant');
    return row;
  }

  /** A closed month's statement: the stored one, else made now and stored (once). */
  async function statement(restaurantId: string, period: string, now = new Date()) {
    const header = await restaurantHeader(restaurantId);
    const [stored] = await db
      .select()
      .from(merchantStatements)
      .where(
        and(
          eq(merchantStatements.restaurantId, restaurantId),
          eq(merchantStatements.period, period),
        ),
      )
      .limit(1);
    if (stored) return { header, statement: stored };
    if (!isClosedPeriod(period, now)) throw ReportErrors.periodOpen(period);
    if (period < businessDateOf(header.restaurantCreatedAt).slice(0, 7)) {
      throw Errors.notFound('Statement');
    }
    return { header, statement: await generate(restaurantId, header.merchantId, period, now) };
  }

  async function generate(
    restaurantId: string,
    merchantId: string,
    period: string,
    now = new Date(),
  ): Promise<MerchantStatement> {
    const { from, to } = monthRange(period);
    const values = await figures(restaurantId, from, to);
    await db
      .insert(merchantStatements)
      .values({ restaurantId, merchantId, period, figures: values, generatedAt: now })
      .onConflictDoNothing();
    // Whoever stored it first wins; everyone returns that one.
    const [row] = await db
      .select()
      .from(merchantStatements)
      .where(
        and(
          eq(merchantStatements.restaurantId, restaurantId),
          eq(merchantStatements.period, period),
        ),
      )
      .limit(1);
    return row!;
  }

  return {
    figures,

    async summary(restaurantId: string, query: ReportSummaryQuery, now = new Date()) {
      const { from, to, start, end } = resolveRange(query, now);
      const [totals, series] = await Promise.all([
        figures(restaurantId, from, to),
        db.execute<{ day: string; n: number; completed: number; gross: string }>(sql`
          select ${BUSINESS_DAY} as day, count(*)::int as n,
                 (count(*) filter (where o.status = 'completed'))::int as completed,
                 coalesce(sum(o.total_ore) filter (where o.status = 'completed'), 0)::bigint as gross
          from restaurant_orders o
          where ${ordersIn(restaurantId, start, end)}
          group by 1`),
      ]);
      const buckets = new Map(
        bucketsBetween(from, to, query.groupBy).map((b) => [
          b,
          { bucket: b, orders: 0, completed: 0, grossOre: 0 },
        ]),
      );
      for (const r of series.rows) {
        const b = buckets.get(bucketOf(r.day, query.groupBy));
        if (!b) continue;
        b.orders += n(r.n);
        b.completed += n(r.completed);
        b.grossOre += n(r.gross);
      }
      return { ...totals, groupBy: query.groupBy, series: [...buckets.values()] };
    },

    /**
     * F41: several restaurants together (the ones the caller may see), with the same days and
     * rules as each restaurant's own summary, and the same number of days before for comparison.
     */
    async overview(restaurantIds: string[], query: ReportRangeQuery, now = new Date()) {
      const { from, to, start, end } = resolveRange(query, now);
      const days = bucketsBetween(from, to, 'day').length;
      const before = { from: addDays(from, -days), to: addDays(from, -1) };
      const empty = { orders: 0, completed: 0, lost: 0, grossOre: 0, refundsOre: 0 };
      type Row = { id: string; n: number; completed: number; lost: number; gross: string };
      const perRestaurant = (a: Date, b: Date) =>
        restaurantIds.length
          ? db.execute<Row>(sql`
              select o.restaurant_id as id, count(*)::int as n,
                     (count(*) filter (where o.status = 'completed'))::int as completed,
                     (count(*) filter (where o.status in (${LOST})))::int as lost,
                     coalesce(sum(o.total_ore) filter (where o.status = 'completed'), 0)::bigint as gross
              from restaurant_orders o
              where ${ordersIn(restaurantIds, a, b)}
              group by 1`)
          : Promise.resolve({ rows: [] as Row[] });
      const earlier = businessRange(before.from, before.to);
      const [names, current, previous, refunded, series] = await Promise.all([
        restaurantIds.length
          ? db
              .select({ id: restaurants.id, name: restaurants.name, status: restaurants.status })
              .from(restaurants)
              .where(inArray(restaurants.id, restaurantIds))
          : [],
        perRestaurant(start, end),
        perRestaurant(earlier.start, earlier.end),
        restaurantIds.length
          ? db.execute<{ id: string; total: string }>(sql`
              select r.restaurant_id as id, coalesce(sum(r.amount_ore), 0)::bigint as total
              from refunds r
              where r.restaurant_id in (${sql.join(
                restaurantIds.map((id) => sql`${id}::uuid`),
                sql`, `,
              )})
                and r.created_at >= ${start.toISOString()}::timestamptz
                and r.created_at < ${end.toISOString()}::timestamptz
              group by 1`)
          : { rows: [] as { id: string; total: string }[] },
        restaurantIds.length
          ? db.execute<{ day: string; completed: number; gross: string }>(sql`
              select ${BUSINESS_DAY} as day,
                     (count(*) filter (where o.status = 'completed'))::int as completed,
                     coalesce(sum(o.total_ore) filter (where o.status = 'completed'), 0)::bigint as gross
              from restaurant_orders o
              where ${ordersIn(restaurantIds, start, end)}
              group by 1`)
          : { rows: [] as { day: string; completed: number; gross: string }[] },
      ]);
      const figuresOf = (r: Row | undefined, refundsOre: number) => {
        const f = r
          ? {
              orders: n(r.n),
              completed: n(r.completed),
              lost: n(r.lost),
              grossOre: n(r.gross),
              refundsOre,
            }
          : { ...empty, refundsOre };
        return {
          ...f,
          netOre: f.grossOre - f.refundsOre,
          averageOrderOre: f.completed ? Math.round(f.grossOre / f.completed) : 0,
        };
      };
      const list = names
        .map((r) => ({
          id: r.id,
          name: r.name,
          status: r.status,
          ...figuresOf(
            current.rows.find((x) => x.id === r.id),
            n(refunded.rows.find((x) => x.id === r.id)?.total),
          ),
          previousGrossOre: n(previous.rows.find((x) => x.id === r.id)?.gross),
        }))
        .sort((a, b) => b.grossOre - a.grossOre || a.name.localeCompare(b.name, 'da'));
      const total = list.reduce(
        (t, r) => ({
          orders: t.orders + r.orders,
          completed: t.completed + r.completed,
          lost: t.lost + r.lost,
          grossOre: t.grossOre + r.grossOre,
          refundsOre: t.refundsOre + r.refundsOre,
        }),
        empty,
      );
      const byDay = new Map(series.rows.map((r) => [r.day, r]));
      return {
        from,
        to,
        previous: before,
        totals: {
          ...total,
          netOre: total.grossOre - total.refundsOre,
          averageOrderOre: total.completed ? Math.round(total.grossOre / total.completed) : 0,
          previousGrossOre: list.reduce((t, r) => t + r.previousGrossOre, 0),
        },
        restaurants: list,
        series: bucketsBetween(from, to, 'day').map((day) => ({
          day,
          completed: n(byDay.get(day)?.completed),
          grossOre: n(byDay.get(day)?.gross),
        })),
      };
    },

    async items(restaurantId: string, query: ReportItemsQuery, now = new Date()) {
      const { from, to, start, end } = resolveRange(query, now);
      const inRange = ordersIn(restaurantId, start, end);
      const [rows, totals] = await Promise.all([
        db.execute<{
          item_id: string;
          is_combo: boolean;
          name_da: string;
          name_en: string | null;
          qty: string;
          revenue: string;
          orders: number;
        }>(sql`
          select coalesce(i.item_id, i.combo_id) as item_id,
                 bool_or(i.combo_id is not null) as is_combo,
                 (array_agg(i.name_da order by o.created_at desc))[1] as name_da,
                 (array_agg(i.name_en order by o.created_at desc))[1] as name_en,
                 sum(i.qty)::bigint as qty,
                 sum(i.line_total_ore)::bigint as revenue,
                 count(distinct i.restaurant_order_id)::int as orders
          from order_items i join restaurant_orders o on o.id = i.restaurant_order_id
          where ${inRange} and o.status = 'completed'
          group by coalesce(i.item_id, i.combo_id)
          order by revenue desc, qty desc, 1
          limit ${query.limit}`),
        db.execute<{ qty: string; revenue: string }>(sql`
          select coalesce(sum(i.qty), 0)::bigint as qty,
                 coalesce(sum(i.line_total_ore), 0)::bigint as revenue
          from order_items i join restaurant_orders o on o.id = i.restaurant_order_id
          where ${inRange} and o.status = 'completed'`),
      ]);
      const totalRevenue = n(totals.rows[0]?.revenue);
      return {
        from,
        to,
        totalQty: n(totals.rows[0]?.qty),
        totalRevenueOre: totalRevenue,
        items: rows.rows.map((r) => ({
          itemId: r.item_id,
          /** F28: a combo's id is in `itemId` then. */
          kind: r.is_combo ? ('combo' as const) : ('item' as const),
          name: r.name_da,
          nameEn: r.name_en,
          qty: n(r.qty),
          revenueOre: n(r.revenue),
          orders: n(r.orders),
          share: ratio(n(r.revenue), totalRevenue),
        })),
      };
    },

    async fulfilment(restaurantId: string, query: ReportRangeQuery, now = new Date()) {
      const { from, to, start, end } = resolveRange(query, now);
      const rows = await db.execute<Record<string, unknown> & { fulfilment: string }>(sql`
        select o.fulfilment, count(*)::int as n,
               (count(*) filter (where o.status = 'completed'))::int as completed,
               (count(*) filter (where o.status in (${LOST})))::int as lost,
               coalesce(sum(o.total_ore) filter (where o.status = 'completed'), 0)::bigint as gross,
               avg(extract(epoch from o.ready_at - o.accepted_at))
                 filter (where o.status = 'completed' and o.ready_at is not null and o.accepted_at is not null) as prep_s,
               (count(*) filter (where o.status = 'completed' and o.ready_at is not null and o.estimated_ready_at is not null))::int as timed,
               (count(*) filter (where o.status = 'completed' and o.ready_at <= o.estimated_ready_at))::int as on_time,
               (count(*) filter (where o.status = 'completed' and d.delivered_at is not null and o.estimated_delivery_at is not null))::int as d_timed,
               (count(*) filter (where o.status = 'completed' and d.delivered_at <= o.estimated_delivery_at))::int as d_on_time,
               avg(extract(epoch from d.delivered_at - o.created_at))
                 filter (where o.status = 'completed' and d.delivered_at is not null) as door_s
        from restaurant_orders o
        left join lateral (
          select max(a.delivered_at) as delivered_at from delivery_assignments a
          where a.restaurant_order_id = o.id and a.status = 'delivered'
        ) d on true
        where ${ordersIn(restaurantId, start, end)}
        group by o.fulfilment`);
      const empty = (fulfilment: string) => ({
        fulfilment,
        orders: 0,
        completed: 0,
        lost: 0,
        grossOre: 0,
        averageOrderOre: 0,
        averagePrepMinutes: null as number | null,
        readyOnTimeRate: null as number | null,
        deliveredOnTimeRate: null as number | null,
        averageMinutesToDoor: null as number | null,
      });
      const byKind = new Map([
        ['delivery', empty('delivery')],
        ['pickup', empty('pickup')],
      ]);
      for (const r of rows.rows) {
        const completed = n(r.completed);
        const gross = n(r.gross);
        byKind.set(r.fulfilment, {
          fulfilment: r.fulfilment,
          orders: n(r.n),
          completed,
          lost: n(r.lost),
          grossOre: gross,
          averageOrderOre: completed ? Math.round(gross / completed) : 0,
          averagePrepMinutes: minutes(r.prep_s),
          readyOnTimeRate: ratio(n(r.on_time), n(r.timed)),
          deliveredOnTimeRate:
            r.fulfilment === 'delivery' ? ratio(n(r.d_on_time), n(r.d_timed)) : null,
          averageMinutesToDoor: r.fulfilment === 'delivery' ? minutes(r.door_s) : null,
        });
      }
      return { from, to, fulfilment: [...byKind.values()] };
    },

    async cancellations(restaurantId: string, query: ReportRangeQuery, now = new Date()) {
      const { from, to, start, end } = resolveRange(query, now);
      const inRange = ordersIn(restaurantId, start, end);
      const [groups, total, recent] = await Promise.all([
        db.execute<{ status: string; reason: string | null; n: number; lost: string }>(sql`
          select o.status, o.cancel_reason as reason, count(*)::int as n,
                 coalesce(sum(o.total_ore), 0)::bigint as lost
          from restaurant_orders o
          where ${inRange} and o.status in (${LOST})
          group by 1, 2
          order by n desc, 1, 2`),
        db.execute<{ n: number }>(sql`
          select count(*)::int as n from restaurant_orders o where ${inRange}`),
        db.execute<{
          id: string;
          order_number: string;
          status: string;
          reason: string | null;
          total: number;
          created_at: Date;
          closed_at: Date | null;
        }>(sql`
          select o.id, o.order_number, o.status, o.cancel_reason as reason, o.total_ore as total,
                 o.created_at, o.closed_at
          from restaurant_orders o
          where ${inRange} and o.status in (${LOST})
          order by o.created_at desc
          limit ${CANCELLATION_LIST_MAX}`),
      ]);
      const lost = groups.rows.reduce((s, r) => s + n(r.n), 0);
      const byStatus: Record<string, number> = {};
      for (const r of groups.rows) byStatus[r.status] = (byStatus[r.status] ?? 0) + n(r.n);
      return {
        from,
        to,
        orders: n(total.rows[0]?.n),
        lost,
        lostRate: ratio(lost, n(total.rows[0]?.n)),
        lostOre: groups.rows.reduce((s, r) => s + n(r.lost), 0),
        byStatus,
        byReason: groups.rows.map((r) => ({
          status: r.status,
          reason: r.reason,
          count: n(r.n),
          lostOre: n(r.lost),
        })),
        recent: recent.rows.map((r) => ({
          id: r.id,
          orderNumber: r.order_number,
          status: r.status,
          reason: r.reason,
          totalOre: n(r.total),
          createdAt: new Date(r.created_at).toISOString(),
          closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null,
        })),
      };
    },

    async drivers(restaurantId: string, query: ReportRangeQuery, now = new Date()) {
      const { from, to, start, end } = resolveRange(query, now);
      const rows = await db.execute<Record<string, unknown> & { driver_user_id: string }>(sql`
        select a.driver_user_id, u.first_name, u.last_name,
               count(*)::int as n,
               (count(*) filter (where a.status = 'delivered'))::int as delivered,
               (count(*) filter (where a.status = 'failed'))::int as failed,
               (count(*) filter (where a.status = 'unassigned'))::int as unassigned,
               avg(extract(epoch from a.delivered_at - a.out_for_delivery_at))
                 filter (where a.delivered_at is not null and a.out_for_delivery_at is not null) as drive_s,
               avg(extract(epoch from a.delivered_at - a.assigned_at))
                 filter (where a.delivered_at is not null) as total_s
        from delivery_assignments a
        join restaurant_orders o on o.id = a.restaurant_order_id
        left join users u on u.id = a.driver_user_id
        where ${ordersIn(restaurantId, start, end)}
        group by a.driver_user_id, u.first_name, u.last_name
        order by delivered desc, n desc, a.driver_user_id`);
      return {
        from,
        to,
        drivers: rows.rows.map((r) => {
          const name = [r.first_name, r.last_name].filter(Boolean).join(' ');
          return {
            driverUserId: r.driver_user_id,
            name: name || null,
            assignments: n(r.n),
            delivered: n(r.delivered),
            failed: n(r.failed),
            unassigned: n(r.unassigned),
            successRate: ratio(n(r.delivered), n(r.delivered) + n(r.failed)),
            averageDriveMinutes: minutes(r.drive_s),
            averageAssignToDoorMinutes: minutes(r.total_s),
          };
        }),
      };
    },

    /** How many orders the CSV would hold (checked before streaming). */
    async csvCount(restaurantId: string, query: ReportCsvQuery, now = new Date()) {
      const range = resolveRange(query, now);
      const res = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from restaurant_orders o
        where ${ordersIn(restaurantId, range.start, range.end)}`);
      const count = n(res.rows[0]?.n);
      if (count > CSV_MAX_ROWS) throw ReportErrors.exportTooLarge(count);
      return { ...range, count };
    },

    /** Orders oldest first, in pages (keyset on created_at, id) so memory stays flat. */
    async *csvRows(restaurantId: string, start: Date, end: Date): AsyncGenerator<CsvOrderRow[]> {
      let after: { createdAt: string; id: string } | null = null;
      for (;;) {
        const cursor: SQL = after
          ? sql`and (o.created_at, o.id) > (${after.createdAt}::timestamptz, ${after.id}::uuid)`
          : sql``;
        const page = await db.execute<{
          id: string;
          created_at: Date;
          day: string;
          order_number: string;
          fulfilment: string;
          status: string;
          customer_name: string | null;
          items: number;
          delivery: number;
          service: number;
          discount: number;
          total: number;
          vat: VatTotal[] | null;
          method: string | null;
          pay_status: string | null;
          paid: number | null;
          refunded: number | null;
          reason: string | null;
        }>(sql`
          select o.id, o.created_at, ${BUSINESS_DAY} as day, o.order_number, o.fulfilment, o.status,
                 o.contact->>'name' as customer_name,
                 o.items_subtotal_ore as items, o.delivery_fee_ore as delivery,
                 o.service_fee_ore as service, o.discount_ore as discount, o.total_ore as total,
                 o.vat_breakdown as vat, p.method, p.status as pay_status,
                 p.amount_paid_ore as paid, p.amount_refunded_ore as refunded,
                 o.cancel_reason as reason
          from restaurant_orders o
          left join payments p on p.restaurant_order_id = o.id
          where ${ordersIn(restaurantId, start, end)} ${cursor}
          order by o.created_at, o.id
          limit ${CSV_PAGE_ROWS}`);
        if (!page.rows.length) return;
        yield page.rows.map((r) => ({
          id: r.id,
          createdAt: new Date(r.created_at),
          businessDate: r.day,
          orderNumber: r.order_number,
          fulfilment: r.fulfilment,
          status: r.status,
          customerName: r.customer_name,
          itemsOre: n(r.items),
          deliveryFeeOre: n(r.delivery),
          serviceFeeOre: n(r.service),
          discountOre: n(r.discount),
          totalOre: n(r.total),
          vat: r.vat ?? [],
          paymentMethod: r.method,
          paymentStatus: r.pay_status,
          paidOre: n(r.paid),
          refundedOre: n(r.refunded),
          cancelReason: r.reason,
        }));
        const last = page.rows[page.rows.length - 1]!;
        after = { createdAt: new Date(last.created_at).toISOString(), id: last.id };
        if (page.rows.length < CSV_PAGE_ROWS) return;
      }
    },

    /** Closed months since the restaurant joined, newest first, with figures once made. */
    async statements(restaurantId: string, now = new Date()) {
      const header = await restaurantHeader(restaurantId);
      const first = businessDateOf(header.restaurantCreatedAt).slice(0, 7);
      const periods: string[] = [];
      let cur = lastClosedPeriod(now);
      while (cur >= first && periods.length < STATEMENT_LIST_MONTHS) {
        periods.push(cur);
        cur = previousMonth(cur);
      }
      const stored = periods.length
        ? await db
            .select()
            .from(merchantStatements)
            .where(
              and(
                eq(merchantStatements.restaurantId, restaurantId),
                inArray(merchantStatements.period, periods),
              ),
            )
        : [];
      const byPeriod = new Map(stored.map((s) => [s.period, s]));
      return periods.map((period) => ({
        period,
        ...monthRange(period),
        stored: byPeriod.get(period) ?? null,
      }));
    },

    statement,

    /** Monthly job: last month's statement for every restaurant that had orders (idempotent). */
    async generateDue(now = new Date()) {
      const period = lastClosedPeriod(now);
      const { from, to } = monthRange(period);
      const { start, end } = businessRange(from, to);
      const due = await db.execute<{ restaurant_id: string; merchant_id: string }>(sql`
        select r.id as restaurant_id, r.merchant_id
        from restaurants r
        where exists (
          select 1 from restaurant_orders o
          where o.restaurant_id = r.id
            and o.created_at >= ${start.toISOString()}::timestamptz
            and o.created_at < ${end.toISOString()}::timestamptz)
          and not exists (
            select 1 from merchant_statements s where s.restaurant_id = r.id and s.period = ${period})`);
      for (const r of due.rows) await generate(r.restaurant_id, r.merchant_id, period, now);
      return { period, generated: due.rows.length };
    },
  };
}

export type ReportService = ReturnType<typeof createReportService>;
export type StatementHeader = Awaited<ReturnType<ReportService['statement']>>['header'];
