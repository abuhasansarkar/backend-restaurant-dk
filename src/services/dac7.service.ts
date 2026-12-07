import { sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  DAC7_AUDIT,
  DAC7_BATCH_SIZE,
  DAC7_CONSIDERATION_OPTIONS,
  DAC7_CONSIDERATION_SETTING,
  DAC7_EXCLUSION_OPTIONS,
  DAC7_EXCLUSIONS_SETTING,
  DAC7_METHODS,
  DAC7_PERIOD_OPTIONS,
  DAC7_PERIOD_SETTING,
  DAC7_SMALL_SELLER,
  type Dac7ConsiderationBasis,
  type Dac7Exclusions,
  type Dac7Method,
  type Dac7PeriodDate,
} from '../config/dac7.js';
import { decrypt } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { copenhagenToUtc, toCopenhagenParts } from '../utils/time.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { loadSettings } from './settings.service.js';

/*
 * DAC7 yearly export (F29): one row per seller (merchant = legal entity) with its identity and
 * yearly and quarterly figures. Gross = what customers paid for completed orders (incl. VAT, no
 * tips); refunds count in the quarter they were recorded; fees = the marketplace commission, which
 * a database CHECK keeps at 0. Quarters are Copenhagen calendar quarters.
 */

export const Dac7Errors = {
  periodIncomplete: (year: number) =>
    new AppError(
      'DAC7_PERIOD_INCOMPLETE',
      422,
      'The year is not over yet; pass override=true with a reason to export it anyway',
      { year },
    ),
  futureYear: (year: number) =>
    new AppError('DAC7_PERIOD_INCOMPLETE', 422, 'The year has not started', { year }),
};

export interface Dac7Options {
  considerationBasis: Dac7ConsiderationBasis;
  periodDate: Dac7PeriodDate;
  exclusions: Dac7Exclusions;
}

export interface Dac7Plan {
  year: number;
  start: Date;
  end: Date;
  options: Dac7Options;
  override: boolean;
  reason: string | null;
  sellerCount: number;
  generatedAt: Date;
}

export interface Dac7Figures {
  grossOre: number;
  refundsOre: number;
  netOre: number;
  activities: number;
  feesOre: number;
}

export interface Dac7Seller {
  merchantId: string;
  legalName: string;
  cvr: string;
  status: string;
  address: { street: string | null; postcode: string | null; city: string | null };
  bank: { regNo: string; accountNo: string } | null;
  restaurants: { id: string; name: string }[];
  year: Dac7Figures;
  /** Q1..Q4. */
  quarters: [Dac7Figures, Dac7Figures, Dac7Figures, Dac7Figures];
  byMethod: Record<Dac7Method, { grossOre: number; refundsOre: number }>;
  missingFields: string[];
  excludedReason: string | null;
}

/** The setting numbers as option names (an out-of-range number cannot happen: settings fall back). */
export function dac7Options(values: Record<string, number>): Dac7Options {
  return {
    considerationBasis:
      DAC7_CONSIDERATION_OPTIONS[values[DAC7_CONSIDERATION_SETTING] ?? 0] ?? 'all',
    periodDate: DAC7_PERIOD_OPTIONS[values[DAC7_PERIOD_SETTING] ?? 0] ?? 'completed_at',
    exclusions: DAC7_EXCLUSION_OPTIONS[values[DAC7_EXCLUSIONS_SETTING] ?? 0] ?? 'none',
  };
}

/** [1 Jan 00:00, next 1 Jan 00:00) Europe/Copenhagen, in UTC. */
export function dac7YearRange(year: number): { start: Date; end: Date } {
  return {
    start: copenhagenToUtc(`${year}-01-01`, 0),
    end: copenhagenToUtc(`${year + 1}-01-01`, 0),
  };
}

/** The current year is open (override needed); a future year is always refused. */
export function checkDac7Year(year: number, override: boolean, now = new Date()): void {
  const current = Number(toCopenhagenParts(now).date.slice(0, 4));
  if (year > current) throw Dac7Errors.futureYear(year);
  if (year === current && !override) throw Dac7Errors.periodIncomplete(year);
}

const zero = (): Dac7Figures => ({
  grossOre: 0,
  refundsOre: 0,
  netOre: 0,
  activities: 0,
  feesOre: 0,
});

/** Identity gaps the reviewer must fill before filing (listed rather than failing the export). */
export function missingFieldsOf(s: Pick<Dac7Seller, 'address' | 'bank'>): string[] {
  const missing: string[] = [];
  if (!s.address.street) missing.push('addressStreet');
  if (!s.address.postcode) missing.push('addressPostcode');
  if (!s.address.city) missing.push('addressCity');
  if (!s.bank) missing.push('bankAccount');
  return missing;
}

export function smallSeller(year: Dac7Figures): boolean {
  return (
    year.activities <= DAC7_SMALL_SELLER.maxActivities &&
    year.grossOre < DAC7_SMALL_SELLER.maxConsiderationOre
  );
}

/** "regNo accountNo" (F05) → parts; anything unreadable counts as missing. */
export function parseBank(
  key: Buffer,
  enc: string | null,
): { regNo: string; accountNo: string } | null {
  if (!enc) return null;
  try {
    const [regNo, accountNo] = decrypt(key, enc).trim().split(/\s+/);
    return regNo && accountNo ? { regNo, accountNo } : null;
  } catch {
    return null;
  }
}

/** Completed orders and refunds that make a merchant a seller in [start, end). */
function activityIn(periodCol: string, start: Date, end: Date) {
  const s = start.toISOString();
  const e = end.toISOString();
  return sql`(exists (
      select 1 from restaurant_orders o join restaurants r on r.id = o.restaurant_id
      where r.merchant_id = m.id and o.status = 'completed'
        and o.${sql.raw(periodCol)} >= ${s}::timestamptz and o.${sql.raw(periodCol)} < ${e}::timestamptz)
    or exists (
      select 1 from refunds f join restaurants r on r.id = f.restaurant_id
      where r.merchant_id = m.id
        and f.created_at >= ${s}::timestamptz and f.created_at < ${e}::timestamptz))`;
}

/** COD paid by card at the door is "terminal"; a split payment's terminal part is what the terminal took. */
const BUCKETS = sql.raw(`
  case when p.method in ('online_card', 'online_mobilepay') then o.total_ore else 0 end as online,
  case when p.method in ('online_card', 'online_mobilepay') then 0
       when p.collection_method = 'terminal' then o.total_ore
       when p.collection_method = 'mixed' then least(o.total_ore, greatest(0, coalesce(
         (select sum(t.amount_ore) from payment_transactions t
          where t.payment_id = p.id and t.type = 'terminal_collection'), 0)))
       else 0 end as terminal`);

const n = (v: unknown) => Number(v ?? 0);

export function createDac7Service({
  db,
  encryptionKey,
  batchSize = DAC7_BATCH_SIZE,
}: {
  db: Db;
  encryptionKey: Buffer;
  batchSize?: number;
}) {
  const periodColumn = (o: Dac7Options) =>
    o.periodDate === 'placed_at' ? 'created_at' : 'completed_at';

  async function batch(plan: Dac7Plan, after: string | null): Promise<Dac7Seller[]> {
    const col = periodColumn(plan.options);
    const merchantRows = await db.execute<{
      id: string;
      legal_name: string;
      cvr: string;
      status: string;
      address_street: string | null;
      address_postcode: string | null;
      address_city: string | null;
      bank_account_enc: string | null;
    }>(sql`
      select m.id, m.legal_name, m.cvr, m.status, m.address_street, m.address_postcode,
             m.address_city, m.bank_account_enc
      from merchants m
      where ${after === null ? sql`true` : sql`m.id > ${after}`}
        and ${activityIn(col, plan.start, plan.end)}
      order by m.id
      limit ${batchSize}`);
    if (merchantRows.rows.length === 0) return [];
    const ids = merchantRows.rows.map((r) => r.id);
    const idList = sql`array[${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )}]::uuid[]`;
    const s = plan.start.toISOString();
    const e = plan.end.toISOString();

    const [restaurantRows, orderRows, refundRows] = await Promise.all([
      db.execute<{ merchant_id: string; id: string; name: string }>(sql`
        select merchant_id, id, name from restaurants
        where merchant_id = any(${idList}) order by merchant_id, name, id`),
      db.execute<{
        merchant_id: string;
        q: number;
        n: number;
        n_online: number;
        gross: string;
        online: string;
        terminal: string;
        fees: string;
      }>(sql`
        select x.merchant_id, x.q, count(*)::int as n,
               (count(*) filter (where x.is_online))::int as n_online,
               coalesce(sum(x.total_ore), 0)::bigint as gross,
               coalesce(sum(x.online), 0)::bigint as online,
               coalesce(sum(x.terminal), 0)::bigint as terminal,
               coalesce(sum(x.fees), 0)::bigint as fees
        from (
          select r.merchant_id, o.total_ore, o.marketplace_commission_ore as fees,
                 extract(quarter from (o.${sql.raw(col)} at time zone 'Europe/Copenhagen'))::int as q,
                 coalesce(p.method in ('online_card', 'online_mobilepay'), false) as is_online,
                 ${BUCKETS}
          from restaurant_orders o
          join restaurants r on r.id = o.restaurant_id
          left join payments p on p.restaurant_order_id = o.id
          where r.merchant_id = any(${idList}) and o.status = 'completed'
            and o.${sql.raw(col)} >= ${s}::timestamptz and o.${sql.raw(col)} < ${e}::timestamptz
        ) x
        group by x.merchant_id, x.q`),
      db.execute<{
        merchant_id: string;
        q: number;
        total: string;
        online: string;
        terminal: string;
      }>(sql`
        select r.merchant_id,
               extract(quarter from (f.created_at at time zone 'Europe/Copenhagen'))::int as q,
               coalesce(sum(f.amount_ore), 0)::bigint as total,
               coalesce(sum(f.amount_ore) filter (where p.method in ('online_card', 'online_mobilepay')), 0)::bigint as online,
               coalesce(sum(f.amount_ore) filter (where p.method not in ('online_card', 'online_mobilepay')
                 and p.collection_method = 'terminal'), 0)::bigint as terminal
        from refunds f
        join restaurants r on r.id = f.restaurant_id
        join payments p on p.id = f.payment_id
        where r.merchant_id = any(${idList})
          and f.created_at >= ${s}::timestamptz and f.created_at < ${e}::timestamptz
        group by 1, 2`),
    ]);

    const onlineOnly = plan.options.considerationBasis === 'online_only';
    const sellers = new Map<string, Dac7Seller>();
    for (const m of merchantRows.rows) {
      const address = {
        street: m.address_street,
        postcode: m.address_postcode,
        city: m.address_city,
      };
      const bank = parseBank(encryptionKey, m.bank_account_enc);
      sellers.set(m.id, {
        merchantId: m.id,
        legalName: m.legal_name,
        cvr: m.cvr,
        status: m.status,
        address,
        bank,
        restaurants: [],
        year: zero(),
        quarters: [zero(), zero(), zero(), zero()],
        byMethod: Object.fromEntries(
          DAC7_METHODS.map((k) => [k, { grossOre: 0, refundsOre: 0 }]),
        ) as Dac7Seller['byMethod'],
        missingFields: missingFieldsOf({ address, bank }),
        excludedReason: null,
      });
    }
    for (const r of restaurantRows.rows) {
      sellers.get(r.merchant_id)?.restaurants.push({ id: r.id, name: r.name });
    }
    for (const r of orderRows.rows) {
      const seller = sellers.get(r.merchant_id);
      if (!seller) continue;
      const online = n(r.online);
      const terminal = n(r.terminal);
      const cash = n(r.gross) - online - terminal;
      seller.byMethod.online.grossOre += online;
      seller.byMethod.cod_terminal.grossOre += terminal;
      seller.byMethod.cod_cash.grossOre += cash;
      const gross = onlineOnly ? online : n(r.gross);
      const activities = onlineOnly ? n(r.n_online) : n(r.n);
      for (const f of [seller.year, seller.quarters[n(r.q) - 1]!]) {
        f.grossOre += gross;
        f.activities += activities;
        f.feesOre += n(r.fees);
      }
    }
    for (const r of refundRows.rows) {
      const seller = sellers.get(r.merchant_id);
      if (!seller) continue;
      const online = n(r.online);
      const terminal = n(r.terminal);
      seller.byMethod.online.refundsOre += online;
      seller.byMethod.cod_terminal.refundsOre += terminal;
      seller.byMethod.cod_cash.refundsOre += n(r.total) - online - terminal;
      const refunds = onlineOnly ? online : n(r.total);
      for (const f of [seller.year, seller.quarters[n(r.q) - 1]!]) f.refundsOre += refunds;
    }
    for (const seller of sellers.values()) {
      for (const f of [seller.year, ...seller.quarters]) f.netOre = f.grossOre - f.refundsOre;
      if (plan.options.exclusions === 'flag_small_sellers' && smallSeller(seller.year)) {
        seller.excludedReason = 'small_seller_threshold';
      }
    }
    return [...sellers.values()];
  }

  return {
    /**
     * Checks the year, counts the sellers and writes the audit entry, before any byte is sent.
     * The entry holds no CVRs, bank numbers or amounts.
     */
    async prepare(
      input: { year: number; override: boolean; reason: string | null },
      ctx: AuditContext,
      now = new Date(),
    ): Promise<Dac7Plan> {
      checkDac7Year(input.year, input.override, now);
      const options = dac7Options(await loadSettings(db));
      const { start, end } = dac7YearRange(input.year);
      const [count] = (
        await db.execute<{ n: number }>(sql`
          select count(*)::int as n from merchants m
          where ${activityIn(periodColumn(options), start, end)}`)
      ).rows;
      const plan: Dac7Plan = {
        year: input.year,
        start,
        end,
        options,
        override: input.override,
        reason: input.override ? input.reason : null,
        sellerCount: n(count?.n),
        generatedAt: now,
      };
      await recordAudit(db, ctx, {
        action: DAC7_AUDIT.exported,
        entity: 'dac7_export',
        entityId: String(input.year),
        after: {
          year: plan.year,
          sellerCount: plan.sellerCount,
          override: plan.override,
          ...options,
        },
        reason: plan.reason,
      });
      return plan;
    },

    /** Sellers in batches (keyset on merchant id), one grouped query per batch and table. */
    async *sellers(plan: Dac7Plan): AsyncGenerator<Dac7Seller[]> {
      let after: string | null = null;
      for (;;) {
        const rows = await batch(plan, after);
        if (rows.length === 0) return;
        yield rows;
        if (rows.length < batchSize) return;
        after = rows[rows.length - 1]!.merchantId;
      }
    },
  };
}

export type Dac7Service = ReturnType<typeof createDac7Service>;
