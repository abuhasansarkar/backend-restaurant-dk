import { and, desc, eq, gt, isNull, type SQL } from 'drizzle-orm';
import { SUPPORT_SESSION_MINUTES, SUPPORT_SESSION_STARTED } from '../config/admin.js';
import type { Db } from '../config/db.js';
import { supportSessions, type SupportSession } from '../models/admin.js';
import { restaurants } from '../models/merchants.js';
import { users } from '../models/users.js';
import { Errors } from '../utils/errors.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { enqueueEvent } from './outbox.service.js';

/*
 * "Act as support" (F21 §3). An admin starts a 30-minute session for one restaurant with a
 * reason; merchant routes then accept the session id in `X-Support-Session` (see tenantScope).
 * Starting a new one for the same restaurant ends the admin's previous one. The owners are told,
 * and the start, the end and every change made in it are in the merchant's activity log.
 */

export function createSupportSessionService({ db }: { db: Db }) {
  return {
    async start(
      adminUserId: string,
      body: { restaurantId: string; reason: string },
      ctx: AuditContext,
      now = new Date(),
    ): Promise<SupportSession> {
      return db.transaction(async (tx) => {
        const [restaurant] = await tx
          .select({ id: restaurants.id, merchantId: restaurants.merchantId })
          .from(restaurants)
          .where(eq(restaurants.id, body.restaurantId))
          .limit(1);
        if (!restaurant) throw Errors.notFound('Restaurant');
        await tx
          .update(supportSessions)
          .set({ endedAt: now })
          .where(
            and(
              eq(supportSessions.adminUserId, adminUserId),
              eq(supportSessions.restaurantId, restaurant.id),
              isNull(supportSessions.endedAt),
              gt(supportSessions.expiresAt, now),
            ),
          );
        const expiresAt = new Date(now.getTime() + SUPPORT_SESSION_MINUTES * 60_000);
        const [session] = await tx
          .insert(supportSessions)
          .values({
            adminUserId,
            restaurantId: restaurant.id,
            merchantId: restaurant.merchantId,
            reason: body.reason,
            startedAt: now,
            expiresAt,
          })
          .returning();
        await recordAudit(tx, ctx, {
          action: 'admin.support_session_started',
          entity: 'support_session',
          entityId: session!.id,
          merchantId: restaurant.merchantId,
          restaurantId: restaurant.id,
          reason: body.reason,
          metadata: { expiresAt: expiresAt.toISOString() },
        });
        await enqueueEvent(tx, {
          aggregate: 'support_session',
          aggregateId: session!.id,
          eventType: SUPPORT_SESSION_STARTED,
          payload: {
            sessionId: session!.id,
            restaurantId: restaurant.id,
            merchantId: restaurant.merchantId,
            adminUserId,
            reason: body.reason,
            expiresAt: expiresAt.toISOString(),
          },
        });
        return session!;
      });
    },

    /** Ends a session (the admin's own; super admins may end anyone's). Ending twice is fine. */
    async end(
      actor: { userId: string; isSuper: boolean },
      id: string,
      ctx: AuditContext,
      now = new Date(),
    ): Promise<SupportSession> {
      return db.transaction(async (tx) => {
        const [session] = await tx
          .select()
          .from(supportSessions)
          .where(eq(supportSessions.id, id))
          .limit(1)
          .for('update');
        if (!session || (session.adminUserId !== actor.userId && !actor.isSuper)) {
          throw Errors.notFound('Support session');
        }
        if (session.endedAt || session.expiresAt <= now) return session;
        const [ended] = await tx
          .update(supportSessions)
          .set({ endedAt: now })
          .where(eq(supportSessions.id, id))
          .returning();
        await recordAudit(tx, ctx, {
          action: 'admin.support_session_ended',
          entity: 'support_session',
          entityId: id,
          merchantId: session.merchantId,
          restaurantId: session.restaurantId,
        });
        return ended!;
      });
    },

    /** Sessions, newest first: still active ones only by default; the admin's own unless `all`. */
    async list(
      actorUserId: string,
      query: { all: boolean; active: boolean; restaurantId?: string | undefined },
      now = new Date(),
    ) {
      const where: SQL[] = [];
      if (!query.all) where.push(eq(supportSessions.adminUserId, actorUserId));
      if (query.active) {
        where.push(isNull(supportSessions.endedAt), gt(supportSessions.expiresAt, now));
      }
      if (query.restaurantId) where.push(eq(supportSessions.restaurantId, query.restaurantId));
      return db
        .select({
          session: supportSessions,
          restaurantName: restaurants.name,
          adminEmail: users.email,
        })
        .from(supportSessions)
        .innerJoin(restaurants, eq(restaurants.id, supportSessions.restaurantId))
        .innerJoin(users, eq(users.id, supportSessions.adminUserId))
        .where(where.length ? and(...where) : undefined)
        .orderBy(desc(supportSessions.startedAt))
        .limit(100);
    },
  };
}

export type SupportSessionService = ReturnType<typeof createSupportSessionService>;
