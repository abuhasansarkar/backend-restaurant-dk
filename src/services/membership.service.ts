import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { roleHasPermission } from '../config/permissions.js';
import {
  merchantMemberships,
  merchants,
  membershipRestaurantRoles,
  type StaffRole,
} from '../models/merchants.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors, getPgErrorCode } from '../utils/errors.js';
import type { AccessService, MerchantAccess } from './access.service.js';
import { enqueueEvent } from './outbox.service.js';

export const MEMBERSHIP_EVENTS = {
  changed: 'membership.changed',
} as const;

export interface RoleGrant {
  restaurantId: string;
  role: StaffRole;
}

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
};

/**
 * Membership changes and their rules (F03 §3). HTTP endpoints for staff management come in F15;
 * onboarding (F05) uses `addMember` to create the first owner.
 *
 * Rules:
 * - A person has at most one active merchant membership (DB unique index).
 * - Roles only for restaurants of the same merchant (DB composite foreign keys).
 * - Only owners change or remove owners; the last owner cannot be removed or demoted.
 * - A non-owner manager only manages staff whose roles are all in restaurants they manage.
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
    const managed = managedRestaurants(actor);
    if (grants.some((g) => !managed.has(g.restaurantId))) throw Err.outsideScope();
  }

  async function loadTarget(tx: DbOrTx, actor: MerchantAccess, membershipId: string) {
    const [target] = await tx
      .select()
      .from(merchantMemberships)
      .where(
        and(
          eq(merchantMemberships.id, membershipId),
          // Tenant filter: never touch another merchant's membership (404, not 403).
          eq(merchantMemberships.merchantId, actor.merchantId),
          eq(merchantMemberships.status, 'active'),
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
      .select({ restaurantId: membershipRestaurantRoles.restaurantId })
      .from(membershipRestaurantRoles)
      .where(eq(membershipRestaurantRoles.membershipId, target.id));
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

  const changed = (tx: DbOrTx, merchantId: string, userId: string, change: string) =>
    enqueueEvent(tx, {
      aggregate: 'merchant',
      aggregateId: merchantId,
      eventType: MEMBERSHIP_EVENTS.changed,
      payload: { merchantId, userId, change },
    });

  function mapDbError(err: unknown): never {
    const code = getPgErrorCode(err);
    if (code === '23505') throw Err.memberElsewhere();
    if (code === '23503') throw Err.restaurantNotInMerchant();
    throw err;
  }

  return {
    /**
     * Adds a person to a merchant (system use: onboarding, accepted invites). Callers check who
     * is allowed to trigger it. Re-activates a previously removed membership.
     */
    async addMember(input: {
      merchantId: string;
      userId: string;
      isOwner?: boolean;
      roles?: readonly RoleGrant[];
    }): Promise<string> {
      let membershipId: string;
      try {
        membershipId = await db.transaction(async (tx) => {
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
          await changed(tx, input.merchantId, input.userId, 'added');
          return row!.id;
        });
      } catch (err) {
        mapDbError(err);
      }
      await access.invalidateUsers([input.userId]);
      return membershipId;
    },

    /** Replaces a member's restaurant roles. */
    async setRoles(actor: MerchantAccess, membershipId: string, grants: readonly RoleGrant[]) {
      assertCanGrant(actor, grants);
      let userId: string;
      try {
        userId = await db.transaction(async (tx) => {
          const target = await loadTarget(tx, actor, membershipId);
          await assertCanManage(tx, actor, target);
          await writeRoles(tx, actor.merchantId, target.id, grants);
          await changed(tx, actor.merchantId, target.userId, 'roles');
          return target.userId;
        });
      } catch (err) {
        mapDbError(err);
      }
      await access.invalidateUsers([userId]);
    },

    /** Grants or revokes owner status. Owners only; the last owner cannot be demoted. */
    async setOwner(actor: MerchantAccess, membershipId: string, isOwner: boolean) {
      if (!actor.isOwner) throw Err.ownerProtected();
      const userId = await db.transaction(async (tx) => {
        const target = await loadTarget(tx, actor, membershipId);
        if (target.isOwner && !isOwner) await assertNotLastOwner(tx, actor.merchantId, target.id);
        await tx
          .update(merchantMemberships)
          .set({ isOwner })
          .where(eq(merchantMemberships.id, target.id));
        await changed(
          tx,
          actor.merchantId,
          target.userId,
          isOwner ? 'owner_granted' : 'owner_revoked',
        );
        return target.userId;
      });
      await access.invalidateUsers([userId]);
    },

    /** Removes a member (keeps the row for history; roles are deleted). */
    async removeMember(actor: MerchantAccess, membershipId: string) {
      const userId = await db.transaction(async (tx) => {
        const target = await loadTarget(tx, actor, membershipId);
        await assertCanManage(tx, actor, target);
        if (target.isOwner) await assertNotLastOwner(tx, actor.merchantId, target.id);
        await tx
          .update(merchantMemberships)
          .set({ status: 'removed', isOwner: false })
          .where(eq(merchantMemberships.id, target.id));
        await writeRoles(tx, actor.merchantId, target.id, []);
        await changed(tx, actor.merchantId, target.userId, 'removed');
        return target.userId;
      });
      await access.invalidateUsers([userId]);
    },
  };
}

export type MembershipService = ReturnType<typeof createMembershipService>;
