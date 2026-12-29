import { randomInt } from 'node:crypto';
import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import {
  INVITE_TTL_HOURS,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  PAIRING_CODE_TTL_MINUTES,
} from '../config/staff.js';
import type { RestaurantTenantContext } from '../middlewares/tenant.js';
import { merchantMemberships, membershipRestaurantRoles } from '../models/merchants.js';
import { staffDevices, staffInvites, type StaffInvite } from '../models/staff.js';
import { customers, users, type User } from '../models/users.js';
import { usersRepository, type DbOrTx } from '../repositories/users.repository.js';
import { randomToken, sha256 } from '../utils/crypto.js';
import { AppError, Errors } from '../utils/errors.js';
import type { AccessService, MerchantAccess } from './access.service.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { AUTH_EVENTS, type AuthService, type RequestMeta } from './auth.service.js';
import { MEMBERSHIP_EVENTS, type MembershipService, type RoleGrant } from './membership.service.js';
import { enqueueEvent } from './outbox.service.js';

export const STAFF_EVENTS = {
  invited: 'staff.invited',
} as const;

export const StaffErrors = {
  alreadyStaff: () =>
    new AppError('ALREADY_STAFF', 409, 'This person already works for this merchant'),
  memberElsewhere: () =>
    new AppError('MEMBER_OF_OTHER_MERCHANT', 409, 'This person already works for another merchant'),
  restaurantNotInMerchant: () =>
    new AppError('RESTAURANT_NOT_IN_MERCHANT', 400, 'Restaurant does not belong to this merchant'),
  inviteNotPending: () =>
    new AppError('INVITE_NOT_PENDING', 409, 'This invitation was already accepted or withdrawn'),
  tokenInvalid: () => new AppError('TOKEN_INVALID', 400, 'The link is invalid or has expired'),
  signInRequired: () =>
    new AppError(
      'SIGN_IN_REQUIRED',
      409,
      'You already have an account: sign in, then open the link again',
    ),
  wrongAccount: () =>
    new AppError(
      'WRONG_ACCOUNT',
      409,
      'This invitation is for another account: sign out and open the link again',
    ),
  detailsRequired: (missing: string[]) =>
    new AppError('ACCOUNT_DETAILS_REQUIRED', 400, 'Name, email and password are needed', {
      missing,
    }),
  blocked: () => new AppError('ACCOUNT_BLOCKED', 403, 'This account is blocked'),
  pairingInvalid: () =>
    new AppError('PAIRING_CODE_INVALID', 400, 'The code is wrong or has expired'),
};

const now = () => new Date();

export function generatePairingCode(): string {
  let code = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    code += PAIRING_CODE_ALPHABET[randomInt(PAIRING_CODE_ALPHABET.length)];
  }
  return code;
}

const isPending = (invite: StaffInvite, at = now()) =>
  !invite.acceptedAt && !invite.revokedAt && invite.expiresAt > at;

interface AcceptInput {
  token: string;
  firstName?: string | undefined;
  lastName?: string | undefined;
  email?: string | undefined;
  password?: string | undefined;
}

export interface InviteInput {
  email?: string | undefined;
  phone?: string | undefined;
  firstName?: string | undefined;
  locale: 'da' | 'en';
  roles: RoleGrant[];
}

/**
 * Staff management (F15): invites, the restaurant's staff list, kitchen devices. Role changes,
 * deactivation and reactivation live in the membership service (F03 rules + F15 additions).
 */
export function createStaffService({
  db,
  access,
  memberships,
  auth,
}: {
  db: Db;
  access: AccessService;
  memberships: MembershipService;
  auth: AuthService;
}) {
  /** The person an invite is for, if they already have an account (email, or verified phone). */
  async function findInvitee(
    tx: DbOrTx,
    contact: { email?: string | null; phone?: string | null },
  ) {
    if (contact.email) {
      const user = await usersRepository.findByEmail(tx, contact.email);
      if (user) return user;
    }
    if (contact.phone) {
      const [user] = await tx
        .select()
        .from(users)
        .where(and(eq(users.phoneE164, contact.phone), isNotNull(users.phoneVerifiedAt)))
        .limit(1);
      if (user) return user;
    }
    return undefined;
  }

  async function activeMembership(tx: DbOrTx, userId: string) {
    const [row] = await tx
      .select({ merchantId: merchantMemberships.merchantId })
      .from(merchantMemberships)
      .where(and(eq(merchantMemberships.userId, userId), eq(merchantMemberships.status, 'active')))
      .limit(1);
    return row;
  }

  function assertMembershipFree(merchantId: string, current: { merchantId: string } | undefined) {
    if (!current) return;
    throw current.merchantId === merchantId
      ? StaffErrors.alreadyStaff()
      : StaffErrors.memberElsewhere();
  }

  /** Owners: any restaurant of the merchant. Managers: their restaurants, no manager role. */
  function assertGrantable(actor: MerchantAccess, roles: readonly RoleGrant[]) {
    const own = new Set(actor.restaurants.map((r) => r.id));
    if (actor.isOwner && roles.some((g) => !own.has(g.restaurantId))) {
      throw StaffErrors.restaurantNotInMerchant();
    }
    memberships.assertCanGrant(actor, roles);
  }

  async function loadInvite(tx: DbOrTx, actor: MerchantAccess, inviteId: string) {
    const [invite] = await tx
      .select()
      .from(staffInvites)
      .where(and(eq(staffInvites.id, inviteId), eq(staffInvites.merchantId, actor.merchantId)))
      .limit(1)
      .for('update');
    if (!invite) throw Errors.notFound('Invitation');
    // A manager may only touch invites they could have sent.
    memberships.assertCanGrant(actor, invite.roles);
    return invite;
  }

  async function loadDevice(tx: DbOrTx, tenant: RestaurantTenantContext, deviceId: string) {
    const [device] = await tx
      .select()
      .from(staffDevices)
      .where(
        and(
          eq(staffDevices.id, deviceId),
          eq(staffDevices.restaurantId, tenant.restaurantId),
          eq(staffDevices.merchantId, tenant.merchantId),
          isNull(staffDevices.revokedAt),
        ),
      )
      .limit(1)
      .for('update');
    if (!device) throw Errors.notFound('Device');
    return device;
  }

  const inviteExpiry = () => new Date(Date.now() + INVITE_TTL_HOURS * 3600 * 1000);

  return {
    /** Members (incl. deactivated), pending invites and kitchen devices of one restaurant. */
    async listRestaurantStaff(tenant: RestaurantTenantContext) {
      const { merchantId, restaurantId } = tenant;
      const actor = tenant.access;
      const visible = new Set(actor.restaurants.map((r) => r.id));
      const managed = memberships.managedRestaurants(actor);

      const memberRows = await db
        .select({
          membershipId: merchantMemberships.id,
          userId: users.id,
          firstName: users.firstName,
          lastName: users.lastName,
          email: users.email,
          phone: users.phoneE164,
          lastLoginAt: users.lastLoginAt,
          isOwner: merchantMemberships.isOwner,
          status: merchantMemberships.status,
        })
        .from(merchantMemberships)
        .innerJoin(users, eq(users.id, merchantMemberships.userId))
        .where(
          and(
            eq(merchantMemberships.merchantId, merchantId),
            inArray(merchantMemberships.status, ['active', 'deactivated']),
            eq(users.kind, 'person'),
            or(
              eq(merchantMemberships.isOwner, true),
              sql`exists (select 1 from ${membershipRestaurantRoles} r where r.membership_id = ${merchantMemberships.id} and r.restaurant_id = ${restaurantId})`,
            ),
          ),
        )
        .orderBy(asc(users.firstName), asc(users.lastName));

      const roleRows = memberRows.length
        ? await db
            .select({
              membershipId: membershipRestaurantRoles.membershipId,
              restaurantId: membershipRestaurantRoles.restaurantId,
              role: membershipRestaurantRoles.role,
            })
            .from(membershipRestaurantRoles)
            .where(
              inArray(
                membershipRestaurantRoles.membershipId,
                memberRows.map((m) => m.membershipId),
              ),
            )
        : [];

      const members = memberRows.map((m) => {
        const all = roleRows.filter((r) => r.membershipId === m.membershipId);
        const manageable =
          m.userId !== actor.userId &&
          (actor.isOwner ||
            (!m.isOwner && all.every((r) => r.role !== 'manager' && managed.has(r.restaurantId))));
        return {
          ...m,
          lastLoginAt: m.lastLoginAt?.toISOString() ?? null,
          rolesHere: all.filter((r) => r.restaurantId === restaurantId).map((r) => r.role),
          // Only restaurants the viewer can see; a manager edits only fully visible colleagues.
          roles: all
            .filter((r) => visible.has(r.restaurantId))
            .map((r) => ({ restaurantId: r.restaurantId, role: r.role })),
          manageable,
        };
      });

      const inviteRows = await db
        .select()
        .from(staffInvites)
        .where(
          and(
            eq(staffInvites.merchantId, merchantId),
            isNull(staffInvites.acceptedAt),
            isNull(staffInvites.revokedAt),
            gt(staffInvites.expiresAt, now()),
            sql`${staffInvites.roles} @> ${JSON.stringify([{ restaurantId }])}::jsonb`,
          ),
        )
        .orderBy(asc(staffInvites.createdAt));

      const deviceRows = await db
        .select({
          id: staffDevices.id,
          name: staffDevices.name,
          pairedAt: staffDevices.pairedAt,
          pairingExpiresAt: staffDevices.pairingExpiresAt,
          lastLoginAt: users.lastLoginAt,
          createdAt: staffDevices.createdAt,
        })
        .from(staffDevices)
        .innerJoin(users, eq(users.id, staffDevices.userId))
        .where(and(eq(staffDevices.restaurantId, restaurantId), isNull(staffDevices.revokedAt)))
        .orderBy(asc(staffDevices.name));

      return {
        members,
        invites: inviteRows.map((i) => inviteView(i)),
        devices: deviceRows.map((d) => ({
          id: d.id,
          name: d.name,
          paired: d.pairedAt !== null,
          pairedAt: d.pairedAt?.toISOString() ?? null,
          pairingPending: !!d.pairingExpiresAt && d.pairingExpiresAt > now() && !d.pairedAt,
          lastLoginAt: d.lastLoginAt?.toISOString() ?? null,
          createdAt: d.createdAt.toISOString(),
        })),
      };
    },

    /**
     * Invites someone by email and/or phone. The worker creates the link and sends it. An older
     * pending invite to the same person from this merchant is withdrawn.
     */
    async invite(actor: MerchantAccess, input: InviteInput, ctx: AuditContext) {
      assertGrantable(actor, input.roles);
      const email = input.email ?? null;
      const phone = input.phone ?? null;
      return db.transaction(async (tx) => {
        const existing = await findInvitee(tx, { email, phone });
        if (existing) {
          assertMembershipFree(actor.merchantId, await activeMembership(tx, existing.id));
        }
        const contactMatch = [
          ...(email ? [eq(staffInvites.email, email)] : []),
          ...(phone ? [eq(staffInvites.phoneE164, phone)] : []),
        ];
        await tx
          .update(staffInvites)
          .set({ revokedAt: now() })
          .where(
            and(
              eq(staffInvites.merchantId, actor.merchantId),
              isNull(staffInvites.acceptedAt),
              isNull(staffInvites.revokedAt),
              or(...contactMatch),
            ),
          );
        const [invite] = await tx
          .insert(staffInvites)
          .values({
            merchantId: actor.merchantId,
            email,
            phoneE164: phone,
            firstName: input.firstName ?? null,
            locale: input.locale,
            roles: input.roles.map((g) => ({ restaurantId: g.restaurantId, role: g.role })),
            expiresAt: inviteExpiry(),
            invitedBy: actor.userId,
          })
          .returning();
        await enqueueEvent(tx, {
          aggregate: 'merchant',
          aggregateId: actor.merchantId,
          eventType: STAFF_EVENTS.invited,
          payload: { inviteId: invite!.id, merchantId: actor.merchantId },
        });
        await recordAudit(tx, ctx, {
          action: 'staff.invited',
          entity: 'staff_invite',
          entityId: invite!.id,
          merchantId: actor.merchantId,
          after: { roles: invite!.roles, byEmail: !!email, byPhone: !!phone },
        });
        return inviteView(invite!);
      });
    },

    /** Sends a new link (the old one stops working) and restarts the 72 hours. */
    async resend(actor: MerchantAccess, inviteId: string, ctx: AuditContext) {
      return db.transaction(async (tx) => {
        const invite = await loadInvite(tx, actor, inviteId);
        if (invite.acceptedAt || invite.revokedAt) throw StaffErrors.inviteNotPending();
        const [updated] = await tx
          .update(staffInvites)
          .set({ expiresAt: inviteExpiry(), tokenHash: null })
          .where(eq(staffInvites.id, invite.id))
          .returning();
        await enqueueEvent(tx, {
          aggregate: 'merchant',
          aggregateId: actor.merchantId,
          eventType: STAFF_EVENTS.invited,
          payload: { inviteId: invite.id, merchantId: actor.merchantId, resend: true },
        });
        await recordAudit(tx, ctx, {
          action: 'staff.invite_resent',
          entity: 'staff_invite',
          entityId: invite.id,
          merchantId: actor.merchantId,
        });
        return inviteView(updated!);
      });
    },

    async revokeInvite(actor: MerchantAccess, inviteId: string, ctx: AuditContext) {
      await db.transaction(async (tx) => {
        const invite = await loadInvite(tx, actor, inviteId);
        if (invite.acceptedAt || invite.revokedAt) throw StaffErrors.inviteNotPending();
        await tx
          .update(staffInvites)
          .set({ revokedAt: now(), tokenHash: null })
          .where(eq(staffInvites.id, invite.id));
        await recordAudit(tx, ctx, {
          action: 'staff.invite_revoked',
          entity: 'staff_invite',
          entityId: invite.id,
          merchantId: actor.merchantId,
        });
      });
    },

    /**
     * Accepts an invite (public endpoint; the link token is the proof of the email/phone).
     * - The invited email/phone has an account → that person must be signed in (no session is
     *   handed out without their password).
     * - Signed in, no account for the contact → the signed-in account joins.
     * - Otherwise a new account is created (name, email for phone invites, password) and signed in.
     */
    async acceptInvite(
      input: AcceptInput,
      signedInUserId: string | undefined,
      meta: RequestMeta,
    ): Promise<{ user: User; session: Awaited<ReturnType<AuthService['startSession']>> | null }> {
      const tokenHash = sha256(input.token);
      const findPending = async (tx: DbOrTx, lock: boolean) => {
        const q = tx
          .select()
          .from(staffInvites)
          .where(eq(staffInvites.tokenHash, tokenHash))
          .limit(1);
        const [invite] = lock ? await q.for('update') : await q;
        if (!invite || !isPending(invite)) throw StaffErrors.tokenInvalid();
        return invite;
      };

      // Decide the case before the transaction, so password hashing (slow) happens outside it.
      const preview = await findPending(db, false);
      const invitee = await findInvitee(db, { email: preview.email, phone: preview.phoneE164 });
      let passwordHash: string | null = null;
      let loginEmail: string | null = null;
      if (invitee) {
        if (signedInUserId !== invitee.id) {
          throw signedInUserId ? StaffErrors.wrongAccount() : StaffErrors.signInRequired();
        }
      } else if (!signedInUserId) {
        loginEmail = preview.email ?? input.email ?? null;
        const missing = [
          ...(input.firstName ? [] : ['firstName']),
          ...(loginEmail ? [] : ['email']),
          ...(input.password ? [] : ['password']),
        ];
        if (missing.length) throw StaffErrors.detailsRequired(missing);
        if (await usersRepository.findByEmail(db, loginEmail!)) throw StaffErrors.signInRequired();
        passwordHash = await auth.preparePassword(input.password!, loginEmail);
      }

      let result: { user: User; created: boolean };
      try {
        result = await db.transaction(async (tx) => {
          const invite = await findPending(tx, true);
          let user: User | undefined;
          let created = false;
          if (passwordHash) {
            const verifiedAt = now();
            const [row] = await tx
              .insert(users)
              .values({
                email: loginEmail,
                emailVerifiedAt: invite.email ? verifiedAt : null,
                phoneE164: invite.phoneE164,
                phoneVerifiedAt: invite.phoneE164 ? verifiedAt : null,
                passwordHash,
                firstName: input.firstName!.trim(),
                lastName: input.lastName?.trim() ?? '',
                locale: invite.locale,
              })
              .returning();
            await tx.insert(customers).values({ userId: row!.id });
            user = row!;
            created = true;
            if (!invite.email) {
              // Phone invite: the email they typed is not verified yet.
              await enqueueEvent(tx, {
                aggregate: 'user',
                aggregateId: user.id,
                eventType: AUTH_EVENTS.emailVerificationRequested,
                payload: { userId: user.id },
              });
            }
          } else {
            user = await usersRepository.findById(tx, signedInUserId ?? invitee!.id);
          }
          if (!user) throw StaffErrors.tokenInvalid();
          if (user.status === 'blocked') throw StaffErrors.blocked();
          if (user.status !== 'active' || user.kind !== 'person') throw StaffErrors.tokenInvalid();

          assertMembershipFree(invite.merchantId, await activeMembership(tx, user.id));
          const ctx: AuditContext = {
            actorUserId: user.id,
            actorRole: 'invitee',
            ip: meta.ip ?? null,
            userAgent: meta.userAgent ?? null,
            requestId: meta.requestId ?? null,
          };
          // Restaurants deleted since the invite was sent are skipped.
          await memberships.addMemberInTx(
            tx,
            { merchantId: invite.merchantId, userId: user.id, roles: invite.roles },
            ctx,
          );
          await tx
            .update(staffInvites)
            .set({ acceptedAt: now(), acceptedUserId: user.id, tokenHash: null })
            .where(eq(staffInvites.id, invite.id));
          await recordAudit(tx, ctx, {
            action: 'staff.invite_accepted',
            entity: 'staff_invite',
            entityId: invite.id,
            merchantId: invite.merchantId,
            metadata: { newAccount: created },
          });
          return { user, created };
        });
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw memberships.mapDbError(err);
      }
      await access.invalidateUsers([result.user.id]);
      return {
        user: result.user,
        session: result.created ? await auth.startSession(result.user, meta) : null,
      };
    },

    /** A kitchen screen login for one restaurant, with a one-time pairing code (10 min). */
    async createDevice(tenant: RestaurantTenantContext, name: string, ctx: AuditContext) {
      const code = generatePairingCode();
      const expiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MINUTES * 60_000);
      const out = await db.transaction(async (tx) => {
        const [user] = await tx
          .insert(users)
          .values({ kind: 'device', firstName: name, lastName: null })
          .returning();
        await memberships.addMemberInTx(
          tx,
          {
            merchantId: tenant.merchantId,
            userId: user!.id,
            roles: [{ restaurantId: tenant.restaurantId, role: 'kitchen' }],
          },
          ctx,
        );
        const [device] = await tx
          .insert(staffDevices)
          .values({
            merchantId: tenant.merchantId,
            restaurantId: tenant.restaurantId,
            userId: user!.id,
            name,
            pairingCodeHash: sha256(code),
            pairingExpiresAt: expiresAt,
            createdBy: tenant.userId,
          })
          .returning();
        await recordAudit(tx, ctx, {
          action: 'staff.device_created',
          entity: 'staff_device',
          entityId: device!.id,
          merchantId: tenant.merchantId,
          restaurantId: tenant.restaurantId,
          after: { name },
        });
        return device!;
      });
      return { device: { id: out.id, name: out.name }, pairingCode: code, expiresAt };
    },

    /** A fresh pairing code (new or replaced tablet); the device's current session ends. */
    async newPairingCode(tenant: RestaurantTenantContext, deviceId: string, ctx: AuditContext) {
      const code = generatePairingCode();
      const expiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MINUTES * 60_000);
      await db.transaction(async (tx) => {
        const device = await loadDevice(tx, tenant, deviceId);
        await tx
          .update(staffDevices)
          .set({ pairingCodeHash: sha256(code), pairingExpiresAt: expiresAt, pairedAt: null })
          .where(eq(staffDevices.id, device.id));
        await memberships.revokeSessions(tx, [device.userId]);
        await recordAudit(tx, ctx, {
          action: 'staff.device_code_issued',
          entity: 'staff_device',
          entityId: device.id,
          merchantId: tenant.merchantId,
          restaurantId: tenant.restaurantId,
        });
      });
      return { pairingCode: code, expiresAt };
    },

    /** M14: a new display name; the tablet stays paired and signed in. */
    async renameDevice(
      tenant: RestaurantTenantContext,
      deviceId: string,
      name: string,
      ctx: AuditContext,
    ) {
      return db.transaction(async (tx) => {
        const device = await loadDevice(tx, tenant, deviceId);
        if (device.name === name) return { id: device.id, name };
        await tx.update(staffDevices).set({ name }).where(eq(staffDevices.id, device.id));
        await tx.update(users).set({ firstName: name }).where(eq(users.id, device.userId));
        await recordAudit(tx, ctx, {
          action: 'staff.device_renamed',
          entity: 'staff_device',
          entityId: device.id,
          merchantId: tenant.merchantId,
          restaurantId: tenant.restaurantId,
          before: { name: device.name },
          after: { name },
        });
        return { id: device.id, name };
      });
    },

    /** Removes a kitchen screen: its login stops at once and its sockets are closed. */
    async revokeDevice(tenant: RestaurantTenantContext, deviceId: string, ctx: AuditContext) {
      const userId = await db.transaction(async (tx) => {
        const device = await loadDevice(tx, tenant, deviceId);
        await tx
          .update(staffDevices)
          .set({ revokedAt: now(), pairingCodeHash: null, pairingExpiresAt: null })
          .where(eq(staffDevices.id, device.id));
        const [membership] = await tx
          .update(merchantMemberships)
          .set({ status: 'removed' })
          .where(
            and(
              eq(merchantMemberships.userId, device.userId),
              eq(merchantMemberships.merchantId, tenant.merchantId),
            ),
          )
          .returning({ id: merchantMemberships.id });
        if (membership) {
          await tx
            .delete(membershipRestaurantRoles)
            .where(eq(membershipRestaurantRoles.membershipId, membership.id));
        }
        await tx.update(users).set({ status: 'deleted' }).where(eq(users.id, device.userId));
        await memberships.revokeSessions(tx, [device.userId]);
        await enqueueEvent(tx, {
          aggregate: 'merchant',
          aggregateId: tenant.merchantId,
          eventType: MEMBERSHIP_EVENTS.changed,
          payload: { merchantId: tenant.merchantId, userId: device.userId, change: 'removed' },
        });
        await recordAudit(tx, ctx, {
          action: 'staff.device_revoked',
          entity: 'staff_device',
          entityId: device.id,
          merchantId: tenant.merchantId,
          restaurantId: tenant.restaurantId,
          before: { name: device.name },
        });
        return device.userId;
      });
      await access.invalidateUsers([userId]);
    },

    /** The tablet types the code once; it gets a 90-day sliding session. */
    async pairDevice(code: string, meta: RequestMeta) {
      const user = await db.transaction(async (tx) => {
        const [device] = await tx
          .select()
          .from(staffDevices)
          .where(
            and(
              eq(staffDevices.pairingCodeHash, sha256(code)),
              gt(staffDevices.pairingExpiresAt, now()),
              isNull(staffDevices.revokedAt),
            ),
          )
          .limit(1)
          .for('update');
        if (!device) throw StaffErrors.pairingInvalid();
        const member = await activeMembership(tx, device.userId);
        const deviceUser = await usersRepository.findById(tx, device.userId);
        if (!member || deviceUser?.status !== 'active') throw StaffErrors.pairingInvalid();
        await tx
          .update(staffDevices)
          .set({ pairingCodeHash: null, pairingExpiresAt: null, pairedAt: now() })
          .where(eq(staffDevices.id, device.id));
        await memberships.revokeSessions(tx, [device.userId]);
        await recordAudit(
          tx,
          {
            actorUserId: device.userId,
            actorRole: 'device',
            ip: meta.ip ?? null,
            userAgent: meta.userAgent ?? null,
            requestId: meta.requestId ?? null,
          },
          {
            action: 'staff.device_paired',
            entity: 'staff_device',
            entityId: device.id,
            merchantId: device.merchantId,
            restaurantId: device.restaurantId,
          },
        );
        return deviceUser;
      });
      return auth.startSession(user, meta);
    },
  };
}

export function inviteView(i: StaffInvite) {
  return {
    id: i.id,
    email: i.email,
    phone: i.phoneE164,
    firstName: i.firstName,
    locale: i.locale,
    roles: i.roles,
    expiresAt: i.expiresAt.toISOString(),
    lastSentAt: i.lastSentAt?.toISOString() ?? null,
    createdAt: i.createdAt.toISOString(),
  };
}

/**
 * Worker side: a new link token for a pending invite (replaces the previous one). Call
 * `markInviteSent` once the SMS/email went out.
 */
export async function issueInviteToken(db: DbOrTx, inviteId: string) {
  const token = randomToken();
  const [invite] = await db
    .update(staffInvites)
    .set({ tokenHash: sha256(token) })
    .where(
      and(
        eq(staffInvites.id, inviteId),
        isNull(staffInvites.acceptedAt),
        isNull(staffInvites.revokedAt),
        gt(staffInvites.expiresAt, now()),
      ),
    )
    .returning();
  return invite ? { invite, token } : null;
}

export async function markInviteSent(db: DbOrTx, inviteId: string) {
  await db.update(staffInvites).set({ lastSentAt: now() }).where(eq(staffInvites.id, inviteId));
}

export type StaffService = ReturnType<typeof createStaffService>;
