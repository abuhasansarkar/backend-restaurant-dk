import type { SmsMessage, SmsProvider } from './sms-provider.js';

const DEFAULT_TIMEOUT_MS = 10_000;

/** The provider answered with an error or could not be reached; the caller (outbox) retries. */
export class SmsSendError extends Error {
  constructor(
    readonly provider: string,
    message: string,
    readonly status?: number,
  ) {
    super(`${provider}: ${message}`);
    this.name = 'SmsSendError';
  }
}

async function call(
  provider: string,
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
) {
  let res: Response;
  try {
    res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new SmsSendError(provider, `request failed (${(err as Error).name})`);
  }
  if (!res.ok) {
    // The body explains the error (e.g. invalid number); it never holds the message text.
    const body = (await res.text().catch(() => '')).slice(0, 300);
    throw new SmsSendError(provider, `HTTP ${res.status} ${body}`, res.status);
  }
  return res;
}

export interface GatewayApiOptions {
  token: string;
  /** Up to 11 characters (alphanumeric sender) or a phone number. */
  sender: string;
  /** https://gatewayapi.eu (EU data residency, default) or https://gatewayapi.com. */
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * GatewayAPI (Danish SMS gateway): POST /rest/mtsms with `Authorization: Token <token>`.
 * Recipients are MSISDNs without "+" (4512345678).
 */
export class GatewayApiSmsProvider implements SmsProvider {
  readonly name = 'gatewayapi';
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: GatewayApiOptions) {
    this.baseUrl = (opts.baseUrl ?? 'https://gatewayapi.eu').replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? fetch;
  }

  async send(message: SmsMessage): Promise<void> {
    const msisdn = Number(message.to.replace(/^\+/, ''));
    if (!Number.isSafeInteger(msisdn)) throw new SmsSendError(this.name, 'invalid recipient');
    await call(
      this.name,
      this.fetchFn,
      `${this.baseUrl}/rest/mtsms`,
      {
        method: 'POST',
        headers: { Authorization: `Token ${this.opts.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sender: this.opts.sender,
          message: message.text,
          recipients: [{ msisdn }],
        }),
      },
      this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
  }
}

export interface TwilioOptions {
  accountSid: string;
  authToken: string;
  /** A Twilio number / alphanumeric sender, or a Messaging Service SID (starts with "MG"). */
  from: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Twilio Programmable Messaging: POST /2010-04-01/Accounts/{sid}/Messages.json (form-encoded, basic auth). */
export class TwilioSmsProvider implements SmsProvider {
  readonly name = 'twilio';
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: TwilioOptions) {
    this.fetchFn = opts.fetch ?? fetch;
  }

  async send(message: SmsMessage): Promise<void> {
    const form = new URLSearchParams({ To: message.to, Body: message.text });
    if (/^MG[0-9a-f]{32}$/i.test(this.opts.from)) form.set('MessagingServiceSid', this.opts.from);
    else form.set('From', this.opts.from);
    const auth = Buffer.from(`${this.opts.accountSid}:${this.opts.authToken}`).toString('base64');
    await call(
      this.name,
      this.fetchFn,
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(this.opts.accountSid)}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      },
      this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
  }
}
