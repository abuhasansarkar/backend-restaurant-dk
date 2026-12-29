import { and, eq, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { adminUsers } from '../models/users.js';
import { decrypt } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { verifyTotp } from '../utils/totp.js';
import { recordAudit, type AuditContext } from './audit.service.js';

/** Header that carries a fresh authenticator code for sensitive admin actions (F29). */
export const STEP_UP_HEADER = 'x-totp-code';

export const StepUpErrors = {
  required: () =>
    new AppError('TOTP_REQUIRED', 401, 'This action needs a fresh authenticator code', {
      header: STEP_UP_HEADER,
    }),
  invalid: () => new AppError('TOTP_INVALID', 401, 'Invalid authentication code'),
};

/**
 * Step-up for admin actions that hand out sensitive data (F29): besides the session's TOTP at
 * sign-in, the request carries a new code. Each code is accepted once, sharing the replay guard of
 * the sign-in (`admin_users.totp_last_step`), so the code used to sign in cannot be reused: wait
 * for the next one.
 */
export function createStepUpService({
  db,
  encryptionKey,
  skip = false,
}: {
  db: Db;
  encryptionKey: Buffer;
  /** DEV_SKIP_ADMIN_TOTP (local development only). */
  skip?: boolean;
}) {
  return {
    async verify(userId: string, code: string | undefined, ctx: AuditContext): Promise<void> {
      if (skip) return;
      if (!code) throw StepUpErrors.required();
      const [admin] = await db
        .select()
        .from(adminUsers)
        .where(eq(adminUsers.userId, userId))
        .limit(1);
      const failed = async (reason: string) => {
        await recordAudit(db, ctx, {
          action: 'auth.step_up_failed',
          entity: 'user',
          entityId: userId,
          reason,
        });
        return StepUpErrors.invalid();
      };
      if (!admin) throw await failed('not_admin');
      let step: number | null;
      try {
        step = verifyTotp(decrypt(encryptionKey, admin.totpSecretEnc), code.trim());
      } catch {
        step = null; // an unreadable secret never passes
      }
      if (step === null) throw await failed('totp_invalid');
      const updated = await db
        .update(adminUsers)
        .set({ totpLastStep: step })
        .where(
          and(
            eq(adminUsers.userId, userId),
            or(isNull(adminUsers.totpLastStep), sql`${adminUsers.totpLastStep} < ${step}`),
          ),
        )
        .returning({ userId: adminUsers.userId });
      if (updated.length === 0) throw await failed('totp_replay');
    },
  };
}

export type StepUpService = ReturnType<typeof createStepUpService>;
