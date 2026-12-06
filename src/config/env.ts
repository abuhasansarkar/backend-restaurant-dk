import { z } from 'zod';

/** Empty strings (e.g. `COOKIE_SECURE=` in a .env file) count as "not set". */
const emptyToUndefined = (value: unknown) => (value === '' ? undefined : value);
const envBool = () => z.preprocess(emptyToUndefined, z.stringbool().optional());

/**
 * All configuration comes from environment variables and is validated at startup.
 * The process refuses to start with invalid configuration (F01 §6).
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),

  CORS_ORIGINS: z
    .string()
    .default('http://localhost:3000')
    .transform((value) =>
      value
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  API_DOCS_ENABLED: envBool().transform((v) => v ?? false),

  RATE_LIMIT_POINTS: z.coerce.number().int().min(1).default(300),
  RATE_LIMIT_DURATION_SECONDS: z.coerce.number().int().min(1).default(60),

  SENTRY_DSN: z
    .string()
    .optional()
    .transform((value) => (value ? value : undefined)),

  // --- Auth (F02) ---
  /** HMAC secret for access tokens. Generate with: openssl rand -base64 48 */
  JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
  /** 32 random bytes, base64. Encrypts TOTP secrets and keys OTP hashes. openssl rand -base64 32 */
  DATA_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64 encoded'),
  /** Public URL of the Next.js app, used in email links. */
  APP_PUBLIC_URL: z.url().default('http://localhost:3000'),
  /** Defaults to true in production, false otherwise (plain-http local development). */
  COOKIE_SECURE: envBool(),
  COOKIE_DOMAIN: z
    .string()
    .optional()
    .transform((value) => (value ? value : undefined)),

  // --- Messaging ---
  SMTP_URL: z.string().default('smtp://localhost:1025'),
  EMAIL_FROM: z.string().default('Restaurant DK <no-reply@localhost>'),
  /** Only "console" exists until an SMS provider is chosen; it is refused in production. */
  SMS_PROVIDER: z.enum(['console']).default('console'),
  SMS_SENDER: z.string().max(11).default('Restaurant'),

  // --- Merchant onboarding (F05) ---
  /** "manual" = admins verify companies by hand; "fake" is for development/tests only. */
  CVR_PROVIDER: z.enum(['manual', 'fake']).default('manual'),
  /** Receives "new merchant application" notifications. */
  SALES_INBOX_EMAIL: z.email().default('sales@localhost.test'),

  /** Check new passwords against Have I Been Pwned (k-anonymity range API). */
  HIBP_ENABLED: envBool().transform((v) => v ?? false),
});

const refinedEnvSchema = envSchema.superRefine((env, ctx) => {
  if (env.NODE_ENV !== 'production') return;
  if (env.SMS_PROVIDER === 'console') {
    ctx.addIssue({
      code: 'custom',
      path: ['SMS_PROVIDER'],
      message: 'the console SMS provider cannot be used in production',
    });
  }
  if (env.CVR_PROVIDER === 'fake') {
    ctx.addIssue({
      code: 'custom',
      path: ['CVR_PROVIDER'],
      message: 'the fake CVR provider cannot be used in production',
    });
  }
  if (env.COOKIE_SECURE === false) {
    ctx.addIssue({
      code: 'custom',
      path: ['COOKIE_SECURE'],
      message: 'cookies must be Secure in production',
    });
  }
});

export type Env = z.infer<typeof envSchema>;

export class InvalidEnvironmentError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid environment configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'InvalidEnvironmentError';
  }
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = refinedEnvSchema.safeParse(source);
  if (!result.success) {
    throw new InvalidEnvironmentError(
      result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }
  return result.data;
}
