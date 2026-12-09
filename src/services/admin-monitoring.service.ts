import { sql, type SQL } from 'drizzle-orm';
import { ADMIN_PAGE_SIZE } from '../config/admin.js';
import type { Db } from '../config/db.js';
import { likePattern } from '../utils/search.js';

/*
 * Read-only platform-wide lists for the admin console:
 *   AD12 terminals (POS devices of every merchant, searchable),
 *   SA08 online payment sessions and connected payment accounts,
 *   SA09 monthly statements of every restaurant.
 * Offset pages of ADMIN_PAGE_SIZE, like the other admin lists; `total` for the pager.
 */

const page = (p: number) => ({ limit: ADMIN_PAGE_SIZE, offset: (p - 1) * ADMIN_PAGE_SIZE });
const where = (parts: (SQL | undefined)[]) => {
  const list = parts.filter((p): p is SQL => !!p);
  return list.length ? sql`where ${sql.join(list, sql` and `)}` : sql``;
};
const n = (v: unknown) => Number(v ?? 0);
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export interface PosDeviceQuery {
  q?: string | undefined;
  status?: string | undefined;
  provider?: string | undefined;
  page: number;
}

export interface PaymentSessionQuery {
  status?: string | undefined;
  method?: string | undefined;
  page: number;
}

export interface PaymentAccountQuery {
  status?: string | undefined;
  page: number;
}

export interface StatementQuery {
  period?: string | undefined;
  merchantId?: string | undefined;
  page: number;
}

export function createAdminMonitoringService({ db }: { db: Db }) {
  return {
    /** AD12: every claimed terminal; q matches serial, terminal id, invoice, company, CVR, restaurant. */
    async posDevices(query: PosDeviceQuery) {
      const filter = where([
        query.status ? sql`d.status = ${query.status}` : undefined,
        query.provider ? sql`d.provider = ${query.provider}` : undefined,
        query.q
          ? sql`(d.serial_no ilike ${likePattern(query.q)} or d.terminal_id ilike ${likePattern(query.q)}
                 or d.invoice_no ilike ${likePattern(query.q)} or m.legal_name ilike ${likePattern(query.q)}
                 or m.cvr = ${query.q.replace(/\s/g, '')} or r.name ilike ${likePattern(query.q)})`
          : undefined,
      ]);
      const { limit, offset } = page(query.page);
      const [rows, count] = await Promise.all([
        db.execute<Record<string, unknown>>(sql`
          select d.id, d.provider, d.serial_no, d.invoice_no, d.terminal_id, d.status, d.match_result,
                 d.status_reason, d.verified_at, d.created_at, d.merchant_id, m.legal_name, m.cvr,
                 d.restaurant_id, r.name as restaurant_name,
                 (select max(t.occurred_at) from terminal_transactions t
                   where t.pos_device_id = d.id) as last_transaction_at
          from pos_devices d
          join merchants m on m.id = d.merchant_id
          left join restaurants r on r.id = d.restaurant_id
          ${filter}
          order by d.created_at desc, d.id desc
          limit ${limit} offset ${offset}`),
        db.execute<{ total: number }>(sql`
          select count(*)::int as total from pos_devices d
          join merchants m on m.id = d.merchant_id
          left join restaurants r on r.id = d.restaurant_id
          ${filter}`),
      ]);
      return {
        total: n(count.rows[0]?.total),
        items: rows.rows.map((r) => ({
          id: r.id as string,
          provider: r.provider as string,
          serialNo: r.serial_no as string,
          invoiceNo: r.invoice_no as string,
          terminalId: (r.terminal_id as string | null) ?? null,
          status: r.status as string,
          matchResult: r.match_result as string,
          statusReason: (r.status_reason as string | null) ?? null,
          verifiedAt: iso(r.verified_at),
          createdAt: iso(r.created_at)!,
          merchant: {
            id: r.merchant_id as string,
            legalName: r.legal_name as string,
            cvr: r.cvr as string,
          },
          restaurant: r.restaurant_id
            ? { id: r.restaurant_id as string, name: r.restaurant_name as string }
            : null,
          lastTransactionAt: iso(r.last_transaction_at),
        })),
      };
    },

    /** SA08: hosted payment pages, newest first, with the checkout's orders and restaurants. */
    async paymentSessions(query: PaymentSessionQuery) {
      const filter = where([
        query.status ? sql`s.status = ${query.status}` : undefined,
        query.method ? sql`s.method = ${query.method}` : undefined,
      ]);
      const { limit, offset } = page(query.page);
      const [rows, count, summary] = await Promise.all([
        db.execute<Record<string, unknown>>(sql`
          select s.id, s.checkout_id, s.provider, s.method, s.status, s.expires_at, s.confirmed_at,
                 s.created_at, c.total_ore,
                 (select string_agg(o.order_number, ', ' order by o.order_number)
                    from restaurant_orders o where o.checkout_id = s.checkout_id) as order_numbers,
                 (select string_agg(distinct r.name, ', ')
                    from restaurant_orders o join restaurants r on r.id = o.restaurant_id
                   where o.checkout_id = s.checkout_id) as restaurants
          from payment_sessions s
          join checkouts c on c.id = s.checkout_id
          ${filter}
          order by s.created_at desc, s.id desc
          limit ${limit} offset ${offset}`),
        db.execute<{ total: number }>(
          sql`select count(*)::int as total from payment_sessions s ${filter}`,
        ),
        // Last 24 hours by status: a quick health signal (many failed/expired = provider trouble).
        db.execute<{ status: string; count: number }>(sql`
          select status, count(*)::int as count from payment_sessions
          where created_at > now() - interval '24 hours' group by status`),
      ]);
      return {
        total: n(count.rows[0]?.total),
        last24h: Object.fromEntries(summary.rows.map((r) => [r.status, n(r.count)])),
        items: rows.rows.map((r) => ({
          id: r.id as string,
          checkoutId: r.checkout_id as string,
          provider: r.provider as string,
          method: r.method as string,
          status: r.status as string,
          totalOre: n(r.total_ore),
          orderNumbers: (r.order_numbers as string | null) ?? '',
          restaurants: (r.restaurants as string | null) ?? '',
          expiresAt: iso(r.expires_at)!,
          confirmedAt: iso(r.confirmed_at),
          createdAt: iso(r.created_at)!,
        })),
      };
    },

    /** SA08: restaurants' connected PSP accounts and whether they can take online payments. */
    async paymentAccounts(query: PaymentAccountQuery) {
      const filter = where([query.status ? sql`a.status = ${query.status}` : undefined]);
      const { limit, offset } = page(query.page);
      const [rows, count] = await Promise.all([
        db.execute<Record<string, unknown>>(sql`
          select a.id, a.provider, a.account_id, a.status, a.charges_enabled, a.payouts_enabled,
                 a.created_at, a.updated_at, a.restaurant_id, r.name as restaurant_name,
                 m.id as merchant_id, m.legal_name
          from payment_accounts a
          join restaurants r on r.id = a.restaurant_id
          join merchants m on m.id = r.merchant_id
          ${filter}
          order by a.updated_at desc, a.id desc
          limit ${limit} offset ${offset}`),
        db.execute<{ total: number }>(
          sql`select count(*)::int as total from payment_accounts a ${filter}`,
        ),
      ]);
      return {
        total: n(count.rows[0]?.total),
        items: rows.rows.map((r) => ({
          id: r.id as string,
          provider: r.provider as string,
          accountId: r.account_id as string,
          status: r.status as string,
          chargesEnabled: r.charges_enabled === true,
          payoutsEnabled: r.payouts_enabled === true,
          restaurant: { id: r.restaurant_id as string, name: r.restaurant_name as string },
          merchant: { id: r.merchant_id as string, legalName: r.legal_name as string },
          createdAt: iso(r.created_at)!,
          updatedAt: iso(r.updated_at)!,
        })),
      };
    },

    /**
     * SA09: generated monthly statements of every restaurant (commission is always 0). Months are
     * frozen by the worker's hourly housekeeping; `totals` sums the whole filtered set.
     */
    async statements(query: StatementQuery) {
      const filter = where([
        query.period ? sql`s.period = ${query.period}` : undefined,
        query.merchantId ? sql`s.merchant_id = ${query.merchantId}::uuid` : undefined,
      ]);
      const { limit, offset } = page(query.page);
      const [rows, agg] = await Promise.all([
        db.execute<Record<string, unknown>>(sql`
          select s.id, s.period, s.generated_at, s.restaurant_id, r.name as restaurant_name,
                 s.merchant_id, m.legal_name, m.cvr, s.figures
          from merchant_statements s
          join restaurants r on r.id = s.restaurant_id
          join merchants m on m.id = s.merchant_id
          ${filter}
          order by s.period desc, m.legal_name asc, r.name asc
          limit ${limit} offset ${offset}`),
        db.execute<Record<string, unknown>>(sql`
          select count(*)::int as total,
                 coalesce(sum((s.figures->>'grossOre')::bigint), 0) as gross,
                 coalesce(sum((s.figures->>'refundsOre')::bigint), 0) as refunds,
                 coalesce(sum((s.figures->>'netOre')::bigint), 0) as net,
                 coalesce(sum((s.figures->'orders'->>'completed')::bigint), 0) as completed
          from merchant_statements s ${filter}`),
      ]);
      const a = agg.rows[0] ?? {};
      return {
        total: n(a.total),
        totals: {
          grossOre: n(a.gross),
          refundsOre: n(a.refunds),
          netOre: n(a.net),
          commissionOre: 0,
          completedOrders: n(a.completed),
        },
        items: rows.rows.map((r) => {
          const f = r.figures as {
            grossOre: number;
            refundsOre: number;
            netOre: number;
            commissionOre: number;
            processingFeesOre: number;
            orders: { completed: number; total: number };
          };
          return {
            id: r.id as string,
            period: r.period as string,
            restaurant: { id: r.restaurant_id as string, name: r.restaurant_name as string },
            merchant: {
              id: r.merchant_id as string,
              legalName: r.legal_name as string,
              cvr: r.cvr as string,
            },
            orders: f.orders.total,
            completedOrders: f.orders.completed,
            grossOre: f.grossOre,
            refundsOre: f.refundsOre,
            processingFeesOre: f.processingFeesOre,
            commissionOre: f.commissionOre,
            netOre: f.netOre,
            generatedAt: iso(r.generated_at)!,
          };
        }),
      };
    },
  };
}

export type AdminMonitoringService = ReturnType<typeof createAdminMonitoringService>;
