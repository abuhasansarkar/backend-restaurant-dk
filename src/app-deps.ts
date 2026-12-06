import type pg from 'pg';
import type { Redis } from 'ioredis';
import type { AppConfig } from './config/app-config.js';
import type { Db } from './config/db.js';
import type { AddressProvider } from './integrations/address/address-provider.js';
import type { CvrProvider } from './integrations/cvr/cvr-provider.js';
import type { PasswordBreachChecker } from './integrations/passwords/breach-checker.js';
import type { SmsProvider } from './integrations/sms/sms-provider.js';
import type { ObjectStorage } from './integrations/storage/object-storage.js';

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
}
