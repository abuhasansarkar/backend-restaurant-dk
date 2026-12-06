import { logger } from '../../config/logger.js';

export interface SmsMessage {
  to: string; // E.164
  text: string;
}

/** Adapter interface. A real provider (decision pending, see F02 production checklist) implements it. */
export interface SmsProvider {
  readonly name: string;
  send(message: SmsMessage): Promise<void>;
}

/**
 * Development/test provider: logs the message instead of sending it.
 * Refused in production by env validation. In tests, read `sent` to get OTP codes.
 */
export class ConsoleSmsProvider implements SmsProvider {
  readonly name = 'console';
  readonly sent: SmsMessage[] = [];

  constructor(private readonly sender: string) {}

  async send(message: SmsMessage): Promise<void> {
    this.sent.push(message);
    logger.info({ to: message.to, sender: this.sender, text: message.text }, '[dev SMS]');
  }
}
