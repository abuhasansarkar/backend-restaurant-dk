import { and, asc, desc, eq, gt, inArray, or, type SQL } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { merchantMemberships, merchants, restaurants, type Merchant } from '../models/merchants.js';
import {
  merchantApplications,
  posDevices,
  termsAcceptances,
  type ApplicationStatus,
} from '../models/onboarding.js';
import { users } from '../models/users.js';
import { decodeCursor, encodeCursor } from '../utils/cursor.js';
import { AppError, Errors } from '../utils/errors.js';
import type { AccessService } from './access.service.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import type { MembershipService } from './membership.service.js';
import { matchTerminal, MERCHANT_EVENTS } from './onboarding.service.js';
import { enqueueEvent } from './outbox.service.js';
import { runPosGraceCheck } from './pos-grace.service.js';

const Err = {
  notPending: () =>
    new AppError('APPLICATION_NOT_PENDING', 409, 'This application has already been decided'),
  cvrNotVerified: () =>
    new AppError(
      'CVR_NOT_VERIFIED',
      400,
      'The company was not verified in the CVR register: confirm it manually (cvrVerifiedManually)',
    ),
  noPosDevice: () =>
    new AppError('NO_POS_DEVICE', 400, 'At least one terminal must be verified to approve'),
  noteRequired: () =>
    new AppError(
      'NOTE_REQUIRED',
      400,
      'A terminal does not match our sales records: add a note explaining the approval',
    ),
  invalidCursor: () => new AppError('INVALID_CURSOR', 400, 'Invalid cursor'),
  badState: (message: string) => new AppError('INVALID_STATE', 409, message),
};

export interface ApproveInput {
  note?: string;
  cvrVerifiedManually?: boolean;
  rejectPosDeviceIds?: string[];
}

export function createAdminMerchantsService({
  db,
  access,
  memberships,
}: {
  db: Db;
  access: AccessService;
  memberships: MembershipService;
}) {
  async function lockApplication(tx: Parameters<Parameters<Db['transaction']>[0]>[0], id: string) {
    const [application] = await tx
      .select()
      .from(merchantApplications)
      .where(eq(merchantApplications.id, id))
      .limit(1)
      .for('update');
    if (!application) throw Errors.notFound('Application');
    if (application.status !== 'pending') throw Err.notPending();
    const [merchant] = await tx
      .select()
      .from(merchants)
      .where(eq(merchants.id, application.merchantId))
      .limit(1)
      .for('update');
    return { application, merchant: merchant! };
  }

  return {
    /** Oldest first, so the queue is worked in order. */
    async listApplications(q: { status?: ApplicationStatus; cursor?: string; limit: number }) {
      const conditions: SQL[] = [];
      if (q.status) conditions.push(eq(merchantApplications.status, q.status));
      if (q.cursor) {
        const c = decodeCursor(q.cursor);
        if (!c) throw Err.invalidCursor();
        conditions.push(
          or(
            gt(merchantApplications.createdAt, c.createdAt),
            and(eq(merchantApplications.createdAt, c.createdAt), gt(merchantApplications.id, c.id)),
          )!,
        );
      }
      const rows = await db
        .select({ application: merchantApplications, merchant: merchants })
        .from(merchantApplications)
        .innerJoin(merchants, eq(merchants.id, merchantApplications.merchantId))
        .where(and(...conditions))
        .orderBy(asc(merchantApplications.createdAt), asc(merchantApplications.id))
        .limit(q.limit + 1);
      const page = rows.slice(0, q.limit);
      const last = page.at(-1)?.application;
      return { items: page, nextCursor: rows.length > q.limit && last ? encodeCursor(last) : null };
    },

    /** Everything a sales admin needs to decide, with terminal matches re-checked live. */
    async getApplication(id: string) {
      const [row] = await db
        .select({ application: merchantApplications, merchant: merchants, applicant: users })
        .from(merchantApplications)
        .innerJoin(merchants, eq(merchants.id, merchantApplications.merchantId))
        .innerJoin(users, eq(users.id, merchantApplications.submittedBy))
        .where(eq(merchantApplications.id, id))
        .limit(1);
      if (!row) throw Errors.notFound('Application');
      const devices = await db
        .select()
        .from(posDevices)
        .where(eq(posDevices.merchantId, row.merchant.id))
        .orderBy(posDevices.createdAt);
      const devicesWithMatch = await Promise.all(
        devices.map(async (d) => ({
          ...d,
          currentMatch: await matchTerminal(db, d, row.merchant.cvr),
        })),
      );
      const [terms] = await db
        .select()
        .from(termsAcceptances)
        .where(eq(termsAcceptances.merchantId, row.merchant.id))
        .orderBy(desc(termsAcceptances.acceptedAt))
        .limit(1);
      return { ...row, devices: devicesWithMatch, terms: terms ?? null };
    },

    async approve(id: string, input: ApproveInput, ctx: AuditContext) {
      const result = await db.transaction(async (tx) => {
        const { application, merchant } = await lockApplication(tx, id);
        if (!merchant.cvrVerified && !input.cvrVerifiedManually) throw Err.cvrNotVerified();

        const rejectIds = new Set(input.rejectPosDeviceIds ?? []);
        const pending = await tx
          .select()
          .from(posDevices)
          .where(and(eq(posDevices.merchantId, merchant.id), eq(posDevices.status, 'pending')));
        const toVerify = pending.filter((d) => !rejectIds.has(d.id));
        const toReject = pending.filter((d) => rejectIds.has(d.id));
        if (toVerify.length === 0) throw Err.noPosDevice();

        const matches: Awaited<ReturnType<typeof matchTerminal>>[] = [];
        for (const d of toVerify) matches.push(await matchTerminal(tx, d, merchant.cvr));
        if (matches.some((m) => m !== 'match') && !input.note?.trim()) throw Err.noteRequired();

        const now = new Date();
        await tx
          .update(posDevices)
          .set({ status: 'verified', verifiedAt: now })
          .where(
            inArray(
              posDevices.id,
              toVerify.map((d) => d.id),
            ),
          );
        if (toReject.length > 0) {
          await tx
            .update(posDevices)
            .set({ status: 'rejected', statusReason: 'rejected_at_review' })
            .where(
              inArray(
                posDevices.id,
                toReject.map((d) => d.id),
              ),
            );
        }
        await tx
          .update(merchants)
          .set({ status: 'verified', verifiedAt: now, cvrVerified: true, posGraceStartedAt: null })
          .where(eq(merchants.id, merchant.id));
        await tx
          .update(merchantApplications)
          .set({
            status: 'approved',
            reviewedBy: ctx.actorUserId ?? null,
            reviewedAt: now,
            reason: input.note?.trim() || null,
          })
          .where(eq(merchantApplications.id, application.id));

        await enqueueEvent(tx, {
          aggregate: 'merchant',
          aggregateId: merchant.id,
          eventType: MERCHANT_EVENTS.approved,
          payload: { merchantId: merchant.id, applicationId: application.id },
        });
        await recordAudit(tx, ctx, {
          action: 'merchant.approved',
          entity: 'merchant',
          entityId: merchant.id,
          merchantId: merchant.id,
          before: { status: merchant.status, cvrVerified: merchant.cvrVerified },
          after: { status: 'verified', cvrVerified: true },
          reason: input.note?.trim() || null,
          metadata: {
            applicationId: application.id,
            verifiedPosDevices: toVerify.map((d, i) => ({ id: d.id, match: matches[i] })),
            rejectedPosDevices: toReject.map((d) => d.id),
            cvrVerifiedManually: !merchant.cvrVerified,
          },
        });
        return { merchantId: merchant.id };
      });
      await access.invalidateMerchant(result.merchantId);
      return this.getApplication(id);
    },

    /** Rejects the application; the applicant is released so they can apply again. */
    async reject(id: string, reason: string, ctx: AuditContext) {
      const released = await db.transaction(async (tx) => {
        const { application, merchant } = await lockApplication(tx, id);
        const now = new Date();
        await tx
          .update(posDevices)
          .set({ status: 'rejected', statusReason: 'application_rejected' })
          .where(and(eq(posDevices.merchantId, merchant.id), eq(posDevices.status, 'pending')));
        await tx.update(merchants).set({ status: 'rejected' }).where(eq(merchants.id, merchant.id));
        await tx
          .update(merchantApplications)
          .set({ status: 'rejected', reviewedBy: ctx.actorUserId ?? null, reviewedAt: now, reason })
          .where(eq(merchantApplications.id, application.id));
        const userIds = await memberships.removeAllMembersInTx(tx, merchant.id, ctx);
        await enqueueEvent(tx, {
          aggregate: 'merchant',
          aggregateId: merchant.id,
          eventType: MERCHANT_EVENTS.rejected,
          payload: { merchantId: merchant.id, applicationId: application.id },
        });
        await recordAudit(tx, ctx, {
          action: 'merchant.rejected',
          entity: 'merchant',
          entityId: merchant.id,
          merchantId: merchant.id,
          before: { status: merchant.status },
          after: { status: 'rejected' },
          reason,
          metadata: { applicationId: application.id },
        });
        return userIds;
      });
      await access.invalidateUsers(released);
      return this.getApplication(id);
    },

    /** Suspends a verified merchant: its live and paused restaurants become suspended. */
    async suspend(merchantId: string, reason: string, ctx: AuditContext) {
      await db.transaction(async (tx) => {
        const merchant = await lockMerchant(tx, merchantId);
        if (merchant.status !== 'verified')
          throw Err.badState('Only verified merchants can be suspended');
        await tx.update(merchants).set({ status: 'suspended' }).where(eq(merchants.id, merchantId));
        const affected = await tx
          .update(restaurants)
          .set({ status: 'suspended' })
          .where(
            and(
              eq(restaurants.merchantId, merchantId),
              inArray(restaurants.status, ['live', 'paused']),
            ),
          )
          .returning({ id: restaurants.id });
        await enqueueEvent(tx, {
          aggregate: 'merchant',
          aggregateId: merchantId,
          eventType: MERCHANT_EVENTS.suspended,
          payload: { merchantId, reason },
        });
        await recordAudit(tx, ctx, {
          action: 'merchant.suspended',
          entity: 'merchant',
          entityId: merchantId,
          merchantId,
          before: { status: 'verified' },
          after: { status: 'suspended' },
          reason,
          metadata: { suspendedRestaurants: affected.map((r) => r.id) },
        });
      });
      await access.invalidateMerchant(merchantId);
    },

    /** Reinstates a suspended merchant. Restaurants come back paused; owners resume them. */
    async reinstate(merchantId: string, reason: string, ctx: AuditContext) {
      await db.transaction(async (tx) => {
        const merchant = await lockMerchant(tx, merchantId);
        if (merchant.status !== 'suspended') throw Err.badState('The merchant is not suspended');
        await tx.update(merchants).set({ status: 'verified' }).where(eq(merchants.id, merchantId));
        const affected = await tx
          .update(restaurants)
          .set({ status: 'paused' })
          .where(and(eq(restaurants.merchantId, merchantId), eq(restaurants.status, 'suspended')))
          .returning({ id: restaurants.id });
        await enqueueEvent(tx, {
          aggregate: 'merchant',
          aggregateId: merchantId,
          eventType: MERCHANT_EVENTS.reinstated,
          payload: { merchantId },
        });
        await recordAudit(tx, ctx, {
          action: 'merchant.reinstated',
          entity: 'merchant',
          entityId: merchantId,
          merchantId,
          before: { status: 'suspended' },
          after: { status: 'verified' },
          reason,
          metadata: { pausedRestaurants: affected.map((r) => r.id) },
        });
      });
      await access.invalidateMerchant(merchantId);
    },

    /** Terminal returned or no longer used (D7). Starts the grace period if it was the last one. */
    async setPosDeviceActive(deviceId: string, active: boolean, reason: string, ctx: AuditContext) {
      const device = await db.transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(posDevices)
          .where(eq(posDevices.id, deviceId))
          .limit(1)
          .for('update');
        if (!current) throw Errors.notFound('Terminal');
        const from = active ? 'inactive' : 'verified';
        if (current.status !== from) throw Err.badState(`The terminal is ${current.status}`);
        const [updated] = await tx
          .update(posDevices)
          .set({ status: active ? 'verified' : 'inactive', statusReason: reason })
          .where(eq(posDevices.id, deviceId))
          .returning();
        await recordAudit(tx, ctx, {
          action: active ? 'pos.reactivated' : 'pos.deactivated',
          entity: 'pos_device',
          entityId: deviceId,
          merchantId: current.merchantId,
          before: { status: current.status },
          after: { status: updated!.status },
          reason,
        });
        return updated!;
      });
      await runPosGraceCheck(db, access, { merchantId: device.merchantId });
      return device;
    },

    /** Owners of a merchant (for notifications). */
    async owners(merchantId: string) {
      return db
        .select({ user: users })
        .from(merchantMemberships)
        .innerJoin(users, eq(users.id, merchantMemberships.userId))
        .where(
          and(
            eq(merchantMemberships.merchantId, merchantId),
            eq(merchantMemberships.isOwner, true),
            eq(merchantMemberships.status, 'active'),
          ),
        );
    },
  };

  async function lockMerchant(
    tx: Parameters<Parameters<Db['transaction']>[0]>[0],
    id: string,
  ): Promise<Merchant> {
    const [merchant] = await tx
      .select()
      .from(merchants)
      .where(eq(merchants.id, id))
      .limit(1)
      .for('update');
    if (!merchant) throw Errors.notFound('Merchant');
    return merchant;
  }
}

export type AdminMerchantsService = ReturnType<typeof createAdminMerchantsService>;
