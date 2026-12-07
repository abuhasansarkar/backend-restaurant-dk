import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { otpCodes } from '../models/auth.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { hmacSha256, numericCode, safeEqual } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { OTP_MAX_ATTEMPTS } from './otp.service.js';

/**
 * The 6-digit code in the verification email, next to the link: type it in instead of opening the
 * link (another device, a mail app that breaks links). Same rules as the SMS codes: only an HMAC is
 * stored, only the newest code works, five wrong tries and it is gone.
 */
export const EMAIL_CODE_TTL_MS = 30 * 60 * 1000;

export const emailCodeHash = (key: Buffer, userId: string, code: string) =>
  hmacSha256(key, `verify_email:${userId}:${code}`);

/**
 * Creates the code; called by the worker when it writes the email, so the code never sits in the
 * outbox. Older open codes of the user stop working.
 */
export async function issueEmailVerificationCode(
  db: Db,
  encryptionKey: Buffer,
  userId: string,
  now = new Date(),
): Promise<string> {
  const code = numericCode(6);
  await db.transaction(async (tx) => {
    await tx
      .update(otpCodes)
      .set({ expiresAt: now })
      .where(
        and(
          eq(otpCodes.userId, userId),
          eq(otpCodes.purpose, 'verify_email'),
          isNull(otpCodes.consumedAt),
          gt(otpCodes.expiresAt, now),
        ),
      );
    await tx.insert(otpCodes).values({
      purpose: 'verify_email',
      userId,
      codeHash: emailCodeHash(encryptionKey, userId, code),
      expiresAt: new Date(now.getTime() + EMAIL_CODE_TTL_MS),
    });
  });
  return code;
}

export type EmailCodeOutcome =
  | { ok: true }
  | { ok: false; error: 'expired' }
  | { ok: false; error: 'invalid'; attemptsLeft: number };

/**
 * Checks the user's newest open code inside the caller's transaction and consumes it on a match.
 * A wrong code counts an attempt; the caller throws (with `emailCodeError`) after the commit, so
 * the attempt is kept.
 */
export async function consumeEmailCode(
  tx: DbOrTx,
  encryptionKey: Buffer,
  userId: string,
  code: string,
  now = new Date(),
): Promise<EmailCodeOutcome> {
  const [row] = await tx
    .select()
    .from(otpCodes)
    .where(
      and(
        eq(otpCodes.userId, userId),
        eq(otpCodes.purpose, 'verify_email'),
        isNull(otpCodes.consumedAt),
        gt(otpCodes.expiresAt, now),
      ),
    )
    .orderBy(desc(otpCodes.createdAt))
    .limit(1)
    .for('update');
  if (!row || row.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, error: 'expired' };

  if (!safeEqual(row.codeHash, emailCodeHash(encryptionKey, userId, code))) {
    await tx
      .update(otpCodes)
      .set({ attempts: row.attempts + 1 })
      .where(eq(otpCodes.id, row.id));
    return { ok: false, error: 'invalid', attemptsLeft: OTP_MAX_ATTEMPTS - row.attempts - 1 };
  }
  await tx.update(otpCodes).set({ consumedAt: now }).where(eq(otpCodes.id, row.id));
  return { ok: true };
}

/** The same errors as the SMS codes, so the client handles both alike. */
export function emailCodeError(outcome: Exclude<EmailCodeOutcome, { ok: true }>): AppError {
  if (outcome.error === 'invalid' && outcome.attemptsLeft > 0) {
    return new AppError('OTP_INVALID', 400, 'Wrong code', { attemptsLeft: outcome.attemptsLeft });
  }
  return new AppError('OTP_EXPIRED', 400, 'The code has expired, request a new one');
}

/** After the address is verified (by link or code), nothing else should still verify it. */
export async function closeEmailCodes(tx: DbOrTx, userId: string, now = new Date()) {
  await tx
    .update(otpCodes)
    .set({ expiresAt: now })
    .where(
      and(
        eq(otpCodes.userId, userId),
        eq(otpCodes.purpose, 'verify_email'),
        isNull(otpCodes.consumedAt),
        gt(otpCodes.expiresAt, now),
      ),
    );
}
