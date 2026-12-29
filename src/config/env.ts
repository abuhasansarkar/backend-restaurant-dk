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
  HOST: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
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
  /** Public URL of this API (no path), used for OAuth redirect URIs. */
  API_PUBLIC_URL: z.url().default('http://localhost:4000'),
  /**
   * Sign in with Google for customers (F02 §13). "none" = off (the button is hidden), "google" =
   * real Google (needs the OAuth client below), "fake" = no Google, development/tests only.
   */
  GOOGLE_SIGNIN_PROVIDER: z.enum(['none', 'google', 'fake']).default('none'),
  /** OAuth client ("Web application") from Google Cloud Console → APIs & Services → Credentials. */
  GOOGLE_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  GOOGLE_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  /** Sign in with Apple (F36): "none" = off, "apple" = real Apple, "fake" = development/tests only. */
  APPLE_SIGNIN_PROVIDER: z.enum(['none', 'apple', 'fake']).default('none'),
  /** Apple Developer → Membership (team ID) and Keys (a key with "Sign in with Apple"). */
  APPLE_TEAM_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  APPLE_KEY_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  /** The .p8 file's text; line breaks may be written as \n. */
  APPLE_PRIVATE_KEY: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .transform((v) => v.replaceAll('\\n', '\n'))
      .optional(),
  ),
  /** F35: where an outdated app sends its user (shown by the apps; empty until published). */
  APP_STORE_URL: z.preprocess(emptyToUndefined, z.url().optional()),
  PLAY_STORE_URL: z.preprocess(emptyToUndefined, z.url().optional()),
  /** Services ID (website) and bundle ID (iPhone app): at least one. */
  APPLE_SERVICE_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  APPLE_BUNDLE_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  /** Defaults to true in production, false otherwise (plain-http local development). */
  COOKIE_SECURE: envBool(),
  COOKIE_DOMAIN: z
    .string()
    .optional()
    .transform((value) => (value ? value : undefined)),

  // --- Messaging ---
  /**
   * The mail provider's SMTP login (production: SendPulse). Set as plain values, exactly as the
   * provider shows them. Port 465 is TLS from the start, any other port must upgrade to TLS.
   */
  SMTP_HOST: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  SMTP_PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(65535).default(465)),
  SMTP_USER: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  SMTP_PASSWORD: z.preprocess(emptyToUndefined, z.string().optional()),
  /** The same in one address (Mailpit locally). Not used when SMTP_HOST is set. */
  SMTP_URL: z.preprocess(emptyToUndefined, z.string().default('smtp://localhost:1025')),
  EMAIL_FROM: z.string().default('Restaurant DK <no-reply@localhost>'),
  /** "console" only logs (refused in production); "gatewayapi" or "twilio" send for real. */
  SMS_PROVIDER: z.enum(['console', 'gatewayapi', 'twilio']).default('console'),
  /** Optional second provider, used when the first fails (F18 §9). */
  SMS_FALLBACK_PROVIDER: z.preprocess(
    emptyToUndefined,
    z.enum(['gatewayapi', 'twilio']).optional(),
  ),
  SMS_SENDER: z.string().max(11).default('Restaurant'),
  /** GatewayAPI: API token (Settings → API keys); EU endpoint by default. */
  GATEWAYAPI_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  GATEWAYAPI_BASE_URL: z.url().default('https://gatewayapi.eu'),
  /** Twilio: account SID + auth token; TWILIO_FROM = number, alphanumeric sender or Messaging Service SID (MG…). */
  TWILIO_ACCOUNT_SID: z.preprocess(emptyToUndefined, z.string().optional()),
  TWILIO_AUTH_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  TWILIO_FROM: z.preprocess(emptyToUndefined, z.string().optional()),
  /** Legal footer of every email (company name, CVR, address); lines separated by "|". */
  EMAIL_LEGAL_FOOTER: z.string().default('Restaurant DK|CVR 00000000|Danmark'),
  /** F21: comma-separated IPs or IPv4 CIDRs allowed to call /api/v1/admin; empty = any. */
  ADMIN_IP_ALLOWLIST: z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((ip) => ip.trim())
        .filter(Boolean),
    ),
  /** Web push (F18). Generate with `npx web-push generate-vapid-keys`; unset = push off. */
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().default('mailto:support@localhost.test'),

  // --- Merchant onboarding (F05) ---
  /** "manual" = admins verify companies by hand; "cvrapi" = cvrapi.dk lookups; "fake" is for development/tests only. */
  CVR_PROVIDER: z.enum(['manual', 'cvrapi', 'virk', 'fake']).default('manual'),
  /** virk: the official register (Erhvervsstyrelsen, "System-til-system adgang"); plain HTTP only. */
  CVR_API_BASE_URL: z.url().default('http://distribution.virk.dk'),
  CVR_API_USER: z.preprocess(emptyToUndefined, z.string().optional()),
  CVR_API_PASSWORD: z.preprocess(emptyToUndefined, z.string().optional()),
  /** cvrapi.dk requires a descriptive User-Agent: "<product> - <contact e-mail>". */
  CVRAPI_USER_AGENT: z.preprocess(emptyToUndefined, z.string().min(8).optional()),
  /** Paid cvrapi.dk token; unset = the free daily quota. */
  CVRAPI_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  /** Receives "new merchant application" notifications. */
  SALES_INBOX_EMAIL: z.email().default('sales@localhost.test'),

  // --- Restaurant profile (F06) ---
  /** Next.js on-demand revalidation endpoint; unset = skip (backend-only development). */
  FRONTEND_REVALIDATE_URL: z.preprocess(emptyToUndefined, z.url().optional()),
  /** Shared with the web app; sent as the x-revalidate-secret header. */
  REVALIDATE_SECRET: z.preprocess(emptyToUndefined, z.string().min(32).optional()),

  // --- File storage (F07): Cloudflare R2, AWS S3, or MinIO locally ---
  /** Private bucket. Unset = uploads answer 503 STORAGE_NOT_CONFIGURED (required in production). */
  S3_BUCKET: z.preprocess(emptyToUndefined, z.string().min(3).optional()),
  /**
   * Second bucket with the images everyone may see. Required with R2, where a bucket is public as
   * a whole. Unset = those images live in S3_BUCKET, which then opens its `public/` folder only.
   */
  S3_PUBLIC_BUCKET: z.preprocess(emptyToUndefined, z.string().min(3).optional()),
  /** Not used by R2. */
  S3_REGION: z.preprocess(emptyToUndefined, z.string().default('eu-north-1')),
  /** R2: https://<account id>.eu.r2.cloudflarestorage.com. MinIO: its address. Unset = AWS. */
  S3_ENDPOINT: z.preprocess(emptyToUndefined, z.url().optional()),
  S3_FORCE_PATH_STYLE: envBool().transform((v) => v ?? false),
  /** Unset = the AWS SDK default credential chain (e.g. an IAM role). */
  S3_ACCESS_KEY_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  S3_SECRET_ACCESS_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  /** Public address of the bucket with the images, e.g. https://media.example.dk (no path on R2) */
  MEDIA_PUBLIC_BASE_URL: z.preprocess(emptyToUndefined, z.url().optional()),

  // --- Addresses & geocoding (F09) ---
  /**
   * "dawa-compatible" = a service speaking the DAWA API format (ADDRESS_API_URL); "fake" = sample
   * data for development/tests; "none" = address lookups answer 503 (required in production).
   */
  ADDRESS_PROVIDER: z.enum(['none', 'fake', 'dawa-compatible']).default('none'),
  ADDRESS_API_URL: z.preprocess(emptyToUndefined, z.url().optional()),
  ADDRESS_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  /** Header carrying the key; "Authorization" sends "Bearer <key>". */
  ADDRESS_API_KEY_HEADER: z.string().default('Authorization'),
  /** Optional second DAWA-format service, used when the first fails (circuit breaker). */
  ADDRESS_FALLBACK_API_URL: z.preprocess(emptyToUndefined, z.url().optional()),
  ADDRESS_FALLBACK_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),

  // --- POS terminal integration (F24) ---
  /**
   * Development and tests only: a sandbox adapter stands in for the undecided terminal vendor
   * (D2) under provider name "default", with webhooks signed by this secret. Unset = no adapter.
   */
  POS_SANDBOX_WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().min(16).optional()),

  // --- Online payments (F25) ---
  /**
   * Development and tests only: a sandbox PSP stands in for the undecided provider (D11) under
   * provider name "default", with webhooks signed by this secret. Unset = no online payments.
   */
  STRIPE_LIVE_KEY: z.preprocess(
    emptyToUndefined,
    z.string().startsWith('sk_live_').min(24).optional(),
  ),
  STRIPE_LIVE_WEBHOOK_SECRET: z.preprocess(
    emptyToUndefined,
    z.string().startsWith('whsec_').min(16).optional(),
  ),
  STRIPE_LIVE_ENABLED: envBool().transform((v) => v ?? false),
  STRIPE_TEST_KEY: z.preprocess(
    emptyToUndefined,
    z.string().startsWith('sk_test_').min(16).optional(),
  ),
  STRIPE_CONNECT_WEBHOOK_SECRET: z.preprocess(
    emptyToUndefined,
    z.string().startsWith('whsec_').min(16).optional(),
  ),
  PAYMENTS_SANDBOX_WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().min(16).optional()),

  /** Check new passwords against Have I Been Pwned (k-anonymity range API). */
  HIBP_ENABLED: envBool().transform((v) => v ?? false),

  /**
   * Local development only: admins sign in with email + password, without the TOTP step, and
   * step-up actions skip the fresh code. Refused when NODE_ENV=production.
   */
  DEV_SKIP_ADMIN_TOTP: envBool().transform((v) => v ?? false),

  /**
   * Local development only: a phone number typed at checkout or in the profile is accepted without
   * the SMS code. Refused when NODE_ENV=production.
   */
  DEV_SKIP_PHONE_OTP: envBool().transform((v) => v ?? false),
});

/** Cloudflare R2, recognised by its S3 endpoint. */
export const isR2 = (endpoint: string | undefined) =>
  !!endpoint && new URL(endpoint).hostname.endsWith('.r2.cloudflarestorage.com');

/** What `check:services` needs; the rest of the file may still be empty then. */
export const serviceEnvSchema = envSchema.pick({
  APP_PUBLIC_URL: true,
  SMTP_HOST: true,
  SMTP_PORT: true,
  SMTP_USER: true,
  SMTP_PASSWORD: true,
  SMTP_URL: true,
  EMAIL_FROM: true,
  SMS_SENDER: true,
  GATEWAYAPI_TOKEN: true,
  GATEWAYAPI_BASE_URL: true,
  S3_BUCKET: true,
  S3_PUBLIC_BUCKET: true,
  S3_REGION: true,
  S3_ENDPOINT: true,
  S3_FORCE_PATH_STYLE: true,
  S3_ACCESS_KEY_ID: true,
  S3_SECRET_ACCESS_KEY: true,
  MEDIA_PUBLIC_BASE_URL: true,
});

const refinedEnvSchema = envSchema.superRefine((env, ctx) => {
  if (
    (env.STRIPE_LIVE_ENABLED || env.STRIPE_LIVE_KEY || env.STRIPE_LIVE_WEBHOOK_SECRET) &&
    (!env.STRIPE_LIVE_ENABLED ||
      env.NODE_ENV !== 'production' ||
      !env.STRIPE_LIVE_KEY ||
      !env.STRIPE_LIVE_WEBHOOK_SECRET ||
      env.STRIPE_TEST_KEY ||
      env.STRIPE_CONNECT_WEBHOOK_SECRET ||
      env.PAYMENTS_SANDBOX_WEBHOOK_SECRET)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['STRIPE_LIVE_ENABLED'],
      message:
        'Live Stripe requires explicit enablement, production and separate live credentials only',
    });
  }
  if (env.STRIPE_TEST_KEY || env.STRIPE_CONNECT_WEBHOOK_SECRET) {
    if (
      !env.STRIPE_TEST_KEY ||
      !env.STRIPE_CONNECT_WEBHOOK_SECRET ||
      env.NODE_ENV === 'production' ||
      env.PAYMENTS_SANDBOX_WEBHOOK_SECRET
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['STRIPE_TEST_KEY'],
        message:
          'Stripe requires both test credentials, a non-production environment and the sandbox adapter disabled',
      });
    }
  }
  if (env.FRONTEND_REVALIDATE_URL && !env.REVALIDATE_SECRET) {
    ctx.addIssue({
      code: 'custom',
      path: ['REVALIDATE_SECRET'],
      message: 'required when FRONTEND_REVALIDATE_URL is set',
    });
  }
  if (env.S3_BUCKET && !env.MEDIA_PUBLIC_BASE_URL) {
    ctx.addIssue({
      code: 'custom',
      path: ['MEDIA_PUBLIC_BASE_URL'],
      message: 'required when S3_BUCKET is set',
    });
  }
  if (isR2(env.S3_ENDPOINT)) {
    // Opening an R2 bucket opens all of it, so originals and complaint photos need their own.
    if (!env.S3_PUBLIC_BUCKET || env.S3_PUBLIC_BUCKET === env.S3_BUCKET) {
      ctx.addIssue({
        code: 'custom',
        path: ['S3_PUBLIC_BUCKET'],
        message: 'R2 needs a second bucket for the public images, different from S3_BUCKET',
      });
    }
    for (const key of ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const) {
      if (!env[key]) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'required for Cloudflare R2' });
      }
    }
  }
  if (env.SMTP_HOST && (!env.SMTP_USER || !env.SMTP_PASSWORD)) {
    ctx.addIssue({
      code: 'custom',
      path: [env.SMTP_USER ? 'SMTP_PASSWORD' : 'SMTP_USER'],
      message: 'required when SMTP_HOST is set',
    });
  }
  if (env.ADDRESS_PROVIDER === 'dawa-compatible' && !env.ADDRESS_API_URL) {
    ctx.addIssue({
      code: 'custom',
      path: ['ADDRESS_API_URL'],
      message: 'required when ADDRESS_PROVIDER is dawa-compatible',
    });
  }
  // Every SMS provider in use (primary or fallback) needs its credentials.
  for (const sms of new Set([env.SMS_PROVIDER, env.SMS_FALLBACK_PROVIDER])) {
    if (sms === 'gatewayapi' && !env.GATEWAYAPI_TOKEN) {
      ctx.addIssue({
        code: 'custom',
        path: ['GATEWAYAPI_TOKEN'],
        message: 'required for the gatewayapi SMS provider',
      });
    }
    if (sms === 'twilio') {
      for (const key of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM'] as const) {
        if (!env[key])
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'required for the twilio SMS provider',
          });
      }
    }
  }
  if (env.SMS_FALLBACK_PROVIDER && env.SMS_FALLBACK_PROVIDER === env.SMS_PROVIDER) {
    ctx.addIssue({
      code: 'custom',
      path: ['SMS_FALLBACK_PROVIDER'],
      message: 'must differ from SMS_PROVIDER',
    });
  }
  if (env.CVR_PROVIDER === 'cvrapi' && !env.CVRAPI_USER_AGENT) {
    ctx.addIssue({
      code: 'custom',
      path: ['CVRAPI_USER_AGENT'],
      message: 'required for the cvrapi CVR provider ("<product> - <contact e-mail>")',
    });
  }
  if (env.CVR_PROVIDER === 'virk' && (!env.CVR_API_USER || !env.CVR_API_PASSWORD)) {
    ctx.addIssue({
      code: 'custom',
      path: [env.CVR_API_USER ? 'CVR_API_PASSWORD' : 'CVR_API_USER'],
      message: 'required for the virk CVR provider (credentials from Erhvervsstyrelsen)',
    });
  }
  if (env.GOOGLE_SIGNIN_PROVIDER === 'google') {
    for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] as const) {
      if (!env[key])
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'required when GOOGLE_SIGNIN_PROVIDER is google',
        });
    }
  }
  if (env.APPLE_SIGNIN_PROVIDER === 'apple') {
    for (const key of ['APPLE_TEAM_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY'] as const) {
      if (!env[key])
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'required when APPLE_SIGNIN_PROVIDER is apple',
        });
    }
    if (!env.APPLE_SERVICE_ID && !env.APPLE_BUNDLE_ID) {
      ctx.addIssue({
        code: 'custom',
        path: ['APPLE_SERVICE_ID'],
        message: 'APPLE_SERVICE_ID (website) or APPLE_BUNDLE_ID (iPhone app) is required',
      });
    }
  }
  if (env.NODE_ENV !== 'production') return;
  if (env.APPLE_SIGNIN_PROVIDER === 'fake') {
    ctx.addIssue({
      code: 'custom',
      path: ['APPLE_SIGNIN_PROVIDER'],
      message: 'the fake Apple sign-in cannot be used in production',
    });
  }
  if (env.GOOGLE_SIGNIN_PROVIDER === 'fake') {
    ctx.addIssue({
      code: 'custom',
      path: ['GOOGLE_SIGNIN_PROVIDER'],
      message: 'the fake Google sign-in cannot be used in production',
    });
  }
  if (env.DEV_SKIP_ADMIN_TOTP) {
    ctx.addIssue({
      code: 'custom',
      path: ['DEV_SKIP_ADMIN_TOTP'],
      message: 'admin TOTP cannot be skipped in production',
    });
  }
  if (env.DEV_SKIP_PHONE_OTP) {
    ctx.addIssue({
      code: 'custom',
      path: ['DEV_SKIP_PHONE_OTP'],
      message: 'the SMS code at checkout cannot be skipped in production',
    });
  }
  if (env.ADDRESS_PROVIDER !== 'dawa-compatible') {
    ctx.addIssue({
      code: 'custom',
      path: ['ADDRESS_PROVIDER'],
      message: 'a real address provider is required in production',
    });
  }
  if (!env.S3_BUCKET) {
    ctx.addIssue({
      code: 'custom',
      path: ['S3_BUCKET'],
      message: 'file storage is required in production',
    });
  }
  if (env.SMS_PROVIDER === 'console') {
    ctx.addIssue({
      code: 'custom',
      path: ['SMS_PROVIDER'],
      message: 'the console SMS provider cannot be used in production',
    });
  }
  if (env.POS_SANDBOX_WEBHOOK_SECRET) {
    ctx.addIssue({
      code: 'custom',
      path: ['POS_SANDBOX_WEBHOOK_SECRET'],
      message: 'the sandbox terminal provider cannot be used in production',
    });
  }
  if (env.PAYMENTS_SANDBOX_WEBHOOK_SECRET) {
    ctx.addIssue({
      code: 'custom',
      path: ['PAYMENTS_SANDBOX_WEBHOOK_SECRET'],
      message: 'the sandbox payment provider cannot be used in production',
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
  // Development defaults and example values that would start fine and fail (or leak) later.
  const refuse = (key: keyof typeof env, bad: boolean, message: string) => {
    if (bad) ctx.addIssue({ code: 'custom', path: [key], message });
  };
  const notHttps = (url: string | undefined) => !!url && !url.startsWith('https://');
  refuse('JWT_ACCESS_SECRET', /^change-me/i.test(env.JWT_ACCESS_SECRET), 'is the example value');
  refuse('APP_PUBLIC_URL', notHttps(env.APP_PUBLIC_URL), 'must be https in production');
  refuse('API_PUBLIC_URL', notHttps(env.API_PUBLIC_URL), 'must be https in production');
  refuse('MEDIA_PUBLIC_BASE_URL', notHttps(env.MEDIA_PUBLIC_BASE_URL), 'must be https');
  refuse(
    'CORS_ORIGINS',
    env.CORS_ORIGINS.length === 0 ||
      env.CORS_ORIGINS.some((o) => !URL.canParse(o) || new URL(o).origin !== o || notHttps(o)),
    'must list https origins without a path, e.g. https://example.dk',
  );
  refuse(
    'SMTP_HOST',
    !env.SMTP_HOST &&
      !/^smtps:\/\//.test(env.SMTP_URL) &&
      !/^smtp:\/\/.*[?&]requireTLS=true\b/.test(env.SMTP_URL),
    'set SMTP_HOST, SMTP_USER and SMTP_PASSWORD (or an SMTP_URL that uses TLS: smtps://…)',
  );
  refuse('EMAIL_FROM', /@localhost\b/.test(env.EMAIL_FROM), 'is the development address');
  refuse(
    'EMAIL_LEGAL_FOOTER',
    env.EMAIL_LEGAL_FOOTER.includes('CVR 00000000'),
    'needs the real company name, CVR and address',
  );
  refuse(
    'SALES_INBOX_EMAIL',
    env.SALES_INBOX_EMAIL.endsWith('.test'),
    'is the development address',
  );
  refuse(
    'MEDIA_PUBLIC_BASE_URL',
    !!env.MEDIA_PUBLIC_BASE_URL &&
      /\.r2\.(dev|cloudflarestorage\.com)$/.test(new URL(env.MEDIA_PUBLIC_BASE_URL).hostname),
    'must be your own domain connected to the public bucket (r2.dev is for testing only)',
  );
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
