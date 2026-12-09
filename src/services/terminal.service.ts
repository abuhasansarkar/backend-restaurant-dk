import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  IMPORT_FIRST_DAYS,
  IMPORT_OVERLAP_MINUTES,
  MATCH_WINDOW_MINUTES,
  SUGGESTION_WINDOW_MINUTES,
  SUGGESTIONS_MAX,
  TERMINAL_TX_PAGE_SIZE,
  type MatchType,
} from '../config/pos.js';
import {
  maskPan,
  type TerminalCredentials,
  type TerminalProviders,
  type TerminalTx,
} from '../integrations/pos/terminal-provider.js';
import { paymentTransactions } from '../models/delivery.js';
import { restaurants } from '../models/merchants.js';
import { posDevices } from '../models/onboarding.js';
import { payments, restaurantOrders } from '../models/orders.js';
import {
  paymentMatches,
  posCredentials,
  terminalTransactions,
  type TerminalTransaction,
} from '../models/pos.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { decrypt, encrypt } from '../utils/crypto.js';
import { AppError, Errors, getPgErrorCode } from '../utils/errors.js';
import { recordAudit, type AuditContext } from './audit.service.js';

export const PosErrors = {
  providerUnsupported: (provider: string) =>
    new AppError(
      'POS_PROVIDER_UNSUPPORTED',
      409,
      'There is no integration for this terminal provider yet',
      { provider },
    ),
  deviceNotVerified: () =>
    new AppError('POS_DEVICE_NOT_VERIFIED', 409, 'Only a verified terminal can be connected'),
  deviceNoRestaurant: () =>
    new AppError(
      'POS_DEVICE_NO_RESTAURANT',
      409,
      'Choose the restaurant this terminal is used in (restaurantId)',
    ),
  terminalTaken: () =>
    new AppError('TERMINAL_ID_TAKEN', 409, 'Another terminal is connected with this terminal id'),
  credentialsInvalid: () =>
    new AppError('POS_CREDENTIALS_INVALID', 400, 'The provider did not accept these credentials'),
  webhookRejected: () =>
    new AppError('WEBHOOK_REJECTED', 401, 'Missing or invalid signature, or an unreadable body'),
  alreadyMatched: () =>
    new AppError('TERMINAL_TX_MATCHED', 409, 'This transaction is already matched'),
  notMatched: () => new AppError('TERMINAL_TX_NOT_MATCHED', 409, 'This transaction is not matched'),
  notMatchable: (status: string) =>
    new AppError('TERMINAL_TX_NOT_MATCHABLE', 409, 'Only approved transactions can be matched', {
      status,
    }),
  paymentNotTerminal: () =>
    new AppError(
      'PAYMENT_NOT_TERMINAL',
      409,
      'Staff have not recorded a terminal payment for this order',
    ),
  amountExceeds: (openOre: number) =>
    new AppError(
      'MATCH_EXCEEDS_TERMINAL_AMOUNT',
      409,
      'More than the terminal amount recorded for this order and not yet matched',
      { openOre },
    ),
};

const minutes = (n: number) => n * 60_000;

// ---------- amounts ----------

/**
 * Per payment: what staff recorded as paid by terminal, and how much of it approved terminal
 * transactions already confirm. `openOre` = recorded − confirmed.
 */
export async function terminalAmounts(db: DbOrTx, paymentIds: string[]) {
  const out = new Map<string, { recordedOre: number; matchedOre: number; openOre: number }>();
  if (!paymentIds.length) return out;
  const [recorded, matched] = await Promise.all([
    db
      .select({
        paymentId: paymentTransactions.paymentId,
        ore: sql<number>`coalesce(sum(${paymentTransactions.amountOre}), 0)::int`,
      })
      .from(paymentTransactions)
      .where(
        and(
          inArray(paymentTransactions.paymentId, paymentIds),
          eq(paymentTransactions.type, 'terminal_collection'),
        ),
      )
      .groupBy(paymentTransactions.paymentId),
    db
      .select({
        paymentId: paymentMatches.paymentId,
        ore: sql<number>`coalesce(sum(${terminalTransactions.amountOre}), 0)::int`,
      })
      .from(paymentMatches)
      .innerJoin(
        terminalTransactions,
        eq(terminalTransactions.id, paymentMatches.terminalTransactionId),
      )
      .where(
        and(
          inArray(paymentMatches.paymentId, paymentIds),
          eq(terminalTransactions.status, 'approved'),
        ),
      )
      .groupBy(paymentMatches.paymentId),
  ]);
  const m = new Map(matched.map((r) => [r.paymentId, r.ore]));
  for (const id of paymentIds) {
    const recordedOre = recorded.find((r) => r.paymentId === id)?.ore ?? 0;
    const matchedOre = m.get(id) ?? 0;
    out.set(id, { recordedOre, matchedOre, openOre: recordedOre - matchedOre });
  }
  return out;
}

/**
 * Links a transaction to a payment (payment row locked; checks the open terminal amount).
 * `inSameTx` runs in the link's transaction (F30 C: the manual match's audit entry).
 */
async function link(
  db: Db,
  t: TerminalTransaction,
  paymentId: string,
  matchType: MatchType,
  matchedBy: string | null,
  inSameTx?: (tx: DbOrTx) => Promise<void>,
) {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: payments.id })
      .from(payments)
      .where(eq(payments.id, paymentId))
      .for('update');
    const open = (await terminalAmounts(tx, [paymentId])).get(paymentId)!;
    if (open.recordedOre <= 0) throw PosErrors.paymentNotTerminal();
    if (t.amountOre > open.openOre) throw PosErrors.amountExceeds(open.openOre);
    const inserted = await tx
      .insert(paymentMatches)
      .values({ paymentId, terminalTransactionId: t.id, matchType, matchedBy })
      .onConflictDoNothing()
      .returning();
    if (!inserted.length) throw PosErrors.alreadyMatched();
    await inSameTx?.(tx);
    return inserted[0]!;
  });
}

// ---------- automatic matching ----------

/**
 * Matches the restaurant's open approved transactions (plan §3), in this order:
 * 1. exact: the vendor reference is the order number, or staff typed the transaction id or
 *    reference as the receipt reference when recording the payment;
 * 2. heuristic: exactly one payment with a terminal collection of the same amount recorded within
 *    ±10 minutes (the delivery or counter hand-over);
 * 3. otherwise the transaction waits in the manual queue.
 * Never changes amounts. Safe to run any time (after imports, webhooks and each paid order).
 */
export async function autoMatchRestaurant(db: Db, restaurantId: string, now = new Date()) {
  const open = await db
    .select({ t: terminalTransactions })
    .from(terminalTransactions)
    .leftJoin(paymentMatches, eq(paymentMatches.terminalTransactionId, terminalTransactions.id))
    .where(
      and(
        eq(terminalTransactions.restaurantId, restaurantId),
        eq(terminalTransactions.status, 'approved'),
        eq(terminalTransactions.autoMatchDisabled, false),
        isNull(paymentMatches.id),
        gte(terminalTransactions.occurredAt, new Date(now.getTime() - 14 * 86_400_000)),
      ),
    )
    .orderBy(terminalTransactions.occurredAt);
  let matched = 0;
  for (const { t } of open) {
    const found = (await exactCandidate(db, t)) ?? (await heuristicCandidate(db, t));
    if (!found) continue;
    try {
      await link(db, t, found.paymentId, found.type, null);
      matched++;
    } catch (err) {
      // Amount no longer open or matched meanwhile: leave it to the manual queue.
      if (!(err instanceof AppError)) throw err;
    }
  }
  return { checked: open.length, matched };
}

async function exactCandidate(db: Db, t: TerminalTransaction) {
  const refs = [t.reference, t.providerTxId].filter((r): r is string => !!r);
  const byOrder = t.reference
    ? await db
        .select({ paymentId: payments.id })
        .from(payments)
        .innerJoin(restaurantOrders, eq(restaurantOrders.id, payments.restaurantOrderId))
        .where(
          and(
            eq(restaurantOrders.restaurantId, t.restaurantId!),
            eq(restaurantOrders.orderNumber, t.reference),
          ),
        )
        .limit(2)
    : [];
  const byReceipt = await db
    .selectDistinct({ paymentId: paymentTransactions.paymentId })
    .from(paymentTransactions)
    .where(
      and(
        eq(paymentTransactions.restaurantId, t.restaurantId!),
        eq(paymentTransactions.type, 'terminal_collection'),
        inArray(paymentTransactions.terminalRef, refs),
      ),
    )
    .limit(2);
  const ids = new Set([
    ...byOrder.map((r) => r.paymentId),
    ...byReceipt.map((r) => r.paymentId).filter((id): id is string => !!id),
  ]);
  return ids.size === 1 ? { paymentId: [...ids][0]!, type: 'exact' as const } : null;
}

async function heuristicCandidate(db: Db, t: TerminalTransaction) {
  const rows = await db
    .selectDistinct({ paymentId: paymentTransactions.paymentId })
    .from(paymentTransactions)
    .where(
      and(
        eq(paymentTransactions.restaurantId, t.restaurantId!),
        eq(paymentTransactions.type, 'terminal_collection'),
        eq(paymentTransactions.amountOre, t.amountOre),
        gte(
          paymentTransactions.createdAt,
          new Date(t.occurredAt.getTime() - minutes(MATCH_WINDOW_MINUTES)),
        ),
        lte(
          paymentTransactions.createdAt,
          new Date(t.occurredAt.getTime() + minutes(MATCH_WINDOW_MINUTES)),
        ),
      ),
    );
  const ids = rows.map((r) => r.paymentId).filter((id): id is string => !!id);
  if (!ids.length) return null;
  const amounts = await terminalAmounts(db, ids);
  const open = ids.filter((id) => amounts.get(id)!.openOre >= t.amountOre);
  return open.length === 1 ? { paymentId: open[0]!, type: 'heuristic' as const } : null;
}

// ---------- ingest (webhooks and imports) ----------

/**
 * Stores the vendor's transactions: new ones are inserted, known ones only change status (a
 * refund on the terminal). A refunded transaction that was matched flags its payment for review.
 * Transactions of terminals nobody connected are ignored. Returns the restaurants touched.
 */
export async function ingestTransactions(
  db: Db,
  provider: string,
  txs: TerminalTx[],
  source: 'webhook' | 'import',
) {
  const result = { stored: 0, updated: 0, ignored: 0, restaurantIds: new Set<string>() };
  if (!txs.length) return result;
  const devices = await db
    .select()
    .from(posDevices)
    .where(
      and(
        eq(posDevices.provider, provider),
        eq(posDevices.status, 'verified'),
        inArray(posDevices.terminalId, [...new Set(txs.map((t) => t.terminalId))]),
      ),
    );
  const byTerminal = new Map(devices.map((d) => [d.terminalId!, d]));
  for (const t of txs) {
    const device = byTerminal.get(t.terminalId);
    if (!device) {
      result.ignored++;
      continue;
    }
    const inserted = await db
      .insert(terminalTransactions)
      .values({
        provider,
        providerTxId: t.providerTxId,
        merchantId: device.merchantId,
        restaurantId: device.restaurantId,
        posDeviceId: device.id,
        terminalId: t.terminalId,
        amountOre: t.amountOre,
        method: t.method,
        status: t.status,
        occurredAt: t.occurredAt,
        reference: t.reference ?? null,
        // Whatever the adapter passes, only the last four digits are stored.
        maskedPan: maskPan(t.maskedPan),
        source,
      })
      .onConflictDoNothing()
      .returning({ id: terminalTransactions.id });
    if (inserted.length) {
      result.stored++;
      if (device.restaurantId) result.restaurantIds.add(device.restaurantId);
      continue;
    }
    // Seen before (webhook and import both deliver it): only a status change matters.
    const [known] = await db
      .select()
      .from(terminalTransactions)
      .where(
        and(
          eq(terminalTransactions.provider, provider),
          eq(terminalTransactions.providerTxId, t.providerTxId),
        ),
      );
    if (!known || known.status === t.status || known.merchantId !== device.merchantId) continue;
    await db.transaction(async (tx) => {
      await tx
        .update(terminalTransactions)
        .set({ status: t.status, updatedAt: new Date() })
        .where(eq(terminalTransactions.id, known.id));
      if (t.status === 'refunded') {
        const [match] = await tx
          .select()
          .from(paymentMatches)
          .where(eq(paymentMatches.terminalTransactionId, known.id));
        if (match) {
          await tx
            .update(payments)
            .set({ needsReview: true, updatedAt: new Date() })
            .where(eq(payments.id, match.paymentId));
        }
      }
    });
    result.updated++;
    if (known.restaurantId) result.restaurantIds.add(known.restaurantId);
  }
  return result;
}

// ---------- import job ----------

/**
 * Every 10 minutes (worker): for each merchant with connected terminals and an adapter, read new
 * transactions since the cursor (with overlap), store them and match. One merchant failing does
 * not stop the others; the error is kept on its credentials row.
 */
export async function runTerminalImport(
  db: Db,
  providers: TerminalProviders,
  encryptionKey: Buffer,
  now = new Date(),
) {
  const connected = await db
    .select({ merchantId: posDevices.merchantId, provider: posDevices.provider })
    .from(posDevices)
    .where(and(eq(posDevices.status, 'verified'), isNotNull(posDevices.terminalId)))
    .groupBy(posDevices.merchantId, posDevices.provider);
  const summary = { merchants: 0, stored: 0, matched: 0, failed: 0 };
  for (const { merchantId, provider: name } of connected) {
    const provider = providers.get(name);
    if (!provider) continue;
    summary.merchants++;
    const [cred] = await db
      .select()
      .from(posCredentials)
      .where(and(eq(posCredentials.merchantId, merchantId), eq(posCredentials.provider, name)));
    const from = cred?.importedUntil
      ? new Date(cred.importedUntil.getTime() - minutes(IMPORT_OVERLAP_MINUTES))
      : new Date(now.getTime() - IMPORT_FIRST_DAYS * 86_400_000);
    try {
      const terminalIds = (
        await db
          .select({ terminalId: posDevices.terminalId })
          .from(posDevices)
          .where(
            and(
              eq(posDevices.merchantId, merchantId),
              eq(posDevices.provider, name),
              eq(posDevices.status, 'verified'),
              isNotNull(posDevices.terminalId),
            ),
          )
      ).map((d) => d.terminalId!);
      const credentials = cred?.dataEnc
        ? (JSON.parse(decrypt(encryptionKey, cred.dataEnc)) as TerminalCredentials)
        : null;
      const txs = await provider.listTransactions({ credentials, terminalIds, from, to: now });
      const r = await ingestTransactions(db, name, txs, 'import');
      summary.stored += r.stored;
      for (const id of r.restaurantIds)
        summary.matched += (await autoMatchRestaurant(db, id, now)).matched;
      await upsertCursor(db, merchantId, name, {
        importedUntil: now,
        lastImportAt: now,
        lastError: null,
      });
    } catch (err) {
      summary.failed++;
      await upsertCursor(db, merchantId, name, {
        lastImportAt: now,
        lastError: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      });
    }
  }
  return summary;
}

async function upsertCursor(
  db: Db,
  merchantId: string,
  provider: string,
  set: { importedUntil?: Date; lastImportAt: Date; lastError: string | null },
) {
  await db
    .insert(posCredentials)
    .values({ merchantId, provider, ...set })
    .onConflictDoUpdate({
      target: [posCredentials.merchantId, posCredentials.provider],
      set: { ...set, updatedAt: new Date() },
    });
}

// ---------- list cursor ----------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const encodeTxCursor = (t: { occurredAt: Date; id: string }) =>
  Buffer.from(`${t.occurredAt.toISOString()}|${t.id}`).toString('base64url');
export function decodeTxCursor(cursor: string): { at: Date; id: string } | null {
  const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  const date = new Date(at ?? '');
  return id && UUID.test(id) && !Number.isNaN(date.getTime()) ? { at: date, id } : null;
}

// ---------- the service ----------

export interface MatchInfo {
  paymentId: string;
  orderId: string;
  orderNumber: string;
  matchType: MatchType;
  matchedBy: string | null;
  matchedAt: Date;
}

export interface Suggestion {
  paymentId: string;
  orderId: string;
  orderNumber: string;
  openOre: number;
  recordedAt: Date;
}

export function createTerminalService({
  db,
  providers,
  encryptionKey,
}: {
  db: Db;
  providers: TerminalProviders;
  encryptionKey: Buffer;
}) {
  async function txOf(restaurantId: string, id: string) {
    const [t] = await db
      .select()
      .from(terminalTransactions)
      .where(
        and(eq(terminalTransactions.id, id), eq(terminalTransactions.restaurantId, restaurantId)),
      );
    if (!t) throw Errors.notFound('Terminal transaction');
    return t;
  }

  async function matchesOf(txIds: string[]) {
    const out = new Map<string, MatchInfo>();
    if (!txIds.length) return out;
    const rows = await db
      .select({
        m: paymentMatches,
        orderId: restaurantOrders.id,
        orderNumber: restaurantOrders.orderNumber,
      })
      .from(paymentMatches)
      .innerJoin(payments, eq(payments.id, paymentMatches.paymentId))
      .innerJoin(restaurantOrders, eq(restaurantOrders.id, payments.restaurantOrderId))
      .where(inArray(paymentMatches.terminalTransactionId, txIds));
    for (const r of rows) {
      out.set(r.m.terminalTransactionId, {
        paymentId: r.m.paymentId,
        orderId: r.orderId,
        orderNumber: r.orderNumber,
        matchType: r.m.matchType,
        matchedBy: r.m.matchedBy,
        matchedAt: r.m.createdAt,
      });
    }
    return out;
  }

  /** Payments of the restaurant with this much terminal amount still open, near the time. */
  async function suggestionsFor(t: TerminalTransaction): Promise<Suggestion[]> {
    const window = minutes(SUGGESTION_WINDOW_MINUTES);
    const rows = await db
      .select({
        paymentId: payments.id,
        orderId: restaurantOrders.id,
        orderNumber: restaurantOrders.orderNumber,
        recordedAt: sql<Date>`max(${paymentTransactions.createdAt})`.mapWith(
          (v: string | Date) => new Date(v),
        ),
      })
      .from(paymentTransactions)
      .innerJoin(payments, eq(payments.id, paymentTransactions.paymentId))
      .innerJoin(restaurantOrders, eq(restaurantOrders.id, payments.restaurantOrderId))
      .where(
        and(
          eq(paymentTransactions.restaurantId, t.restaurantId!),
          eq(paymentTransactions.type, 'terminal_collection'),
          gte(paymentTransactions.createdAt, new Date(t.occurredAt.getTime() - window)),
          lte(paymentTransactions.createdAt, new Date(t.occurredAt.getTime() + window)),
        ),
      )
      .groupBy(payments.id, restaurantOrders.id, restaurantOrders.orderNumber)
      .limit(50);
    const amounts = await terminalAmounts(
      db,
      rows.map((r) => r.paymentId),
    );
    return rows
      .map((r) => ({ ...r, openOre: amounts.get(r.paymentId)!.openOre }))
      .filter((r) => r.openOre >= t.amountOre)
      .sort(
        (a, b) =>
          Number(b.openOre === t.amountOre) - Number(a.openOre === t.amountOre) ||
          Math.abs(a.recordedAt.getTime() - t.occurredAt.getTime()) -
            Math.abs(b.recordedAt.getTime() - t.occurredAt.getTime()),
      )
      .slice(0, SUGGESTIONS_MAX);
  }

  return {
    /** POST /webhooks/pos/:provider: verified by the adapter, stored once, matched. */
    async webhook(
      providerName: string,
      rawBody: Buffer,
      headers: Record<string, string | undefined>,
    ) {
      const provider = providers.get(providerName);
      if (!provider) throw Errors.notFound('Provider');
      const txs = provider.verifyWebhook(rawBody, headers);
      if (!txs) throw PosErrors.webhookRejected();
      const r = await ingestTransactions(db, providerName, txs, 'webhook');
      let matched = 0;
      for (const id of r.restaurantIds) matched += (await autoMatchRestaurant(db, id)).matched;
      return {
        received: txs.length,
        stored: r.stored,
        updated: r.updated,
        ignored: r.ignored,
        matched,
      };
    },

    /** POST /merchant/pos-devices/:id/connect (owner): the vendor's terminal id and access. */
    async connect(
      merchantId: string,
      deviceId: string,
      body: {
        terminalId: string;
        restaurantId?: string | undefined;
        credentials?: TerminalCredentials | undefined;
      },
      ctx: AuditContext,
    ) {
      const [device] = await db
        .select()
        .from(posDevices)
        .where(and(eq(posDevices.id, deviceId), eq(posDevices.merchantId, merchantId)));
      if (!device) throw Errors.notFound('Terminal');
      if (device.status !== 'verified') throw PosErrors.deviceNotVerified();
      const provider = providers.get(device.provider);
      if (!provider) throw PosErrors.providerUnsupported(device.provider);
      const restaurantId = body.restaurantId ?? device.restaurantId;
      if (!restaurantId) throw PosErrors.deviceNoRestaurant();
      const [restaurant] = await db
        .select({ id: restaurants.id })
        .from(restaurants)
        .where(and(eq(restaurants.id, restaurantId), eq(restaurants.merchantId, merchantId)));
      if (!restaurant) throw Errors.notFound('Restaurant');
      const [taken] = await db
        .select({ id: posDevices.id })
        .from(posDevices)
        .where(
          and(
            eq(posDevices.provider, device.provider),
            eq(posDevices.terminalId, body.terminalId),
            sql`${posDevices.id} <> ${device.id}`,
            sql`${posDevices.status} <> 'rejected'`,
          ),
        );
      if (taken) throw PosErrors.terminalTaken();
      if (body.credentials && provider.validateCredentials) {
        if (!(await provider.validateCredentials(body.credentials)))
          throw PosErrors.credentialsInvalid();
      }
      const saveConnection = () => {
        return db.transaction(async (tx) => {
          const [updated] = await tx
            .update(posDevices)
            .set({ terminalId: body.terminalId, restaurantId, updatedAt: new Date() })
            .where(eq(posDevices.id, device.id))
            .returning();
          if (body.credentials) {
            const dataEnc = encrypt(encryptionKey, JSON.stringify(body.credentials));
            await tx
              .insert(posCredentials)
              .values({ merchantId, provider: device.provider, dataEnc })
              .onConflictDoUpdate({
                target: [posCredentials.merchantId, posCredentials.provider],
                set: { dataEnc, lastError: null, updatedAt: new Date() },
              });
          }
          await recordAudit(tx, ctx, {
            action: 'pos.connected',
            entity: 'pos_device',
            entityId: device.id,
            merchantId,
            restaurantId,
            before: { terminalId: device.terminalId, restaurantId: device.restaurantId },
            // Never the credentials themselves.
            after: {
              terminalId: body.terminalId,
              restaurantId,
              credentials: body.credentials ? 'updated' : 'unchanged',
            },
          });
          return updated!;
        });
      };
      try {
        return await saveConnection();
      } catch (err) {
        if (getPgErrorCode(err) === '23505') throw PosErrors.terminalTaken();
        throw err;
      }
    },

    /** GET …/terminal-transactions?matched&from&to&cursor: newest first; open ones with suggestions. */
    async list(
      restaurantId: string,
      query: {
        matched?: boolean | undefined;
        from?: Date | undefined;
        to?: Date | undefined;
        cursor?: string | undefined;
      },
    ) {
      const where: SQL[] = [eq(terminalTransactions.restaurantId, restaurantId)];
      if (query.from) where.push(gte(terminalTransactions.occurredAt, query.from));
      if (query.to) where.push(lt(terminalTransactions.occurredAt, query.to));
      if (query.matched !== undefined) {
        const exists = sql`exists (select 1 from ${paymentMatches} where ${paymentMatches.terminalTransactionId} = ${terminalTransactions.id})`;
        where.push(query.matched ? exists : sql`not ${exists}`);
      }
      const after = query.cursor ? decodeTxCursor(query.cursor) : null;
      if (after) {
        where.push(
          or(
            lt(terminalTransactions.occurredAt, after.at),
            and(
              eq(terminalTransactions.occurredAt, after.at),
              lt(terminalTransactions.id, after.id),
            ),
          )!,
        );
      }
      const rows = await db
        .select()
        .from(terminalTransactions)
        .where(and(...where))
        .orderBy(desc(terminalTransactions.occurredAt), desc(terminalTransactions.id))
        .limit(TERMINAL_TX_PAGE_SIZE + 1);
      const items = rows.slice(0, TERMINAL_TX_PAGE_SIZE);
      const matches = await matchesOf(items.map((t) => t.id));
      const out = [];
      for (const t of items) {
        const match = matches.get(t.id) ?? null;
        out.push({
          tx: t,
          match,
          suggestions: !match && t.status === 'approved' ? await suggestionsFor(t) : [],
        });
      }
      return {
        items: out,
        nextCursor: rows.length > TERMINAL_TX_PAGE_SIZE ? encodeTxCursor(items.at(-1)!) : null,
      };
    },

    /** POST …/:id/match {paymentId | orderId}: a person confirms which order it paid. */
    async match(
      restaurantId: string,
      id: string,
      body: { paymentId?: string | undefined; orderId?: string | undefined },
      ctx: AuditContext,
    ) {
      const t = await txOf(restaurantId, id);
      if (t.status !== 'approved') throw PosErrors.notMatchable(t.status);
      const [payment] = await db
        .select({ id: payments.id })
        .from(payments)
        .where(
          and(
            eq(payments.restaurantId, restaurantId),
            body.paymentId
              ? eq(payments.id, body.paymentId)
              : eq(payments.restaurantOrderId, body.orderId!),
          ),
        );
      if (!payment) throw Errors.notFound('Payment');
      // F30 C: the match and its audit entry commit together (or neither does).
      const m = await link(db, t, payment.id, 'manual', ctx.actorUserId ?? null, (tx) =>
        recordAudit(tx, ctx, {
          action: 'terminal.matched',
          entity: 'terminal_transaction',
          entityId: t.id,
          restaurantId,
          after: { paymentId: payment.id, amountOre: t.amountOre },
        }),
      );
      return { tx: t, match: (await matchesOf([t.id])).get(t.id) ?? null, matchRow: m };
    },

    /** POST …/:id/unmatch: removes the link; the automatic matcher leaves it alone afterwards. */
    async unmatch(restaurantId: string, id: string, ctx: AuditContext) {
      const t = await txOf(restaurantId, id);
      return db.transaction(async (tx) => {
        const removed = await tx
          .delete(paymentMatches)
          .where(eq(paymentMatches.terminalTransactionId, t.id))
          .returning();
        if (!removed.length) throw PosErrors.notMatched();
        const [updated] = await tx
          .update(terminalTransactions)
          .set({ autoMatchDisabled: true, updatedAt: new Date() })
          .where(eq(terminalTransactions.id, t.id))
          .returning();
        await recordAudit(tx, ctx, {
          action: 'terminal.unmatched',
          entity: 'terminal_transaction',
          entityId: t.id,
          restaurantId,
          before: { paymentId: removed[0]!.paymentId, matchType: removed[0]!.matchType },
        });
        return updated!;
      });
    },
  };
}

export type TerminalService = ReturnType<typeof createTerminalService>;
