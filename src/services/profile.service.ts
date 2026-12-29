import { verify } from '@node-rs/argon2';
import { and, eq, isNull, ne } from 'drizzle-orm';
import type { AuthConfig } from '../config/app-config.js';
import type { Db } from '../config/db.js';
import { emailTokens, refreshTokens } from '../models/auth.js';
import { nativeDevices } from '../models/mobile.js';
import type { User } from '../models/users.js';
import { usersRepository } from '../repositories/users.repository.js';
import { AppError, Errors, getPgErrorCode } from '../utils/errors.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { AUTH_EVENTS, normalizeEmail } from './auth.service.js';
import { closeEmailCodes, consumeEmailCode, emailCodeError } from './email-code.service.js';
import { enqueueEvent } from './outbox.service.js';

export const ProfileErrors = {
  /** Signed up with Google or Apple: there is no password to confirm the change with. */
  passwordRequired: () =>
    new AppError(
      'PASSWORD_REQUIRED',
      409,
      'Choose a password first (use "forgot password"), then change the email',
    ),
  wrongPassword: () => new AppError('REAUTH_FAILED', 403, 'Wrong password'),
  sameEmail: () => new AppError('EMAIL_UNCHANGED', 409, 'This is already your email address'),
  noPending: () => new AppError('OTP_EXPIRED', 400, 'The code has expired, request a new one'),
  emailInUse: () => new AppError('EMAIL_IN_USE', 409, 'This email address cannot be used'),
  adminAccount: () =>
    new AppError('ADMIN_ACCOUNT', 403, 'The email of an admin account cannot be changed here'),
};

/** F31: a person changes their own name and email. The phone number has its own SMS flow. */
export function createProfileService({ db, config }: { db: Db; config: AuthConfig }) {
  async function person(userId: string): Promise<User> {
    const user = await usersRepository.findById(db, userId);
    if (!user || user.status !== 'active') throw Errors.unauthorized();
    if (user.kind !== 'person') throw Errors.forbidden();
    return user;
  }

  return {
    async updateName(userId: string, body: { firstName: string; lastName: string }): Promise<User> {
      const user = await person(userId);
      await usersRepository.update(db, user.id, { ...body, updatedAt: new Date() });
      return { ...user, ...body };
    },

    /**
     * Sends a code to the new address; the account keeps its old one until the code is entered.
     * The answer never says whether the address belongs to somebody else (that person gets the
     * "you already have an account" email instead of a code).
     */
    async requestEmailChange(
      userId: string,
      body: { email: string; password: string },
      ctx: AuditContext,
    ): Promise<{ email: string }> {
      const user = await person(userId);
      if (await usersRepository.findAdminRole(db, userId)) throw ProfileErrors.adminAccount();
      if (!user.passwordHash) throw ProfileErrors.passwordRequired();
      if (!(await verify(user.passwordHash, body.password))) throw ProfileErrors.wrongPassword();
      const email = normalizeEmail(body.email);
      if (user.email === email) throw ProfileErrors.sameEmail();
      await db.transaction(async (tx) => {
        await usersRepository.update(tx, user.id, { pendingEmail: email });
        await closeEmailCodes(tx, user.id, new Date(), 'change_email');
        await enqueueEvent(tx, {
          aggregate: 'user',
          aggregateId: user.id,
          eventType: AUTH_EVENTS.emailChangeRequested,
          payload: { userId: user.id },
        });
        await recordAudit(tx, ctx, {
          action: 'account.email_change_requested',
          entity: 'user',
          entityId: user.id,
        });
      });
      return { email };
    },

    /** The code from the new address: it becomes the account's (verified) email. */
    async confirmEmailChange(
      userId: string,
      sessionId: string,
      code: string,
      ctx: AuditContext,
    ): Promise<User> {
      const user = await person(userId);
      const email = user.pendingEmail;
      if (!email) throw ProfileErrors.noPending();
      const now = new Date();
      let outcome;
      try {
        outcome = await db.transaction(async (tx) => {
          const result = await consumeEmailCode(tx, config.encryptionKey, userId, code, now, {
            email,
          });
          if (!result.ok) return result;
          await usersRepository.update(tx, userId, {
            email,
            emailVerifiedAt: now,
            pendingEmail: null,
            updatedAt: now,
          });
          await closeEmailCodes(tx, userId, now);
          // Links sent to the old address stop working, and so do the other sessions.
          await tx
            .update(emailTokens)
            .set({ usedAt: now })
            .where(and(eq(emailTokens.userId, userId), isNull(emailTokens.usedAt)));
          await tx
            .update(refreshTokens)
            .set({ revokedAt: now })
            .where(
              and(
                eq(refreshTokens.userId, userId),
                ne(refreshTokens.familyId, sessionId),
                isNull(refreshTokens.revokedAt),
              ),
            );
          await tx
            .delete(nativeDevices)
            .where(and(eq(nativeDevices.userId, userId), ne(nativeDevices.familyId, sessionId)));
          await recordAudit(tx, ctx, {
            action: 'account.email_changed',
            entity: 'user',
            entityId: userId,
          });
          return result;
        });
      } catch (err) {
        // The address got an account of its own in the meantime.
        if (getPgErrorCode(err) === '23505') throw ProfileErrors.emailInUse();
        throw err;
      }
      // Thrown after the commit, so a wrong try is counted.
      if (!outcome.ok) throw emailCodeError(outcome);
      return { ...user, email, emailVerifiedAt: now, pendingEmail: null };
    },

    /** Forgets a change that was not confirmed. */
    async cancelEmailChange(userId: string): Promise<void> {
      await person(userId);
      await db.transaction(async (tx) => {
        await usersRepository.update(tx, userId, { pendingEmail: null });
        await closeEmailCodes(tx, userId, new Date(), 'change_email');
      });
    },
  };
}

export type ProfileService = ReturnType<typeof createProfileService>;
