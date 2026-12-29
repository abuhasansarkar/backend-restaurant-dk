import Stripe from 'stripe';
import { StripeConnectProvider } from '../integrations/payments/stripe-connect.js';
import {
  FakeCvrProvider,
  ManualCvrProvider,
  type CvrProvider,
} from '../integrations/cvr/cvr-provider.js';
import { VirkCvrProvider } from '../integrations/cvr/virk-provider.js';
import {
  FakeGoogleProvider,
  GoogleOidcProvider,
  type GoogleProvider,
} from '../integrations/oauth/google-provider.js';
import {
  AppleOidcProvider,
  FakeAppleProvider,
  type AppleProvider,
} from '../integrations/oauth/apple-provider.js';
import {
  UnconfiguredAddressProvider,
  type AddressProvider,
} from '../integrations/address/address-provider.js';
import { DawaCompatibleProvider } from '../integrations/address/dawa-compatible-provider.js';
import { FailoverAddressProvider } from '../integrations/address/failover-provider.js';
import { FakeAddressProvider } from '../integrations/address/fake-address-provider.js';
import { SmtpMailer } from '../integrations/email/mailer.js';
import {
  HibpBreachChecker,
  NoopBreachChecker,
  type PasswordBreachChecker,
} from '../integrations/passwords/breach-checker.js';
import {
  GatewayApiSmsProvider,
  TwilioSmsProvider,
} from '../integrations/sms/http-sms-providers.js';
import {
  ConsoleSmsProvider,
  FailoverSmsProvider,
  type SmsProvider,
} from '../integrations/sms/sms-provider.js';
import { CvrApiProvider } from '../integrations/cvr/cvrapi-provider.js';
import {
  S3ObjectStorage,
  UnconfiguredStorage,
  type ObjectStorage,
} from '../integrations/storage/object-storage.js';
import {
  RecordingPushProvider,
  WebPushProvider,
  type PushProvider,
} from '../integrations/push/push-provider.js';
import {
  SandboxTerminalProvider,
  TerminalProviders,
} from '../integrations/pos/terminal-provider.js';
import {
  PaymentProviders,
  SandboxPaymentProvider,
} from '../integrations/payments/payment-provider.js';
import { isR2, type Env } from './env.js';

/** Chooses external-service adapters from configuration. */
function smsProvider(env: Env, kind: Env['SMS_PROVIDER']): SmsProvider {
  switch (kind) {
    case 'console':
      return new ConsoleSmsProvider(env.SMS_SENDER);
    case 'gatewayapi':
      return new GatewayApiSmsProvider({
        token: env.GATEWAYAPI_TOKEN!,
        sender: env.SMS_SENDER,
        baseUrl: env.GATEWAYAPI_BASE_URL,
      });
    case 'twilio':
      return new TwilioSmsProvider({
        accountSid: env.TWILIO_ACCOUNT_SID!,
        authToken: env.TWILIO_AUTH_TOKEN!,
        from: env.TWILIO_FROM!,
      });
  }
}

/** The configured SMS provider, with the fallback behind it when one is set (env validation checks the keys). */
export function createSmsProvider(env: Env): SmsProvider {
  const primary = smsProvider(env, env.SMS_PROVIDER);
  return env.SMS_FALLBACK_PROVIDER
    ? new FailoverSmsProvider(primary, smsProvider(env, env.SMS_FALLBACK_PROVIDER))
    : primary;
}

export function createBreachChecker(env: Env): PasswordBreachChecker {
  return env.HIBP_ENABLED ? new HibpBreachChecker() : new NoopBreachChecker();
}

export type MailEnv = Pick<
  Env,
  'SMTP_HOST' | 'SMTP_PORT' | 'SMTP_USER' | 'SMTP_PASSWORD' | 'SMTP_URL' | 'EMAIL_FROM'
>;
export function createMailer(env: MailEnv): SmtpMailer {
  return new SmtpMailer(
    env.SMTP_HOST
      ? {
          host: env.SMTP_HOST,
          port: env.SMTP_PORT,
          user: env.SMTP_USER ?? '',
          password: env.SMTP_PASSWORD ?? '',
        }
      : env.SMTP_URL,
    env.EMAIL_FROM,
  );
}

export function createCvrProvider(env: Env): CvrProvider {
  switch (env.CVR_PROVIDER) {
    case 'fake':
      return new FakeCvrProvider();
    case 'cvrapi':
      return new CvrApiProvider({ userAgent: env.CVRAPI_USER_AGENT!, token: env.CVRAPI_TOKEN });
    case 'virk':
      return new VirkCvrProvider({
        user: env.CVR_API_USER!,
        password: env.CVR_API_PASSWORD!,
        baseUrl: env.CVR_API_BASE_URL,
      });
    case 'manual':
      return new ManualCvrProvider();
  }
}

export function createAddressProvider(env: Env): AddressProvider {
  if (env.ADDRESS_PROVIDER === 'fake') return new FakeAddressProvider();
  if (env.ADDRESS_PROVIDER !== 'dawa-compatible' || !env.ADDRESS_API_URL) {
    return new UnconfiguredAddressProvider();
  }
  const primary = new DawaCompatibleProvider({
    baseUrl: env.ADDRESS_API_URL,
    apiKey: env.ADDRESS_API_KEY,
    apiKeyHeader: env.ADDRESS_API_KEY_HEADER,
  });
  if (!env.ADDRESS_FALLBACK_API_URL) return primary;
  const fallback = new DawaCompatibleProvider(
    {
      baseUrl: env.ADDRESS_FALLBACK_API_URL,
      apiKey: env.ADDRESS_FALLBACK_API_KEY,
      apiKeyHeader: env.ADDRESS_API_KEY_HEADER,
    },
    'dawa-compatible-fallback',
  );
  return new FailoverAddressProvider(primary, fallback);
}

export type StorageEnv = Pick<
  Env,
  | 'S3_BUCKET'
  | 'S3_PUBLIC_BUCKET'
  | 'S3_REGION'
  | 'S3_ENDPOINT'
  | 'S3_FORCE_PATH_STYLE'
  | 'S3_ACCESS_KEY_ID'
  | 'S3_SECRET_ACCESS_KEY'
  | 'MEDIA_PUBLIC_BASE_URL'
>;
export function createObjectStorage(env: StorageEnv): ObjectStorage {
  if (!env.S3_BUCKET || !env.MEDIA_PUBLIC_BASE_URL) return new UnconfiguredStorage();
  return new S3ObjectStorage({
    bucket: env.S3_BUCKET,
    publicBucket: env.S3_PUBLIC_BUCKET,
    // R2 has one region name, and its certificate does not cover <bucket>.<account>.eu.….
    region: isR2(env.S3_ENDPOINT) ? 'auto' : env.S3_REGION,
    endpoint: env.S3_ENDPOINT,
    forcePathStyle: env.S3_FORCE_PATH_STYLE || isR2(env.S3_ENDPOINT),
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    publicBaseUrl: env.MEDIA_PUBLIC_BASE_URL,
  });
}

/**
 * Web push with VAPID keys. Without them push is off for browsers (no public key, so the web app
 * does not subscribe and SMS fallbacks apply); subscriptions made by hand are only recorded.
 */
export function createPushProvider(env: Env): PushProvider {
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
    return new WebPushProvider(env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY, env.VAPID_SUBJECT);
  }
  return new RecordingPushProvider(null);
}

/** F24: terminal vendor adapters. Only the sandbox exists until the vendor is chosen (D2). */
export function createTerminalProviders(env: Env): TerminalProviders {
  return new TerminalProviders(
    env.POS_SANDBOX_WEBHOOK_SECRET
      ? [new SandboxTerminalProvider('default', env.POS_SANDBOX_WEBHOOK_SECRET)]
      : [],
  );
}

/** F25: online payment providers. Stripe Connect test mode or the local sandbox. */
export function createPaymentProviders(env: Env): PaymentProviders {
  if (
    env.NODE_ENV === 'production' &&
    env.STRIPE_LIVE_ENABLED &&
    env.STRIPE_LIVE_KEY &&
    env.STRIPE_LIVE_WEBHOOK_SECRET
  ) {
    return new PaymentProviders([
      new StripeConnectProvider(
        new Stripe(env.STRIPE_LIVE_KEY, { timeout: 10000, maxNetworkRetries: 1 }),
        env.STRIPE_LIVE_WEBHOOK_SECRET,
        true,
      ),
    ]);
  }
  if (env.STRIPE_TEST_KEY && env.STRIPE_CONNECT_WEBHOOK_SECRET) {
    return new PaymentProviders([
      new StripeConnectProvider(
        new Stripe(env.STRIPE_TEST_KEY, { timeout: 10000, maxNetworkRetries: 1 }),
        env.STRIPE_CONNECT_WEBHOOK_SECRET,
      ),
    ]);
  }
  return new PaymentProviders(
    env.PAYMENTS_SANDBOX_WEBHOOK_SECRET
      ? [new SandboxPaymentProvider('default', env.PAYMENTS_SANDBOX_WEBHOOK_SECRET)]
      : [],
  );
}

/** Where Google sends the browser back to (register it in Google Cloud exactly like this). */
export const GOOGLE_CALLBACK_PATH = '/api/v1/auth/google/callback';

export function googleRedirectUri(env: Env): string {
  return `${env.API_PUBLIC_URL.replace(/\/$/, '')}${GOOGLE_CALLBACK_PATH}`;
}

/** Sign in with Google (F02 §13); undefined = off. */
export function createGoogleProvider(env: Env): GoogleProvider | undefined {
  switch (env.GOOGLE_SIGNIN_PROVIDER) {
    case 'none':
      return undefined;
    case 'fake':
      return new FakeGoogleProvider(googleRedirectUri(env));
    case 'google':
      return new GoogleOidcProvider({
        clientId: env.GOOGLE_CLIENT_ID!,
        clientSecret: env.GOOGLE_CLIENT_SECRET!,
        redirectUri: googleRedirectUri(env),
      });
  }
}

/** Where Apple posts the result to (the Services ID's "Return URL", exactly like this). */
export const appleRedirectUri = (env: Env) =>
  `${env.API_PUBLIC_URL.replace(/\/$/, '')}/api/v1/auth/apple/callback`;

/** Sign in with Apple (F36); undefined = off. */
export function createAppleProvider(env: Env): AppleProvider | undefined {
  switch (env.APPLE_SIGNIN_PROVIDER) {
    case 'none':
      return undefined;
    case 'fake':
      return new FakeAppleProvider(appleRedirectUri(env));
    case 'apple':
      return new AppleOidcProvider({
        teamId: env.APPLE_TEAM_ID!,
        keyId: env.APPLE_KEY_ID!,
        privateKey: env.APPLE_PRIVATE_KEY!,
        ...(env.APPLE_SERVICE_ID ? { serviceId: env.APPLE_SERVICE_ID } : {}),
        ...(env.APPLE_BUNDLE_ID ? { bundleId: env.APPLE_BUNDLE_ID } : {}),
        redirectUri: appleRedirectUri(env),
      });
  }
}
