import type { Env } from './env.js';

export interface AuthConfig {
  accessTokenSecret: string;
  /** 32-byte key (from DATA_ENCRYPTION_KEY) for AES-GCM and HMAC of OTP codes. */
  encryptionKey: Buffer;
  cookieSecure: boolean;
  cookieDomain?: string;
  appPublicUrl: string;
  /** Local development only: admin sign-in and step-up without TOTP (never in production). */
  skipAdminTotp?: boolean;
  /** Local development only: phone numbers count as verified without an SMS code (never in production). */
  skipPhoneOtp?: boolean;
}

/** The subset of configuration the HTTP app needs. Kept separate from Env so tests can build apps easily. */
export interface AppConfig {
  nodeEnv: Env['NODE_ENV'];
  corsOrigins: string[];
  trustProxy: number;
  apiDocsEnabled: boolean;
  rateLimit: { points: number; durationSeconds: number };
  auth: AuthConfig;
  /** Company name, CVR and address lines for the email footer (F18). */
  emailLegalFooter: string[];
  /** IPs or IPv4 CIDRs allowed on the admin API (F21 §8); empty or missing = any. */
  adminIpAllowlist?: string[];
  /** F35: store pages of the mobile app. */
  storeUrls?: { android?: string | undefined; ios?: string | undefined };
}

export function authConfigFromEnv(env: Env): AuthConfig {
  return {
    accessTokenSecret: env.JWT_ACCESS_SECRET,
    encryptionKey: Buffer.from(env.DATA_ENCRYPTION_KEY, 'base64'),
    cookieSecure: env.COOKIE_SECURE ?? env.NODE_ENV === 'production',
    ...(env.COOKIE_DOMAIN ? { cookieDomain: env.COOKIE_DOMAIN } : {}),
    appPublicUrl: env.APP_PUBLIC_URL.replace(/\/$/, ''),
    skipAdminTotp: env.DEV_SKIP_ADMIN_TOTP && env.NODE_ENV !== 'production',
    skipPhoneOtp: env.DEV_SKIP_PHONE_OTP && env.NODE_ENV !== 'production',
  };
}

/**
 * With the API on its own subdomain, cookies must belong to the parent domain: the website has to
 * read the CSRF cookie. Without it, browsing works but every change after signing in or filling a
 * cart is refused (CSRF_INVALID). Returns what is wrong, or null.
 */
export function cookieDomainProblem(
  env: Pick<Env, 'APP_PUBLIC_URL' | 'API_PUBLIC_URL' | 'COOKIE_DOMAIN'>,
): string | null {
  const app = new URL(env.APP_PUBLIC_URL).hostname;
  const api = new URL(env.API_PUBLIC_URL).hostname;
  if (app === api && !env.COOKIE_DOMAIN) return null;
  const domain = env.COOKIE_DOMAIN?.replace(/^\./, '').toLowerCase();
  const covers = (host: string) => !!domain && (host === domain || host.endsWith(`.${domain}`));
  if (covers(app) && covers(api)) return null;
  return `COOKIE_DOMAIN must be a parent domain of both ${app} and ${api}`;
}

export function appConfigFromEnv(env: Env): AppConfig {
  return {
    nodeEnv: env.NODE_ENV,
    corsOrigins: env.CORS_ORIGINS,
    trustProxy: env.TRUST_PROXY,
    apiDocsEnabled: env.API_DOCS_ENABLED,
    rateLimit: { points: env.RATE_LIMIT_POINTS, durationSeconds: env.RATE_LIMIT_DURATION_SECONDS },
    auth: authConfigFromEnv(env),
    emailLegalFooter: env.EMAIL_LEGAL_FOOTER.split('|'),
    adminIpAllowlist: env.ADMIN_IP_ALLOWLIST,
    storeUrls: { android: env.PLAY_STORE_URL, ios: env.APP_STORE_URL },
  };
}
