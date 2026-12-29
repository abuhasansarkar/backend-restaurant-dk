import type { PaymentProviders } from './integrations/payments/payment-provider.js';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import type { AppConfig } from './config/app-config.js';
import type { Db } from './config/db.js';
import type { AddressProvider } from './integrations/address/address-provider.js';
import type { CvrProvider } from './integrations/cvr/cvr-provider.js';
import type { Mailer } from './integrations/email/mailer.js';
import type { AppleProvider } from './integrations/oauth/apple-provider.js';
import type { GoogleProvider } from './integrations/oauth/google-provider.js';
import type { PasswordBreachChecker } from './integrations/passwords/breach-checker.js';
import type { PushProvider } from './integrations/push/push-provider.js';
import type { SmsProvider } from './integrations/sms/sms-provider.js';
import type { TerminalProviders } from './integrations/pos/terminal-provider.js';
import type { ObjectStorage } from './integrations/storage/object-storage.js';
import type { IdempotencyFaults } from './services/idempotency.service.js';

/** Everything the HTTP app needs, injected so tests can pass real containers or fakes. */
export interface AppDeps {
  config: AppConfig;
  pool: pg.Pool;
  db: Db;
  redis: Redis;
  sms: SmsProvider;
  breachChecker: PasswordBreachChecker;
  cvr: CvrProvider;
  storage: ObjectStorage;
  address: AddressProvider;
  /** Admin test sends of notification templates (F18); events are sent by the worker. */
  mailer: Mailer;
  push: PushProvider;
  /** F24: terminal vendor adapters (empty until a vendor is integrated; sandbox in development). */
  pos: TerminalProviders;
  /** F25: online payment providers (empty = online payments off; sandbox in development). */
  payments: PaymentProviders;
  /** Sign in with Google (F02 §13); missing = off. */
  google?: GoogleProvider;
  /** Sign in with Apple (F36); missing = off. */
  apple?: AppleProvider;
  /** Test-only fault points (F30 B crash tests); never set in production. */
  faults?: IdempotencyFaults;
}
