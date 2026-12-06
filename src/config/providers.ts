import {
  FakeCvrProvider,
  ManualCvrProvider,
  type CvrProvider,
} from '../integrations/cvr/cvr-provider.js';
import { SmtpMailer, type Mailer } from '../integrations/email/mailer.js';
import {
  HibpBreachChecker,
  NoopBreachChecker,
  type PasswordBreachChecker,
} from '../integrations/passwords/breach-checker.js';
import { ConsoleSmsProvider, type SmsProvider } from '../integrations/sms/sms-provider.js';
import type { Env } from './env.js';

/** Chooses external-service adapters from configuration. */
export function createSmsProvider(env: Env): SmsProvider {
  switch (env.SMS_PROVIDER) {
    case 'console':
      return new ConsoleSmsProvider(env.SMS_SENDER);
  }
}

export function createBreachChecker(env: Env): PasswordBreachChecker {
  return env.HIBP_ENABLED ? new HibpBreachChecker() : new NoopBreachChecker();
}

export function createMailer(env: Env): Mailer {
  return new SmtpMailer(env.SMTP_URL, env.EMAIL_FROM);
}

export function createCvrProvider(env: Env): CvrProvider {
  return env.CVR_PROVIDER === 'fake' ? new FakeCvrProvider() : new ManualCvrProvider();
}
