import { and, eq, exists, isNotNull, isNull, lte, not, sql } from 'drizzle-orm';
import { POS_GRACE_DAYS } from '../config/onboarding.js';
import type { Db } from '../config/db.js';
import { merchants, restaurants } from '../models/merchants.js';
import { posDevices } from '../models/onboarding.js';
import type { AccessService } from './access.service.js';
import { recordAudit, SYSTEM_ACTOR } from './audit.service.js';
import { MERCHANT_EVENTS } from './onboarding.service.js';
import { enqueueEvent } from './outbox.service.js';

/**
 * D7 (F05 §3): a verified merchant without any verified terminal gets a 30-day grace period
 * (owner notified), after which its live restaurants are paused. A verified terminal ends it.
 * Idempotent; the worker runs it hourly. Going live again requires a verified terminal (F05 check).
 */
export async function runPosGraceCheck(
  db: Db,
  access: AccessService,
  { now = new Date(), merchantId }: { now?: Date; merchantId?: string } = {},
) {
  const hasVerifiedDevice = exists(
    db
      .select({ one: sql`1` })
      .from(posDevices)
      .where(and(eq(posDevices.merchantId, merchants.id), eq(posDevices.status, 'verified'))),
  );
  const scope = merchantId ? eq(merchants.id, merchantId) : undefined;
  const result = { started: 0, cleared: 0, expired: 0 };
  const touched = new Set<string>();

  // 1. A terminal is verified again: end the grace period.
  const cleared = await db
    .update(merchants)
    .set({ posGraceStartedAt: null })
    .where(and(isNotNull(merchants.posGraceStartedAt), hasVerifiedDevice, scope))
    .returning({ id: merchants.id });
  result.cleared = cleared.length;

  // 2. No verified terminal left: start the grace period and notify the owner.
  const starting = await db
    .select({ id: merchants.id })
    .from(merchants)
    .where(
      and(
        eq(merchants.status, 'verified'),
        isNull(merchants.posGraceStartedAt),
        not(hasVerifiedDevice),
        scope,
      ),
    );
  for (const { id } of starting) {
    await db.transaction(async (tx) => {
      const deadline = new Date(now.getTime() + POS_GRACE_DAYS * 24 * 3600 * 1000);
      await tx.update(merchants).set({ posGraceStartedAt: now }).where(eq(merchants.id, id));
      await enqueueEvent(tx, {
        aggregate: 'merchant',
        aggregateId: id,
        eventType: MERCHANT_EVENTS.posGraceStarted,
        payload: { merchantId: id, deadline: deadline.toISOString() },
      });
      await recordAudit(tx, SYSTEM_ACTOR, {
        action: 'merchant.pos_grace_started',
        entity: 'merchant',
        entityId: id,
        merchantId: id,
        metadata: { deadline: deadline.toISOString() },
      });
    });
    result.started++;
  }

  // 3. Grace period over: pause live restaurants (once).
  const expiredBefore = new Date(now.getTime() - POS_GRACE_DAYS * 24 * 3600 * 1000);
  const expired = await db
    .select({ id: merchants.id })
    .from(merchants)
    .where(
      and(
        eq(merchants.status, 'verified'),
        lte(merchants.posGraceStartedAt, expiredBefore),
        not(hasVerifiedDevice),
        scope,
      ),
    );
  for (const { id } of expired) {
    const paused = await db.transaction(async (tx) => {
      const rows = await tx
        .update(restaurants)
        .set({ status: 'paused' })
        .where(and(eq(restaurants.merchantId, id), eq(restaurants.status, 'live')))
        .returning({ id: restaurants.id });
      if (rows.length === 0) return 0;
      for (const r of rows) {
        await recordAudit(tx, SYSTEM_ACTOR, {
          action: 'restaurant.auto_paused',
          entity: 'restaurant',
          entityId: r.id,
          merchantId: id,
          restaurantId: r.id,
          before: { status: 'live' },
          after: { status: 'paused' },
          reason: 'no_verified_pos_terminal',
        });
      }
      await enqueueEvent(tx, {
        aggregate: 'merchant',
        aggregateId: id,
        eventType: MERCHANT_EVENTS.posGraceExpired,
        payload: { merchantId: id, restaurantIds: rows.map((r) => r.id) },
      });
      return rows.length;
    });
    if (paused > 0) {
      result.expired++;
      touched.add(id);
    }
  }

  for (const id of touched) await access.invalidateMerchant(id);
  return result;
}
