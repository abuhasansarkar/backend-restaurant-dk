import { and, desc, eq, gt, isNull, lte } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';
import type { AuthConfig } from '../config/app-config.js';
import type { Db } from '../config/db.js';
import { logger } from '../config/logger.js';
import type { SmsProvider } from '../integrations/sms/sms-provider.js';
import { otpCodes, type PhoneOtpPurpose } from '../models/auth.js';
import type { Locale } from '../models/users.js';
import { hmacSha256, numericCode, safeEqual } from '../utils/crypto.js';
import { AppError } from '../utils/errors.js';
import { normalizePhone } from '../utils/phone.js';

export const OTP_TTL_MS = 5 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;

const SMS_TEXT: Record<Locale, (code: string) => string> = {
  da: (code) =>
    `Din kode til Restaurant DK er ${code}. Den udløber om 5 minutter. Del den ikke med andre.`,
  en: (code) => `Your Restaurant DK code is ${code}. It expires in 5 minutes. Do not share it.`,
};

export interface OtpServiceDeps {
  db: Db;
  redis: Redis;
  sms: SmsProvider;
  config: AuthConfig;
}

export function createOtpService({ db, redis, sms, config }: OtpServiceDeps) {
  // F02 §3: max 3 sends per phone per 15 min and 10 per day, max 5 per IP per hour.
  const limiters = {
    phoneShort: new RateLimiterRedis({
      storeClient: redis,
      keyPrefix: 'rl:otp:phone15m',
      points: 3,
      duration: 15 * 60,
      rejectIfRedisNotReady: true,
    }),
    phoneDay: new RateLimiterRedis({
      storeClient: redis,
      keyPrefix: 'rl:otp:phone1d',
      points: 10,
      duration: 24 * 3600,
      rejectIfRedisNotReady: true,
    }),
    ip: new RateLimiterRedis({
      storeClient: redis,
      keyPrefix: 'rl:otp:ip1h',
      points: 5,
      duration: 3600,
      rejectIfRedisNotReady: true,
    }),
  };

  const hashCode = (phone: string, purpose: PhoneOtpPurpose, code: string) =>
    hmacSha256(config.encryptionKey, `${purpose}:${phone}:${code}`);

  /**
   * DEV_SKIP_PHONE_OTP (local development only): checkout and profile numbers need no code.
   * Confirming an account deletion or export (`reauth`) always does.
   */
  const codeSkipped = (purpose: PhoneOtpPurpose) =>
    config.skipPhoneOtp === true && purpose !== 'reauth';

  function parsePhone(input: string): string {
    const phone = normalizePhone(input);
    if (!phone) throw new AppError('PHONE_INVALID', 400, 'Enter a valid mobile number');
    return phone;
  }

  async function consumeLimits(phone: string, ip: string | undefined) {
    try {
      await Promise.all([
        limiters.phoneShort.consume(phone),
        limiters.phoneDay.consume(phone),
        limiters.ip.consume(ip ?? 'unknown'),
      ]);
    } catch (err) {
      if (err instanceof RateLimiterRes) {
        const retryAfterSeconds = Math.max(1, Math.ceil(err.msBeforeNext / 1000));
        throw new AppError('OTP_RATE_LIMITED', 429, 'Too many codes requested, try again later', {
          retryAfterSeconds,
        });
      }
      // Fail closed: without the limiter, SMS sending could be abused (cost + spam).
      logger.error({ err }, 'OTP rate limiter unavailable');
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Please try again shortly');
    }
  }

  return {
    async request(input: {
      phone: string;
      purpose: PhoneOtpPurpose;
      userId?: string;
      locale: Locale;
      ip?: string;
    }): Promise<{ phone: string; expiresInSeconds: number; codeRequired: boolean }> {
      const phone = parsePhone(input.phone);
      if (codeSkipped(input.purpose)) {
        return { phone, expiresInSeconds: OTP_TTL_MS / 1000, codeRequired: false };
      }
      await consumeLimits(phone, input.ip);

      const code = numericCode(6);
      const [row] = await db.transaction(async (tx) => {
        // Only the newest code is valid.
        await tx
          .update(otpCodes)
          .set({ expiresAt: new Date() })
          .where(
            and(
              eq(otpCodes.phoneE164, phone),
              eq(otpCodes.purpose, input.purpose),
              isNull(otpCodes.consumedAt),
              gt(otpCodes.expiresAt, new Date()),
            ),
          );
        return tx
          .insert(otpCodes)
          .values({
            phoneE164: phone,
            purpose: input.purpose,
            userId: input.userId ?? null,
            codeHash: hashCode(phone, input.purpose, code),
            expiresAt: new Date(Date.now() + OTP_TTL_MS),
            ip: input.ip ?? null,
          })
          .returning({ id: otpCodes.id });
      });

      try {
        await sms.send({ to: phone, text: SMS_TEXT[input.locale](code) });
      } catch (err) {
        logger.error({ err, provider: sms.name }, 'SMS send failed');
        await db.delete(otpCodes).where(eq(otpCodes.id, row!.id));
        throw new AppError('SMS_UNAVAILABLE', 503, 'We could not send the SMS, please try again');
      }

      return { phone, expiresInSeconds: OTP_TTL_MS / 1000, codeRequired: true };
    },

    /** Returns the verified E.164 phone number. */
    async verify(input: {
      phone: string;
      purpose: PhoneOtpPurpose;
      code: string;
      userId?: string;
    }): Promise<string> {
      const phone = parsePhone(input.phone);
      if (codeSkipped(input.purpose)) return phone;

      const outcome = await db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(otpCodes)
          .where(
            and(
              eq(otpCodes.phoneE164, phone),
              eq(otpCodes.purpose, input.purpose),
              isNull(otpCodes.consumedAt),
              gt(otpCodes.expiresAt, new Date()),
            ),
          )
          .orderBy(desc(otpCodes.createdAt))
          .limit(1)
          .for('update');

        const boundToOtherUser =
          (input.purpose === 'verify_phone' || input.purpose === 'reauth') &&
          (!row?.userId || row.userId !== input.userId);
        if (!row || row.attempts >= OTP_MAX_ATTEMPTS || boundToOtherUser) {
          return { ok: false as const, error: 'expired' as const };
        }

        if (!safeEqual(row.codeHash, hashCode(phone, input.purpose, input.code))) {
          await tx
            .update(otpCodes)
            .set({ attempts: row.attempts + 1 })
            .where(eq(otpCodes.id, row.id));
          return {
            ok: false as const,
            error: 'invalid' as const,
            attemptsLeft: OTP_MAX_ATTEMPTS - row.attempts - 1,
          };
        }

        await tx.update(otpCodes).set({ consumedAt: new Date() }).where(eq(otpCodes.id, row.id));
        return { ok: true as const };
      });

      // Errors are thrown after commit so failed attempts are counted.
      if (!outcome.ok) {
        if (outcome.error === 'invalid' && outcome.attemptsLeft > 0) {
          throw new AppError('OTP_INVALID', 400, 'Wrong code', {
            attemptsLeft: outcome.attemptsLeft,
          });
        }
        throw new AppError('OTP_EXPIRED', 400, 'The code has expired, request a new one');
      }
      return phone;
    },

    async cleanupExpired(now = new Date()): Promise<void> {
      await db
        .delete(otpCodes)
        .where(lte(otpCodes.expiresAt, new Date(now.getTime() - 24 * 3600 * 1000)));
    },
  };
}

export type OtpService = ReturnType<typeof createOtpService>;
