import { and, asc, eq, isNull, ne } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { refreshTokens } from '../models/auth.js';
import { adminUsers, users, type AdminRole } from '../models/users.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors } from '../utils/errors.js';
import { recordAudit, type AuditContext } from './audit.service.js';

/*
 * Admin accounts (F21). Creating one stays a CLI step (`npm run admin:create`): it prints a TOTP
 * secret, which must not travel through an API response. Here super admins see the accounts,
 * change roles and remove admin access. Nobody changes their own role, and the last super admin
 * stays. The person's sessions end, so the new role applies at the next sign-in.
 */

export const AdminUserErrors = {
  self: () => new AppError('CANNOT_CHANGE_SELF', 409, 'You cannot change your own admin access'),
  lastSuper: () => new AppError('LAST_SUPER_ADMIN', 409, 'There must be at least one super admin'),
  sameRole: () => new AppError('ROLE_UNCHANGED', 409, 'The admin already has this role'),
};

export function createAdminUsersService({ db }: { db: Db }) {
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
