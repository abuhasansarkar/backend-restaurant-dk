import { hash, verify } from '@node-rs/argon2';
import { and, asc, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { ADMIN_INVITE_EVENTS, ADMIN_INVITE_TTL_HOURS } from '../config/admin.js';
import type { Db } from '../config/db.js';
import type { PasswordBreachChecker } from '../integrations/passwords/breach-checker.js';
import { adminInvites, type AdminInvite } from '../models/admin.js';
import { refreshTokens } from '../models/auth.js';
import { adminUsers, users, type AdminRole, type Locale } from '../models/users.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { decrypt, encrypt, randomToken, sha256 } from '../utils/crypto.js';
import { AppError, Errors } from '../utils/errors.js';
import { checkPasswordPolicy } from '../utils/password-policy.js';
import { generateTotpSecret, otpauthUrl, verifyTotp } from '../utils/totp.js';
import { recordAudit, SYSTEM_ACTOR, type AuditContext } from './audit.service.js';
import { enqueueEvent } from './outbox.service.js';

/*
 * Admin accounts (F21). Super admins invite people by email (SA02): the invitee enrols TOTP and
 * sets a password through the emailed link, so the TOTP secret only ever reaches its owner, never
 * the inviting admin. `npm run admin:create` stays for the very first super admin. Super admins
 * also see the accounts, change roles and remove admin access. Nobody changes their own role, and the last super admin
 * stays. The person's sessions end, so the new role applies at the next sign-in.
 */

export const AdminUserErrors = {
  self: () => new AppError('CANNOT_CHANGE_SELF', 409, 'You cannot change your own admin access'),
  lastSuper: () => new AppError('LAST_SUPER_ADMIN', 409, 'There must be at least one super admin'),
  sameRole: () => new AppError('ROLE_UNCHANGED', 409, 'The admin already has this role'),
  alreadyAdmin: () => new AppError('ALREADY_ADMIN', 409, 'This person is already an admin'),
  invitePending: () =>
    new AppError('INVITE_PENDING', 409, 'This email already has a pending invitation'),
  inviteNotPending: () =>
    new AppError('INVITE_NOT_PENDING', 409, 'The invitation was accepted, withdrawn or expired'),
  tokenInvalid: () =>
    new AppError('TOKEN_INVALID', 400, 'The invitation link is invalid or has expired'),
  enrolFirst: () => new AppError('TOTP_NOT_ENROLLED', 409, 'Set up the authenticator app first'),
  totpInvalid: () => new AppError('TOTP_INVALID', 400, 'The authentication code is not valid'),
  wrongPassword: () =>
    new AppError(
      'INVALID_CREDENTIALS',
      401,
      'This email already has an account: enter its current password',
    ),
  accountUnavailable: () =>
    new AppError('ACCOUNT_BLOCKED', 403, 'This account cannot become an admin'),
};

export interface InviteAdminBody {
  email: string;
  role: AdminRole;
  firstName?: string | undefined;
  lastName?: string | undefined;
  locale?: Locale | undefined;
  reason: string;
}

export interface AcceptAdminInviteBody {
  token: string;
  code: string;
  password: string;
  firstName?: string | undefined;
  lastName?: string | undefined;
}

const pendingInvite = (now: Date) =>
  and(
    isNull(adminInvites.acceptedAt),
    isNull(adminInvites.revokedAt),
    gt(adminInvites.expiresAt, now),
  );

/** Worker (SA02): a fresh link token for a pending invite; the last one sent is the one that works. */
export async function issueAdminInviteToken(db: DbOrTx, inviteId: string, now = new Date()) {
  const token = randomToken();
  const [invite] = await db
    .update(adminInvites)
    .set({ tokenHash: sha256(token), lastSentAt: now, updatedAt: now })
    .where(and(eq(adminInvites.id, inviteId), pendingInvite(now)))
    .returning();
  return invite ? { invite, token } : null;
}

export const adminInviteView = (i: AdminInvite) => ({
  id: i.id,
  email: i.email,
  role: i.role,
  name: [i.firstName, i.lastName].filter(Boolean).join(' ') || null,
  expiresAt: i.expiresAt.toISOString(),
  lastSentAt: i.lastSentAt?.toISOString() ?? null,
  createdAt: i.createdAt.toISOString(),
});

export function createAdminUsersService({
  db,
  encryptionKey,
  breachChecker,
}: {
  db: Db;
  /** Needed for invitations (TOTP secrets are stored encrypted). */
  encryptionKey?: Buffer;
  breachChecker?: PasswordBreachChecker;
}) {
  const key = () => {
    if (!encryptionKey) throw new Error('admin invites need the encryption key');
    return encryptionKey;
  };

  async function inviteByToken(tx: DbOrTx, token: string, now: Date, lock = false) {
    const q = tx
      .select()
      .from(adminInvites)
      .where(and(eq(adminInvites.tokenHash, sha256(token)), pendingInvite(now)))
      .limit(1);
    const [invite] = lock ? await q.for('update') : await q;
    if (!invite) throw AdminUserErrors.tokenInvalid();
    return invite;
  }

  async function lockTarget(tx: DbOrTx, actorId: string | null | undefined, userId: string) {
    if (actorId === userId) throw AdminUserErrors.self();
    const [row] = await tx
      .select({ admin: adminUsers, user: users })
      .from(adminUsers)
      .innerJoin(users, eq(users.id, adminUsers.userId))
      .where(eq(adminUsers.userId, userId))
      .limit(1)
      .for('update', { of: adminUsers });
    if (!row) throw Errors.notFound('Admin');
    return row;
  }

  /** Locks all super admins so two demotions cannot both pass the "last one" check. */
  async function otherSupers(tx: DbOrTx, userId: string) {
    const rows = await tx
      .select({ id: adminUsers.userId })
      .from(adminUsers)
      .where(and(eq(adminUsers.role, 'super'), ne(adminUsers.userId, userId)))
      .for('update');
    return rows.length;
  }

  async function endSessions(tx: DbOrTx, userId: string) {
    await tx
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
  }

  return {
    /** SA02: pending invitations, newest first. */
    async listInvites(now = new Date()) {
      return db
        .select()
        .from(adminInvites)
        .where(pendingInvite(now))
        .orderBy(desc(adminInvites.createdAt));
    },

    /** SA02: invites someone by email; the worker sends the link. */
    async invite(body: InviteAdminBody, ctx: AuditContext, now = new Date()) {
      const email = body.email.trim().toLowerCase();
      return db.transaction(async (tx) => {
        const [existing] = await tx
          .select({ admin: adminUsers.userId })
          .from(users)
          .innerJoin(adminUsers, eq(adminUsers.userId, users.id))
          .where(eq(users.email, email))
          .limit(1);
        if (existing) throw AdminUserErrors.alreadyAdmin();
        // An expired pending row would block the unique index: close it first.
        await tx
          .update(adminInvites)
          .set({ revokedAt: now, tokenHash: null, updatedAt: now })
          .where(
            and(
              eq(adminInvites.email, email),
              isNull(adminInvites.acceptedAt),
              isNull(adminInvites.revokedAt),
              sql`${adminInvites.expiresAt} <= ${now.toISOString()}::timestamptz`,
            ),
          );
        const [pending] = await tx
          .select({ id: adminInvites.id })
          .from(adminInvites)
          .where(and(eq(adminInvites.email, email), pendingInvite(now)))
          .limit(1);
        if (pending) throw AdminUserErrors.invitePending();
        const [invite] = await tx
          .insert(adminInvites)
          .values({
            email,
            role: body.role,
            firstName: body.firstName?.trim() || null,
            lastName: body.lastName?.trim() || null,
            locale: body.locale ?? 'da',
            expiresAt: new Date(now.getTime() + ADMIN_INVITE_TTL_HOURS * 3_600_000),
            invitedBy: ctx.actorUserId ?? null,
          })
          .returning();
        await enqueueEvent(tx, {
          aggregate: 'admin_invite',
          aggregateId: invite!.id,
          eventType: ADMIN_INVITE_EVENTS.invited,
          payload: { inviteId: invite!.id },
        });
        await recordAudit(tx, ctx, {
          action: 'admin.admin_invited',
          entity: 'admin_invite',
          entityId: invite!.id,
          after: { email, role: body.role },
          reason: body.reason,
        });
        return invite!;
      });
    },

    /** SA02: sends the link again with 72 fresh hours (the old link stops working). */
    async resendInvite(id: string, ctx: AuditContext, now = new Date()) {
      return db.transaction(async (tx) => {
        const [invite] = await tx
          .update(adminInvites)
          .set({
            expiresAt: new Date(now.getTime() + ADMIN_INVITE_TTL_HOURS * 3_600_000),
            tokenHash: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(adminInvites.id, id),
              isNull(adminInvites.acceptedAt),
              isNull(adminInvites.revokedAt),
            ),
          )
          .returning();
        if (!invite) throw AdminUserErrors.inviteNotPending();
        await enqueueEvent(tx, {
          aggregate: 'admin_invite',
          aggregateId: invite.id,
          eventType: ADMIN_INVITE_EVENTS.invited,
          payload: { inviteId: invite.id },
        });
        await recordAudit(tx, ctx, {
          action: 'admin.admin_invite_resent',
          entity: 'admin_invite',
          entityId: invite.id,
        });
        return invite;
      });
    },

    async revokeInvite(id: string, body: { reason: string }, ctx: AuditContext, now = new Date()) {
      await db.transaction(async (tx) => {
        const [invite] = await tx
          .update(adminInvites)
          .set({ revokedAt: now, tokenHash: null, totpSecretEnc: null, updatedAt: now })
          .where(
            and(
              eq(adminInvites.id, id),
              isNull(adminInvites.acceptedAt),
              isNull(adminInvites.revokedAt),
            ),
          )
          .returning();
        if (!invite) throw AdminUserErrors.inviteNotPending();
        await recordAudit(tx, ctx, {
          action: 'admin.admin_invite_revoked',
          entity: 'admin_invite',
          entityId: invite.id,
          before: { email: invite.email, role: invite.role },
          reason: body.reason,
        });
      });
    },

    /**
     * SA02, public with the link token: a new TOTP secret for the invitee's authenticator app.
     * Calling it again replaces the secret (e.g. a lost phone before accepting).
     */
    async enrolInvite(token: string, now = new Date()) {
      const secret = generateTotpSecret();
      const invite = await db.transaction(async (tx) => {
        const row = await inviteByToken(tx, token, now, true);
        await tx
          .update(adminInvites)
          .set({ totpSecretEnc: encrypt(key(), secret), updatedAt: now })
          .where(eq(adminInvites.id, row.id));
        return row;
      });
      const [account] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, invite.email))
        .limit(1);
      return {
        email: invite.email,
        role: invite.role,
        firstName: invite.firstName,
        lastName: invite.lastName,
        /** true: the email already has an account; accept with its current password. */
        existingAccount: !!account,
        secret,
        otpauthUrl: otpauthUrl(secret, invite.email),
      };
    },

    /**
     * SA02: confirms a TOTP code and creates the admin. A new account gets the password; an
     * existing account (e.g. a former admin) must prove its current password instead.
     */
    async acceptInvite(body: AcceptAdminInviteBody, now = new Date()) {
      const invite0 = await inviteByToken(db, body.token, now);
      const [account0] = await db
        .select()
        .from(users)
        .where(eq(users.email, invite0.email))
        .limit(1);
      if (!account0) {
        const problem = checkPasswordPolicy(body.password, invite0.email);
        if (problem) {
          throw new AppError('WEAK_PASSWORD', 400, 'Password does not meet the requirements', {
            reason: problem,
          });
        }
        if (breachChecker && (await breachChecker.isBreached(body.password))) {
          throw new AppError('WEAK_PASSWORD', 400, 'This password has appeared in a data breach', {
            reason: 'BREACHED',
          });
        }
      }
      const passwordHash = account0 ? null : await hash(body.password);
      if (account0) {
        if (account0.status !== 'active' || account0.kind !== 'person') {
          throw AdminUserErrors.accountUnavailable();
        }
        if (!account0.passwordHash || !(await verify(account0.passwordHash, body.password))) {
          throw AdminUserErrors.wrongPassword();
        }
      }
      return db.transaction(async (tx) => {
        const invite = await inviteByToken(tx, body.token, now, true);
        if (!invite.totpSecretEnc) throw AdminUserErrors.enrolFirst();
        const step = verifyTotp(decrypt(key(), invite.totpSecretEnc), body.code, now);
        if (step === null) throw AdminUserErrors.totpInvalid();
        let userId = account0?.id;
        if (!userId) {
          const [user] = await tx
            .insert(users)
            .values({
              email: invite.email,
              emailVerifiedAt: now,
              passwordHash: passwordHash!,
              firstName: body.firstName?.trim() || invite.firstName,
              lastName: body.lastName?.trim() || invite.lastName,
              locale: invite.locale,
            })
            .returning({ id: users.id });
          userId = user!.id;
        } else {
          const [already] = await tx
            .select({ id: adminUsers.userId })
            .from(adminUsers)
            .where(eq(adminUsers.userId, userId))
            .limit(1);
          if (already) throw AdminUserErrors.alreadyAdmin();
        }
        await tx.insert(adminUsers).values({
          userId,
          role: invite.role,
          totpSecretEnc: invite.totpSecretEnc,
          totpLastStep: step,
        });
        await tx
          .update(adminInvites)
          .set({ acceptedAt: now, acceptedUserId: userId, tokenHash: null, updatedAt: now })
          .where(eq(adminInvites.id, invite.id));
        await recordAudit(
          tx,
          { ...SYSTEM_ACTOR, actorUserId: userId, actorRole: `admin:${invite.role}` },
          {
            action: 'admin.admin_invite_accepted',
            entity: 'admin_user',
            entityId: userId,
            after: { role: invite.role, inviteId: invite.id },
          },
        );
        return { email: invite.email, role: invite.role };
      });
    },

    async list() {
      const rows = await db
        .select({
          userId: users.id,
          firstName: users.firstName,
          lastName: users.lastName,
          email: users.email,
          status: users.status,
          role: adminUsers.role,
          lastLoginAt: users.lastLoginAt,
          createdAt: adminUsers.createdAt,
        })
        .from(adminUsers)
        .innerJoin(users, eq(users.id, adminUsers.userId))
        .orderBy(asc(adminUsers.role), asc(users.email));
      return rows.map((r) => ({
        ...r,
        name: [r.firstName, r.lastName].filter(Boolean).join(' ') || null,
      }));
    },

    async setRole(userId: string, body: { role: AdminRole; reason: string }, ctx: AuditContext) {
      await db.transaction(async (tx) => {
        const target = await lockTarget(tx, ctx.actorUserId, userId);
        if (target.admin.role === body.role) throw AdminUserErrors.sameRole();
        if (target.admin.role === 'super' && (await otherSupers(tx, userId)) === 0) {
          throw AdminUserErrors.lastSuper();
        }
        await tx.update(adminUsers).set({ role: body.role }).where(eq(adminUsers.userId, userId));
        await endSessions(tx, userId);
        await recordAudit(tx, ctx, {
          action: 'admin.admin_role_changed',
          entity: 'admin_user',
          entityId: userId,
          before: { role: target.admin.role },
          after: { role: body.role },
          reason: body.reason,
        });
      });
    },

    /** Removes admin access; the person's account stays (they may also be a customer). */
    async revoke(userId: string, body: { reason: string }, ctx: AuditContext) {
      await db.transaction(async (tx) => {
        const target = await lockTarget(tx, ctx.actorUserId, userId);
        if (target.admin.role === 'super' && (await otherSupers(tx, userId)) === 0) {
          throw AdminUserErrors.lastSuper();
        }
        await tx.delete(adminUsers).where(eq(adminUsers.userId, userId));
        await endSessions(tx, userId);
        await recordAudit(tx, ctx, {
          action: 'admin.admin_revoked',
          entity: 'admin_user',
          entityId: userId,
          before: { role: target.admin.role },
          reason: body.reason,
        });
      });
    },
  };
}

export type AdminUsersService = ReturnType<typeof createAdminUsersService>;
