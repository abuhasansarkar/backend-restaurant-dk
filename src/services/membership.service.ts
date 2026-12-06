import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { roleHasPermission } from '../config/permissions.js';
import { refreshTokens } from '../models/auth.js';
import {
  merchantMemberships,
  merchants,
  membershipRestaurantRoles,
  type MembershipStatus,
  type StaffRole,
} from '../models/merchants.js';
import { users } from '../models/users.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors, getPgErrorCode } from '../utils/errors.js';
import type { AccessService, MerchantAccess } from './access.service.js';
import { recordAudit, SYSTEM_ACTOR, type AuditContext } from './audit.service.js';
import { releaseDriverTasks } from './delivery.service.js';
import { enqueueEvent } from './outbox.service.js';

export const MEMBERSHIP_EVENTS = {
  changed: 'membership.changed',
} as const;

export interface AddMemberInput {
  merchantId: string;
  userId: string;
  isOwner?: boolean;
  roles?: readonly RoleGrant[];
}

export interface RoleGrant {
  restaurantId: string;
  role: StaffRole;
}

const sortGrants = (grants: readonly RoleGrant[]) =>
  [...grants]
    .map((g) => ({ restaurantId: g.restaurantId, role: g.role }))
    .sort((a, b) => `${a.restaurantId}:${a.role}`.localeCompare(`${b.restaurantId}:${b.role}`));

const Err = {
  memberElsewhere: () =>
    new AppError('MEMBER_OF_OTHER_MERCHANT', 409, 'This person already works for another merchant'),
  restaurantNotInMerchant: () =>
    new AppError('RESTAURANT_NOT_IN_MERCHANT', 400, 'Restaurant does not belong to this merchant'),
  ownerProtected: () =>
    new AppError('OWNER_PROTECTED', 403, 'Only an owner can change or remove an owner'),
  lastOwner: () => new AppError('LAST_OWNER', 409, 'A merchant must keep at least one owner'),
  outsideScope: () =>
    new AppError('FORBIDDEN', 403, 'You can only manage staff of restaurants you manage'),
  managerProtected: () =>
    new AppError(
      'MANAGER_PROTECTED',
      403,
      'Only an owner can grant the manager role or manage managers',
    ),
  self: () => new AppError('CANNOT_CHANGE_SELF', 409, 'You cannot deactivate yourself'),
  deviceRoles: () =>
    new AppError(
      'DEVICE_ROLES_FIXED',
      409,
      'A kitchen screen keeps its kitchen role; remove the device instead',
    ),
};

/**
 * Membership changes and their rules (F03 §3). HTTP endpoints for staff management come in F15;
 * onboarding (F05) uses `addMember` to create the first owner.
 *
 * Rules:
 * - A person has at most one active merchant membership (DB unique index).
 * - Roles only for restaurants of the same merchant (DB composite foreign keys).
 * - Only owners change or remove owners; the last owner cannot be removed or demoted.
 * - A non-owner manager only manages staff whose roles are all in restaurants they manage, never
 *   grants the manager role and never manages another manager (F15 §3).
 * - Deactivating keeps the roles (for a reactivation) and revokes every session of the person.
 * Every change emits `membership.changed` and bumps the access cache (effective next request).
 */
export function createMembershipService({ db, access }: { db: Db; access: AccessService }) {
  /** Restaurants in which the actor may manage staff. */
  const managedRestaurants = (actor: MerchantAccess) =>
    new Set(
      actor.restaurants
        .filter((r) => r.roles.some((role) => roleHasPermission(role, 'staff.write')))
        .map((r) => r.id),
    );

  function assertCanGrant(actor: MerchantAccess, grants: readonly RoleGrant[]) {
    if (actor.isOwner) return;
    if (grants.some((g) => g.role === 'manager')) throw Err.managerProtected();
    const managed = managedRestaurants(actor);
    if (grants.some((g) => !managed.has(g.restaurantId))) throw Err.outsideScope();
  }

  async function loadTarget(
    tx: DbOrTx,
    actor: MerchantAccess,
    membershipId: string,
    status: MembershipStatus = 'active',
  ) {
    const [target] = await tx
      .select()
      .from(merchantMemberships)
      .where(
        and(
          eq(merchantMemberships.id, membershipId),
          // Tenant filter: never touch another merchant's membership (404, not 403).
          eq(merchantMemberships.merchantId, actor.merchantId),
          eq(merchantMemberships.status, status),
        ),
      )
      .limit(1)
      .for('update');
    if (!target) throw Errors.notFound('Staff member');
    return target;
  }

  async function assertCanManage(
    tx: DbOrTx,
    actor: MerchantAccess,
    target: { id: string; isOwner: boolean },
  ) {
    if (target.isOwner && !actor.isOwner) throw Err.ownerProtected();
    if (actor.isOwner) return;
    const current = await tx
      .select({
        restaurantId: membershipRestaurantRoles.restaurantId,
        role: membershipRestaurantRoles.role,
      })
      .from(membershipRestaurantRoles)
      .where(eq(membershipRestaurantRoles.membershipId, target.id));
    if (current.some((r) => r.role === 'manager')) throw Err.managerProtected();
    const managed = managedRestaurants(actor);
    if (current.some((r) => !managed.has(r.restaurantId))) throw Err.outsideScope();
  }

  /** Serialises owner changes per merchant, then counts the remaining active owners. */
  async function assertNotLastOwner(tx: DbOrTx, merchantId: string, membershipId: string) {
    await tx.execute(
      sql`select 1 from ${merchants} where ${merchants.id} = ${merchantId} for update`,
    );
    const [row] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(merchantMemberships)
      .where(
        and(
          eq(merchantMemberships.merchantId, merchantId),
          eq(merchantMemberships.isOwner, true),
          eq(merchantMemberships.status, 'active'),
          sql`${merchantMemberships.id} <> ${membershipId}`,
        ),
      );
    if ((row?.count ?? 0) === 0) throw Err.lastOwner();
  }

  async function writeRoles(
    tx: DbOrTx,
    merchantId: string,
    membershipId: string,
    grants: readonly RoleGrant[],
  ) {
    await tx
      .delete(membershipRestaurantRoles)
      .where(eq(membershipRestaurantRoles.membershipId, membershipId));
    if (grants.length === 0) return;
    await tx
      .insert(membershipRestaurantRoles)
      .values(grants.map((g) => ({ membershipId, merchantId, ...g })))
      .onConflictDoNothing();
  }

  async function currentRoles(tx: DbOrTx, membershipId: string) {
    const rows = await tx
      .select({
        restaurantId: membershipRestaurantRoles.restaurantId,
        role: membershipRestaurantRoles.role,
      })
      .from(membershipRestaurantRoles)
      .where(eq(membershipRestaurantRoles.membershipId, membershipId));
    return sortGrants(rows);
  }

  async function isDevice(tx: DbOrTx, userId: string) {
    const [row] = await tx
      .select({ kind: users.kind })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return row?.kind === 'device';
  }

  /** Signs the person out everywhere (their next refresh fails; access tokens live ≤ 15 min). */
  async function revokeSessions(tx: DbOrTx, userIds: readonly string[]) {
    if (userIds.length === 0) return;
    await tx
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(inArray(refreshTokens.userId, [...userIds]), isNull(refreshTokens.revokedAt)));
  }

  /** Outbox event (sockets, cache) + audit entry, in the same transaction as the change. */
  async function changed(
    tx: DbOrTx,
    ctx: AuditContext,
    c: {
      merchantId: string;
      membershipId: string;
      userId: string;
      change: string;
      before: Record<string, unknown> | null;
      after: Record<string, unknown> | null;
    },
  ) {
    await enqueueEvent(tx, {
      aggregate: 'merchant',
      aggregateId: c.merchantId,
      eventType: MEMBERSHIP_EVENTS.changed,
      payload: { merchantId: c.merchantId, userId: c.userId, change: c.change },
    });
    await recordAudit(tx, ctx, {
      action: `staff.${c.change}`,
      entity: 'membership',
      entityId: c.membershipId,
      merchantId: c.merchantId,
      before: c.before,
      after: c.after,
      metadata: { userId: c.userId },
    });
  }

  function mapDbError(err: unknown): never {
    const code = getPgErrorCode(err);
    if (code === '23505') throw Err.memberElsewhere();
    if (code === '23503') throw Err.restaurantNotInMerchant();
    throw err;
  }

  async function addMemberInTx(
    tx: DbOrTx,
    input: AddMemberInput,
    ctx: AuditContext = SYSTEM_ACTOR,
  ): Promise<string> {
    const [row] = await tx
      .insert(merchantMemberships)
      .values({
        merchantId: input.merchantId,
        userId: input.userId,
        isOwner: input.isOwner ?? false,
      })
      .onConflictDoUpdate({
        target: [merchantMemberships.merchantId, merchantMemberships.userId],
        set: { status: 'active', isOwner: input.isOwner ?? false, updatedAt: new Date() },
      })
      .returning({ id: merchantMemberships.id });
    await writeRoles(tx, input.merchantId, row!.id, input.roles ?? []);
    await changed(tx, ctx, {
      merchantId: input.merchantId,
      membershipId: row!.id,
      userId: input.userId,
      change: 'added',
      before: null,
      after: { isOwner: input.isOwner ?? false, roles: sortGrants(input.roles ?? []) },
    });
    return row!.id;
  }

  return {
    /**
     * Adds a person to a merchant (system use: onboarding, accepted invites). Callers check who
     * is allowed to trigger it. Re-activates a previously removed membership.
     */
    async addMember(input: AddMemberInput, ctx: AuditContext = SYSTEM_ACTOR): Promise<string> {
      let membershipId: string;
      try {
        membershipId = await db.transaction((tx) => addMemberInTx(tx, input, ctx));
      } catch (err) {
        mapDbError(err);
      }
      await access.invalidateUsers([input.userId]);
      return membershipId;
    },

    /**
     * Same as addMember inside the caller's transaction (onboarding). The caller maps DB errors and
     * calls `access.invalidateUsers([userId])` after commit.
     */
    addMemberInTx,

    /**
     * Removes every active member of a merchant (application rejected). Returns their user ids so
     * the caller can invalidate the access cache after commit.
     */
    async removeAllMembersInTx(
      tx: DbOrTx,
      merchantId: string,
      ctx: AuditContext,
    ): Promise<string[]> {
      const members = await tx
        .update(merchantMemberships)
        .set({ status: 'removed', isOwner: false })
        .where(
          and(
            eq(merchantMemberships.merchantId, merchantId),
            eq(merchantMemberships.status, 'active'),
          ),
        )
        .returning({ id: merchantMemberships.id, userId: merchantMemberships.userId });
      for (const m of members) {
        await releaseDriverTasks(tx, {
          driverUserId: m.userId,
          merchantId,
          reason: 'driver_removed',
        });
        await writeRoles(tx, merchantId, m.id, []);
        await changed(tx, ctx, {
          merchantId,
          membershipId: m.id,
          userId: m.userId,
          change: 'removed',
          before: { status: 'active' },
          after: { status: 'removed' },
        });
      }
      return members.map((m) => m.userId);
    },

    mapDbError,
    revokeSessions,
    managedRestaurants,
    assertCanGrant,

    /** Replaces a member's restaurant roles. */
    async setRoles(
      actor: MerchantAccess,
      membershipId: string,
      grants: readonly RoleGrant[],
      ctx: AuditContext = SYSTEM_ACTOR,
    ) {
      assertCanGrant(actor, grants);
      let userId: string;
      try {
        userId = await db.transaction(async (tx) => {
          const target = await loadTarget(tx, actor, membershipId);
          await assertCanManage(tx, actor, target);
          if (await isDevice(tx, target.userId)) throw Err.deviceRoles();
          const before = await currentRoles(tx, target.id);
          await writeRoles(tx, actor.merchantId, target.id, grants);
          if (!target.isOwner) {
            // F16: deliveries in restaurants where they no longer drive go back to the restaurant.
            await releaseDriverTasks(tx, {
              driverUserId: target.userId,
              merchantId: actor.merchantId,
              keepRestaurantIds: grants
                .filter((g) => roleHasPermission(g.role, 'delivery.own'))
                .map((g) => g.restaurantId),
              reason: 'driver_role_removed',
            });
          }
          await changed(tx, ctx, {
            merchantId: actor.merchantId,
            membershipId: target.id,
            userId: target.userId,
            change: 'roles_changed',
            before: { roles: before },
            after: { roles: sortGrants(grants) },
          });
          return target.userId;
        });
      } catch (err) {
        mapDbError(err);
      }
      await access.invalidateUsers([userId]);
    },

    /** Grants or revokes owner status. Owners only; the last owner cannot be demoted. */
    async setOwner(
      actor: MerchantAccess,
      membershipId: string,
      isOwner: boolean,
      ctx: AuditContext = SYSTEM_ACTOR,
    ) {
      if (!actor.isOwner) throw Err.ownerProtected();
      const userId = await db.transaction(async (tx) => {
        const target = await loadTarget(tx, actor, membershipId);
        if (target.isOwner && !isOwner) await assertNotLastOwner(tx, actor.merchantId, target.id);
        await tx
          .update(merchantMemberships)
          .set({ isOwner })
          .where(eq(merchantMemberships.id, target.id));
        await changed(tx, ctx, {
          merchantId: actor.merchantId,
          membershipId: target.id,
          userId: target.userId,
          change: isOwner ? 'owner_granted' : 'owner_revoked',
          before: { isOwner: target.isOwner },
          after: { isOwner },
        });
        return target.userId;
      });
      await access.invalidateUsers([userId]);
    },

    /**
     * Deactivates a member (F15): access stops on the next request (cache bump), every session is
     * revoked and the worker disconnects their sockets. Roles are kept for a reactivation.
     */
    async deactivate(
      actor: MerchantAccess,
      membershipId: string,
      ctx: AuditContext = SYSTEM_ACTOR,
    ) {
      const userId = await db.transaction(async (tx) => {
        const target = await loadTarget(tx, actor, membershipId);
        if (target.userId === actor.userId) throw Err.self();
        await assertCanManage(tx, actor, target);
        if (target.isOwner) await assertNotLastOwner(tx, actor.merchantId, target.id);
        await tx
          .update(merchantMemberships)
          .set({ status: 'deactivated' })
          .where(eq(merchantMemberships.id, target.id));
        await revokeSessions(tx, [target.userId]);
        await releaseDriverTasks(tx, {
          driverUserId: target.userId,
          merchantId: actor.merchantId,
          reason: 'driver_deactivated',
        });
        await changed(tx, ctx, {
          merchantId: actor.merchantId,
          membershipId: target.id,
          userId: target.userId,
          change: 'deactivated',
          before: { status: 'active' },
          after: { status: 'deactivated' },
        });
        return target.userId;
      });
      await access.invalidateUsers([userId]);
    },

    /** Gives a deactivated member their access (and roles) back. They sign in again. */
    async reactivate(
      actor: MerchantAccess,
      membershipId: string,
      ctx: AuditContext = SYSTEM_ACTOR,
    ) {
      let userId: string;
      try {
        userId = await db.transaction(async (tx) => {
          const target = await loadTarget(tx, actor, membershipId, 'deactivated');
          await assertCanManage(tx, actor, target);
          await tx
            .update(merchantMemberships)
            .set({ status: 'active' })
            .where(eq(merchantMemberships.id, target.id));
          await changed(tx, ctx, {
            merchantId: actor.merchantId,
            membershipId: target.id,
            userId: target.userId,
            change: 'reactivated',
            before: { status: 'deactivated' },
            after: { status: 'active' },
          });
          return target.userId;
        });
      } catch (err) {
        mapDbError(err);
      }
      await access.invalidateUsers([userId]);
    },

    /** Removes a member (keeps the row for history; roles are deleted). */
    async removeMember(
      actor: MerchantAccess,
      membershipId: string,
      ctx: AuditContext = SYSTEM_ACTOR,
    ) {
      const userId = await db.transaction(async (tx) => {
        const target = await loadTarget(tx, actor, membershipId);
        await assertCanManage(tx, actor, target);
        if (target.isOwner) await assertNotLastOwner(tx, actor.merchantId, target.id);
        await tx
          .update(merchantMemberships)
          .set({ status: 'removed', isOwner: false })
          .where(eq(merchantMemberships.id, target.id));
        const before = await currentRoles(tx, target.id);
        await writeRoles(tx, actor.merchantId, target.id, []);
        await releaseDriverTasks(tx, {
          driverUserId: target.userId,
          merchantId: actor.merchantId,
          reason: 'driver_removed',
        });
        await changed(tx, ctx, {
          merchantId: actor.merchantId,
          membershipId: target.id,
          userId: target.userId,
          change: 'removed',
          before: { status: 'active', isOwner: target.isOwner, roles: before },
          after: { status: 'removed', isOwner: false, roles: [] },
        });
        return target.userId;
      });
      await access.invalidateUsers([userId]);
    },
  };
}

export type MembershipService = ReturnType<typeof createMembershipService>;
