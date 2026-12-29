import type { Db } from '../../config/db.js';
import { logger } from '../../config/logger.js';
import type { Mailer } from '../../integrations/email/mailer.js';
import { emailTokens, type EmailTokenPurpose } from '../../models/auth.js';
import { usersRepository } from '../../repositories/users.repository.js';
import { AUTH_EVENTS } from '../../services/auth.service.js';
import { issueEmailVerificationCode } from '../../services/email-code.service.js';
import { randomToken, sha256 } from '../../utils/crypto.js';
import { authEmails, frontendLink } from '../../views/emails/auth.emails.js';
import type { DomainEventJob } from '../queues.js';

export interface AuthEmailDeps {
  db: Db;
  mailer: Mailer;
  appPublicUrl: string;
  /** Keys the HMAC of the email verification code. */
  encryptionKey: Buffer;
}

const TOKEN_TTL_MS: Record<EmailTokenPurpose, number> = {
  verify_email: 24 * 3600 * 1000,
  reset_password: 3600 * 1000,
};

/**
 * The secret link token is created here, in the worker, so it never sits in the outbox table.
 * A retried job creates a fresh token; older unused ones simply expire. The verification code is
 * made the same way, and a new one replaces the older open code.
 */
async function createLinkToken(db: Db, userId: string, purpose: EmailTokenPurpose) {
  const token = randomToken();
  await db.insert(emailTokens).values({
    userId,
    purpose,
    tokenHash: sha256(token),
    expiresAt: new Date(Date.now() + TOKEN_TTL_MS[purpose]),
  });
  return token;
}

/** "m•••@example.dk": enough for the owner to recognise it. */
export const maskEmail = (email: string) => email.replace(/^(.)[^@]*/, '$1•••');

export const AUTH_EMAIL_EVENT_TYPES = new Set<string>(Object.values(AUTH_EVENTS));

export async function handleAuthEmailEvent(event: DomainEventJob, deps: AuthEmailDeps) {
  const userId = event.payload.userId;
  if (typeof userId !== 'string') return;
  const user = await usersRepository.findById(deps.db, userId);
  if (!user?.email || user.status !== 'active') {
    logger.info({ eventType: event.eventType }, 'Auth email skipped (user not active)');
    return;
  }

  const base = deps.appPublicUrl;
  let email;
  switch (event.eventType) {
    case AUTH_EVENTS.emailVerificationRequested: {
      if (user.emailVerifiedAt) return;
      const token = await createLinkToken(deps.db, user.id, 'verify_email');
      const code = await issueEmailVerificationCode(deps.db, deps.encryptionKey, user.id);
      email = authEmails.verifyEmail(
        user.locale,
        frontendLink(base, user.locale, '/verify', token),
        code,
      );
      break;
    }
    case AUTH_EVENTS.passwordResetRequested: {
      const token = await createLinkToken(deps.db, user.id, 'reset_password');
      email = authEmails.resetPassword(
        user.locale,
        frontendLink(base, user.locale, '/reset', token),
      );
      break;
    }
    case AUTH_EVENTS.registerExistingAttempt: {
      const token = await createLinkToken(deps.db, user.id, 'reset_password');
      email = authEmails.registerExisting(
        user.locale,
        frontendLink(base, user.locale, '/reset', token),
      );
      break;
    }
    case AUTH_EVENTS.googleLinked: {
      const token = await createLinkToken(deps.db, user.id, 'reset_password');
      email = authEmails.googleLinked(
        user.locale,
        frontendLink(base, user.locale, '/reset', token),
        event.payload.provider === 'apple' ? 'Apple' : 'Google',
      );
      break;
    }
    case AUTH_EVENTS.emailChangeRequested: {
      const next = user.pendingEmail;
      if (!next || next === user.email) return;
      // Someone else's address: they get the "you already have an account" email, never a code.
      const owner = await usersRepository.findByEmail(deps.db, next);
      if (owner) {
        if (owner.status === 'active') {
          const token = await createLinkToken(deps.db, owner.id, 'reset_password');
          await deps.mailer.send({
            to: next,
            ...authEmails.registerExisting(
              owner.locale,
              frontendLink(base, owner.locale, '/reset', token),
            ),
          });
        }
      } else {
        const code = await issueEmailVerificationCode(
          deps.db,
          deps.encryptionKey,
          user.id,
          new Date(),
          { email: next },
        );
        await deps.mailer.send({ to: next, ...authEmails.changeEmail(user.locale, code) });
      }
      const token = await createLinkToken(deps.db, user.id, 'reset_password');
      email = authEmails.emailChangeNotice(
        user.locale,
        maskEmail(next),
        frontendLink(base, user.locale, '/reset', token),
      );
      break;
    }
    default:
      return;
  }

  await deps.mailer.send({ to: user.email, ...email });
}
