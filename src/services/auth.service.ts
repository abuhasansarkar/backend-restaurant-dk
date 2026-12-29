import { nativeDevices } from '../models/mobile.js';
import { hash, verify } from '@node-rs/argon2';
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { AuthConfig } from '../config/app-config.js';
import { DEVICE_SESSION_TTL_MS } from '../config/staff.js';
import type { Db } from '../config/db.js';
import type { GoogleIdentity } from '../integrations/oauth/google-provider.js';
import type { PasswordBreachChecker } from '../integrations/passwords/breach-checker.js';
import {
  emailTokens,
  refreshTokens,
  userIdentities,
  type IdentityProvider,
} from '../models/auth.js';
import { merchantMemberships } from '../models/merchants.js';
import { adminUsers, type AdminRole, type Locale, type User } from '../models/users.js';
import { usersRepository, type DbOrTx } from '../repositories/users.repository.js';
import type { IssuedSession } from '../utils/cookies.js';
import { decrypt, randomToken, sha256 } from '../utils/crypto.js';
import { AppError, getPgErrorCode } from '../utils/errors.js';
import { checkPasswordPolicy } from '../utils/password-policy.js';
import { verifyTotp } from '../utils/totp.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { closeEmailCodes, consumeEmailCode, emailCodeError } from './email-code.service.js';
import { enqueueEvent } from './outbox.service.js';
import type { TokenService } from './token.service.js';

export const CUSTOMER_SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
export const ADMIN_SESSION_TTL_MS = 8 * 3600 * 1000;
/** Two tabs refreshing at once must not be treated as token theft. */
export const REFRESH_REUSE_GRACE_MS = 10_000;

export const AUTH_EVENTS = {
  emailVerificationRequested: 'auth.email_verification_requested',
  passwordResetRequested: 'auth.password_reset_requested',
  registerExistingAttempt: 'auth.register_existing_attempt',
  /** Google or Apple (`payload.provider`) was linked to an existing account: a notice to its email. */
  googleLinked: 'auth.google_linked',
  /** F31: a code to the new address and a notice to the current one. */
  emailChangeRequested: 'auth.email_change_requested',
} as const;

export interface RequestMeta {
  native?: boolean;
  ip?: string;
  userAgent?: string;
  requestId?: string;
}

/** Audit actions written by this service (F04 §3). */
export const AUTH_AUDIT = {
  login: 'auth.login',
  loginFailed: 'auth.login_failed',
  logoutAll: 'auth.logout_all',
  passwordReset: 'auth.password_reset',
  identityLinked: 'auth.identity_linked',
} as const;

const auditCtx = (meta: RequestMeta, userId: string, actorRole: string): AuditContext => ({
  actorUserId: userId,
  actorRole,
  ip: meta.ip ?? null,
  userAgent: meta.userAgent ?? null,
  requestId: meta.requestId ?? null,
});

export interface SessionResult extends IssuedSession {
  user: User;
  adminRole?: AdminRole;
  mfa: boolean;
}

export type LoginResult =
  ({ kind: 'session' } & SessionResult) | { kind: 'mfa_challenge'; challengeToken: string };

const PROVIDER_NAMES: Record<IdentityProvider, string> = { google: 'Google', apple: 'Apple' };

const Err = {
  invalidCredentials: () => new AppError('INVALID_CREDENTIALS', 401, 'Wrong email or password'),
  blocked: () => new AppError('ACCOUNT_BLOCKED', 403, 'This account is blocked'),
  /** The account exists and the password is right, but it signs in on another page. */
  wrongPortal: (portal: 'admin' | 'customer') =>
    new AppError(
      'WRONG_PORTAL',
      403,
      portal === 'admin'
        ? 'Admin accounts sign in on the admin login page'
        : 'This is not an admin account; use the customer or business login',
      { portal },
    ),
  sessionInvalid: () => new AppError('SESSION_INVALID', 401, 'Session expired, please log in'),
  tokenReused: () =>
    new AppError('TOKEN_REUSED', 401, 'Session was used elsewhere; all devices were logged out'),
  tokenInvalid: () => new AppError('TOKEN_INVALID', 400, 'The link is invalid or has expired'),
  totpInvalid: () => new AppError('TOTP_INVALID', 401, 'Invalid authentication code'),
  providerEmailUnverified: (p: IdentityProvider) =>
    new AppError(
      `${p.toUpperCase()}_EMAIL_UNVERIFIED`,
      403,
      `${PROVIDER_NAMES[p]} has not verified this email address`,
    ),
  providerBusinessAccount: (p: IdentityProvider) =>
    new AppError(
      `${p.toUpperCase()}_BUSINESS_ACCOUNT`,
      403,
      'Business and admin accounts sign in with email and password',
    ),
  providerAccountMismatch: (p: IdentityProvider) =>
    new AppError(
      `${p.toUpperCase()}_ACCOUNT_MISMATCH`,
      409,
      `This account is already linked to another ${PROVIDER_NAMES[p]} account`,
    ),
  accountClosed: () => new AppError('ACCOUNT_CLOSED', 403, 'This account has been closed'),
};

/** Who Google or Apple says signed in (Apple can leave out the email). */
export type ProviderIdentity = Omit<GoogleIdentity, 'email'> & {
  email?: string;
  /** Encrypted; only Apple needs one (revoked when the account is deleted). */
  refreshTokenEnc?: string;
};

/** First and last name from the provider's claims (given/family, else the display name split). */
function namesFrom(identity: ProviderIdentity): {
  firstName: string | null;
  lastName: string | null;
} {
  const clip = (v: string | undefined) => (v?.trim() ? v.trim().slice(0, 80) : null);
  if (identity.givenName || identity.familyName) {
    return { firstName: clip(identity.givenName), lastName: clip(identity.familyName) };
  }
  const [first, ...rest] = (identity.name ?? '').trim().split(/\s+/);
  return { firstName: clip(first), lastName: clip(rest.join(' ')) };
}

export interface AuthServiceDeps {
  db: Db;
  config: AuthConfig;
  tokens: TokenService;
  breachChecker: PasswordBreachChecker;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function createAuthService({ db, config, tokens, breachChecker }: AuthServiceDeps) {
  // Verifying against this keeps response time the same for unknown emails (no enumeration).
  const dummyHashPromise = hash(randomToken());

  async function assertAcceptablePassword(password: string, email?: string | null) {
    const problem = checkPasswordPolicy(password, email);
    if (problem) {
      throw new AppError('WEAK_PASSWORD', 400, 'Password does not meet the requirements', {
        reason: problem,
      });
    }
    if (await breachChecker.isBreached(password)) {
      throw new AppError('WEAK_PASSWORD', 400, 'This password has appeared in a data breach', {
        reason: 'BREACHED',
      });
    }
  }

  async function issueSession(
    tx: DbOrTx,
    user: User,
    opts: { mfa: boolean; familyId?: string; expiresAt?: Date; meta: RequestMeta },
  ): Promise<SessionResult> {
    const adminRole = await usersRepository.findAdminRole(tx, user.id);
    const familyId = opts.familyId ?? uuidv7();
    const refreshToken = randomToken();
    const ttl = adminRole
      ? ADMIN_SESSION_TTL_MS
      : user.kind === 'device'
        ? DEVICE_SESSION_TTL_MS
        : CUSTOMER_SESSION_TTL_MS;
    const refreshExpiresAt = opts.expiresAt ?? new Date(Date.now() + ttl);

    await tx.insert(refreshTokens).values({
      userId: user.id,
      familyId,
      tokenHash: sha256(refreshToken),
      mfa: opts.mfa,
      expiresAt: refreshExpiresAt,
      ip: opts.meta.ip ?? null,
      userAgent: opts.meta.userAgent?.slice(0, 300) ?? null,
    });

    const accessToken = await tokens.signAccess({
      userId: user.id,
      sessionId: familyId,
      managed: true,
      ...(opts.meta.native ? { native: true } : {}),
      mfa: opts.mfa,
      ...(adminRole ? { adminRole } : {}),
    });

    return {
      user,
      mfa: opts.mfa,
      ...(adminRole ? { adminRole } : {}),
      accessToken,
      refreshToken,
      refreshExpiresAt,
    };
  }

  async function revokeFamily(tx: DbOrTx, familyId: string) {
    await tx
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)));
    await tx.delete(nativeDevices).where(eq(nativeDevices.familyId, familyId));
  }

  async function revokeAllForUser(tx: DbOrTx, userId: string) {
    await tx
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
    await tx.delete(nativeDevices).where(eq(nativeDevices.userId, userId));
  }

  return {
    /** Policy + breach check, then the hash (F15: accounts created from a staff invite). */
    async preparePassword(password: string, email?: string | null): Promise<string> {
      await assertAcceptablePassword(password, email);
      return hash(password);
    },

    /**
     * A new session for a user another flow has already authenticated (accepted staff invite,
     * paired kitchen device). Never for admins: they must pass TOTP.
     */
    async startSession(user: User, meta: RequestMeta): Promise<SessionResult> {
      return db.transaction(async (tx) => {
        await usersRepository.update(tx, user.id, { lastLoginAt: new Date() });
        return issueSession(tx, user, { mfa: false, meta });
      });
    },

    /**
     * Always resolves the same way whether or not the email exists (no account enumeration).
     * An existing account owner gets an email telling them someone tried to register.
     */
    async register(input: {
      email: string;
      password: string;
      firstName: string;
      lastName: string;
      locale: Locale;
    }): Promise<void> {
      const email = normalizeEmail(input.email);
      await assertAcceptablePassword(input.password, email);
      const passwordHash = await hash(input.password);

      try {
        await db.transaction(async (tx) => {
          const existing = await usersRepository.findByEmail(tx, email);
          if (existing) {
            await enqueueEvent(tx, {
              aggregate: 'user',
              aggregateId: existing.id,
              eventType: AUTH_EVENTS.registerExistingAttempt,
              payload: { userId: existing.id },
            });
            return;
          }
          const user = await usersRepository.createCustomer(tx, {
            email,
            passwordHash,
            firstName: input.firstName.trim(),
            lastName: input.lastName.trim(),
            locale: input.locale,
          });
          await enqueueEvent(tx, {
            aggregate: 'user',
            aggregateId: user.id,
            eventType: AUTH_EVENTS.emailVerificationRequested,
            payload: { userId: user.id },
          });
        });
      } catch (err) {
        // A concurrent registration with the same email won the race: same outward response.
        if (getPgErrorCode(err) !== '23505') throw err;
      }
    },

    async login(
      input: { email: string; password: string; portal?: 'customer' | 'merchant' | 'admin' },
      meta: RequestMeta,
    ): Promise<LoginResult> {
      const user = await usersRepository.findByEmail(db, normalizeEmail(input.email));
      if (!user?.passwordHash || user.status === 'deleted') {
        await verify(await dummyHashPromise, input.password);
        throw Err.invalidCredentials();
      }
      const passwordOk = await verify(user.passwordHash, input.password);
      const adminRole = await usersRepository.findAdminRole(db, user.id);
      if (!passwordOk) {
        // Failed admin logins are security events (F04 §3); customer failures are not audited.
        if (adminRole) {
          await recordAudit(db, auditCtx(meta, user.id, `admin:${adminRole}`), {
            action: AUTH_AUDIT.loginFailed,
            entity: 'user',
            entityId: user.id,
            reason: 'wrong_password',
          });
        }
        throw Err.invalidCredentials();
      }
      if (user.status === 'blocked') throw Err.blocked();
      // Separate sign-in pages: admins only on the admin page, everyone else only elsewhere.
      if (input.portal === 'admin' && !adminRole) throw Err.wrongPortal('customer');
      if (input.portal && input.portal !== 'admin' && adminRole) throw Err.wrongPortal('admin');

      if (adminRole && config.skipAdminTotp) {
        // DEV_SKIP_ADMIN_TOTP (local development only): a full admin session without the code.
        return db.transaction(async (tx) => {
          await usersRepository.update(tx, user.id, { lastLoginAt: new Date() });
          await recordAudit(tx, auditCtx(meta, user.id, `admin:${adminRole}`), {
            action: AUTH_AUDIT.login,
            entity: 'user',
            entityId: user.id,
            reason: 'dev_skip_totp',
          });
          return {
            kind: 'session' as const,
            ...(await issueSession(tx, user, { mfa: true, meta })),
          };
        });
      }
      if (adminRole) {
        return { kind: 'mfa_challenge', challengeToken: await tokens.signMfaChallenge(user.id) };
      }

      return db.transaction(async (tx) => {
        await usersRepository.update(tx, user.id, { lastLoginAt: new Date() });
        // Staff logins are audited (with their merchant); customer logins are not.
        const [membership] = await tx
          .select({
            merchantId: merchantMemberships.merchantId,
            isOwner: merchantMemberships.isOwner,
          })
          .from(merchantMemberships)
          .where(
            and(eq(merchantMemberships.userId, user.id), eq(merchantMemberships.status, 'active')),
          )
          .limit(1);
        if (membership) {
          await recordAudit(tx, auditCtx(meta, user.id, membership.isOwner ? 'owner' : 'staff'), {
            action: AUTH_AUDIT.login,
            entity: 'user',
            entityId: user.id,
            merchantId: membership.merchantId,
          });
        }
        return {
          kind: 'session' as const,
          ...(await issueSession(tx, user, { mfa: false, meta })),
        };
      });
    },

    /**
     * Sign in with Google (F02 §13) or Apple (F36), for customers only. The account is found by the
     * provider's subject; else the provider is linked to the account with the same (verified) email;
     * else a customer account is created, its email already verified.
     *
     * Linking to an account whose email was never verified clears its password and ends its
     * sessions: whoever registered that address without owning it loses access (pre-hijacking).
     */
    async signInWithProvider(
      provider: IdentityProvider,
      identity: ProviderIdentity,
      opts: { locale: Locale },
      meta: RequestMeta,
    ): Promise<SessionResult> {
      if (identity.email && !identity.emailVerified) throw Err.providerEmailUnverified(provider);
      const email = identity.email ? normalizeEmail(identity.email) : null;
      const refreshToken = identity.refreshTokenEnc
        ? { refreshTokenEnc: identity.refreshTokenEnc }
        : {};

      const attempt = () =>
        db.transaction(async (tx) => {
          const now = new Date();
          const [linked] = await tx
            .select()
            .from(userIdentities)
            .where(
              and(
                eq(userIdentities.provider, provider),
                eq(userIdentities.subject, identity.subject),
              ),
            )
            .limit(1);
          // Without an email there is nothing to find or create an account with.
          if (!linked && !email) throw Err.providerEmailUnverified(provider);
          let user = linked
            ? await usersRepository.findById(tx, linked.userId)
            : await usersRepository.findByEmail(tx, email!);

          if (!user) {
            user = await usersRepository.createCustomer(tx, {
              email,
              passwordHash: null,
              ...namesFrom(identity),
              locale: opts.locale,
              emailVerifiedAt: now,
              lastLoginAt: now,
            });
            await tx.insert(userIdentities).values({
              userId: user.id,
              provider,
              subject: identity.subject,
              email,
              lastUsedAt: now,
              ...refreshToken,
            });
            return issueSession(tx, user, { mfa: false, meta });
          }

          if (user.status === 'blocked') throw Err.blocked();
          if (user.status !== 'active') throw Err.accountClosed();
          const adminRole = await usersRepository.findAdminRole(tx, user.id);
          const [membership] = await tx
            .select({ id: merchantMemberships.id })
            .from(merchantMemberships)
            .where(
              and(
                eq(merchantMemberships.userId, user.id),
                eq(merchantMemberships.status, 'active'),
              ),
            )
            .limit(1);
          if (adminRole || membership || user.kind !== 'person') {
            throw Err.providerBusinessAccount(provider);
          }

          if (linked) {
            await tx
              .update(userIdentities)
              .set({ lastUsedAt: now, ...(email ? { email } : {}), ...refreshToken })
              .where(eq(userIdentities.id, linked.id));
            await usersRepository.update(tx, user.id, { lastLoginAt: now });
            return issueSession(tx, user, { mfa: false, meta });
          }

          // First Google/Apple sign-in for an existing account with this email: link it.
          const [other] = await tx
            .select({ id: userIdentities.id })
            .from(userIdentities)
            .where(and(eq(userIdentities.userId, user.id), eq(userIdentities.provider, provider)))
            .limit(1);
          if (other) throw Err.providerAccountMismatch(provider);

          const unverified = !user.emailVerifiedAt;
          await tx.insert(userIdentities).values({
            userId: user.id,
            provider,
            subject: identity.subject,
            email,
            lastUsedAt: now,
            ...refreshToken,
          });
          const changes = {
            emailVerifiedAt: user.emailVerifiedAt ?? now,
            lastLoginAt: now,
            ...(unverified ? { passwordHash: null } : {}),
          };
          await usersRepository.update(tx, user.id, changes);
          if (unverified) {
            await revokeAllForUser(tx, user.id);
            await closeEmailCodes(tx, user.id, now);
          }
          await recordAudit(tx, auditCtx(meta, user.id, 'user'), {
            action: AUTH_AUDIT.identityLinked,
            entity: 'user',
            entityId: user.id,
            metadata: { provider, passwordCleared: unverified },
          });
          await enqueueEvent(tx, {
            aggregate: 'user',
            aggregateId: user.id,
            eventType: AUTH_EVENTS.googleLinked,
            payload: { userId: user.id, provider },
          });
          return issueSession(tx, { ...user, ...changes }, { mfa: false, meta });
        });

      try {
        return await attempt();
      } catch (err) {
        // A concurrent first sign-in created the account or the link: the second try finds it.
        if (getPgErrorCode(err) !== '23505') throw err;
        return attempt();
      }
    },

    async verifyAdminTotp(
      input: { challengeToken: string; code: string },
      meta: RequestMeta,
    ): Promise<SessionResult> {
      const userId = await tokens.verifyMfaChallenge(input.challengeToken);
      if (!userId) throw new AppError('CHALLENGE_EXPIRED', 401, 'Please log in again');

      const [user, admin] = await Promise.all([
        usersRepository.findById(db, userId),
        usersRepository.findAdmin(db, userId),
      ]);
      if (!user || !admin || user.status !== 'active') throw Err.invalidCredentials();

      const ctx = auditCtx(meta, user.id, `admin:${admin.role}`);
      const failed = async (reason: string) => {
        await recordAudit(db, ctx, {
          action: AUTH_AUDIT.loginFailed,
          entity: 'user',
          entityId: user.id,
          reason,
        });
        return Err.totpInvalid();
      };

      const step = verifyTotp(decrypt(config.encryptionKey, admin.totpSecretEnc), input.code);
      if (step === null) throw await failed('totp_invalid');

      const session = await db.transaction(async (tx) => {
        // Accept each code once: the update only succeeds for a step newer than the last one used.
        const updated = await tx
          .update(adminUsers)
          .set({ totpLastStep: step })
          .where(
            and(
              eq(adminUsers.userId, userId),
              or(isNull(adminUsers.totpLastStep), sql`${adminUsers.totpLastStep} < ${step}`),
            ),
          )
          .returning({ userId: adminUsers.userId });
        if (updated.length === 0) return null; // replayed code

        await usersRepository.update(tx, user.id, { lastLoginAt: new Date() });
        await recordAudit(tx, ctx, { action: AUTH_AUDIT.login, entity: 'user', entityId: user.id });
        return issueSession(tx, user, { mfa: true, meta });
      });
      if (!session) throw await failed('totp_replay');
      return session;
    },

    async refresh(rawToken: string, meta: RequestMeta): Promise<SessionResult> {
      const outcome = await db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(refreshTokens)
          .where(eq(refreshTokens.tokenHash, sha256(rawToken)))
          .limit(1)
          .for('update');

        if (!row || row.revokedAt || row.expiresAt <= new Date()) {
          return { error: Err.sessionInvalid() };
        }

        if (row.usedAt) {
          if (Date.now() - row.usedAt.getTime() > REFRESH_REUSE_GRACE_MS) {
            await revokeFamily(tx, row.familyId);
            return { error: Err.tokenReused() };
          }
          // Within the grace window: a parallel refresh from another tab. Issue another token.
        }

        const user = await usersRepository.findById(tx, row.userId);
        if (!user || user.status !== 'active') {
          await revokeFamily(tx, row.familyId);
          return { error: user?.status === 'blocked' ? Err.blocked() : Err.sessionInvalid() };
        }

        if (!row.usedAt) {
          await tx
            .update(refreshTokens)
            .set({ usedAt: new Date() })
            .where(eq(refreshTokens.id, row.id));
        }

        return {
          session: await issueSession(tx, user, {
            mfa: row.mfa,
            familyId: row.familyId,
            // Admin sessions have an absolute 8 h lifetime; customer/staff sessions slide.
            ...(row.mfa ? { expiresAt: row.expiresAt } : {}),
            meta,
          }),
        };
      });

      // Thrown outside the transaction so the family revocation is committed.
      if ('error' in outcome) throw outcome.error;
      return outcome.session;
    },

    async logout(rawToken: string | undefined): Promise<void> {
      if (!rawToken) return;
      const [row] = await db
        .select({ familyId: refreshTokens.familyId })
        .from(refreshTokens)
        .where(eq(refreshTokens.tokenHash, sha256(rawToken)))
        .limit(1);
      if (row) await revokeFamily(db, row.familyId);
    },

    async logoutAll(userId: string, meta: RequestMeta, actorRole = 'user'): Promise<void> {
      await db.transaction(async (tx) => {
        await revokeAllForUser(tx, userId);
        await recordAudit(tx, auditCtx(meta, userId, actorRole), {
          action: AUTH_AUDIT.logoutAll,
          entity: 'user',
          entityId: userId,
        });
      });
    },

    async verifyEmail(rawToken: string): Promise<void> {
      await db.transaction(async (tx) => {
        const [token] = await tx
          .update(emailTokens)
          .set({ usedAt: new Date() })
          .where(
            and(
              eq(emailTokens.tokenHash, sha256(rawToken)),
              eq(emailTokens.purpose, 'verify_email'),
              isNull(emailTokens.usedAt),
              gt(emailTokens.expiresAt, new Date()),
            ),
          )
          .returning({ userId: emailTokens.userId });
        if (!token) throw Err.tokenInvalid();
        await usersRepository.update(tx, token.userId, { emailVerifiedAt: new Date() });
        await closeEmailCodes(tx, token.userId);
      });
    },

    /**
     * The 6-digit code from the verification email. An unknown, inactive or already verified
     * address answers like an expired code (no enumeration).
     */
    async verifyEmailCode(input: { email: string; code: string }): Promise<void> {
      const user = await usersRepository.findByEmail(db, normalizeEmail(input.email));
      if (!user || user.status !== 'active' || user.emailVerifiedAt) {
        throw emailCodeError({ ok: false, error: 'expired' });
      }
      const outcome = await db.transaction(async (tx) => {
        const result = await consumeEmailCode(tx, config.encryptionKey, user.id, input.code);
        if (!result.ok) return result;
        await usersRepository.update(tx, user.id, { emailVerifiedAt: new Date() });
        // The link of the same email stops working too.
        await tx
          .update(emailTokens)
          .set({ usedAt: new Date() })
          .where(
            and(
              eq(emailTokens.userId, user.id),
              eq(emailTokens.purpose, 'verify_email'),
              isNull(emailTokens.usedAt),
            ),
          );
        return result;
      });
      // Thrown after the commit, so a wrong try is counted.
      if (!outcome.ok) throw emailCodeError(outcome);
    },

    /**
     * Sends a fresh verification email (new link and code). Always succeeds outwardly: an unknown,
     * inactive or already verified address gets nothing (no enumeration).
     */
    async resendVerification(email: string): Promise<void> {
      const user = await usersRepository.findByEmail(db, normalizeEmail(email));
      if (!user || user.status !== 'active' || user.emailVerifiedAt) return;
      await db.transaction(async (tx) => {
        await enqueueEvent(tx, {
          aggregate: 'user',
          aggregateId: user.id,
          eventType: AUTH_EVENTS.emailVerificationRequested,
          payload: { userId: user.id, resend: true },
        });
      });
    },

    /** Always succeeds outwardly (no enumeration). The email is sent by the worker. */
    async forgotPassword(email: string): Promise<void> {
      const user = await usersRepository.findByEmail(db, normalizeEmail(email));
      if (!user || user.status !== 'active') return;
      await enqueueEvent(db, {
        aggregate: 'user',
        aggregateId: user.id,
        eventType: AUTH_EVENTS.passwordResetRequested,
        payload: { userId: user.id },
      });
    },

    async resetPassword(
      input: { token: string; password: string },
      meta: RequestMeta = {},
    ): Promise<void> {
      const tokenHash = sha256(input.token);
      const [token] = await db
        .select()
        .from(emailTokens)
        .where(
          and(
            eq(emailTokens.tokenHash, tokenHash),
            eq(emailTokens.purpose, 'reset_password'),
            isNull(emailTokens.usedAt),
            gt(emailTokens.expiresAt, new Date()),
          ),
        )
        .limit(1);
      if (!token) throw Err.tokenInvalid();

      const user = await usersRepository.findById(db, token.userId);
      if (!user || user.status !== 'active') throw Err.tokenInvalid();
      await assertAcceptablePassword(input.password, user.email);
      const passwordHash = await hash(input.password);

      await db.transaction(async (tx) => {
        // Consume this and every other open reset token for the user (single use, race-safe).
        const consumed = await tx
          .update(emailTokens)
          .set({ usedAt: new Date() })
          .where(
            and(
              eq(emailTokens.userId, user.id),
              eq(emailTokens.purpose, 'reset_password'),
              isNull(emailTokens.usedAt),
            ),
          )
          .returning({ id: emailTokens.id });
        if (!consumed.some((t) => t.id === token.id)) throw Err.tokenInvalid();

        await usersRepository.update(tx, user.id, {
          passwordHash,
          // Following the emailed link proves the user controls the address.
          emailVerifiedAt: user.emailVerifiedAt ?? new Date(),
        });
        await revokeAllForUser(tx, user.id);
        await recordAudit(tx, auditCtx(meta, user.id, 'user'), {
          action: AUTH_AUDIT.passwordReset,
          entity: 'user',
          entityId: user.id,
          metadata: { sessionsRevoked: true },
        });
      });
    },

    /** After a successful verify_phone OTP. A verified number can belong to only one account. */
    async setVerifiedPhone(userId: string, phone: string): Promise<User> {
      try {
        await usersRepository.update(db, userId, { phoneE164: phone, phoneVerifiedAt: new Date() });
      } catch (err) {
        if (getPgErrorCode(err) === '23505') {
          throw new AppError(
            'PHONE_IN_USE',
            409,
            'This phone number is already used by another account',
          );
        }
        throw err;
      }
      const user = await usersRepository.findById(db, userId);
      if (!user) throw Err.sessionInvalid();
      return user;
    },

    async getUser(userId: string) {
      const user = await usersRepository.findById(db, userId);
      if (!user || user.status !== 'active') throw Err.sessionInvalid();
      return user;
    },

    /** Removes expired tokens/codes. Run hourly by the worker. */
    async cleanupExpired(now = new Date()): Promise<void> {
      const dayAgo = new Date(now.getTime() - 24 * 3600 * 1000);
      await db.delete(refreshTokens).where(lte(refreshTokens.expiresAt, dayAgo));
      await db.delete(emailTokens).where(lte(emailTokens.expiresAt, dayAgo));
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
