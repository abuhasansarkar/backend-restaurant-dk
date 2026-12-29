import { createHash, randomBytes } from 'node:crypto';
import { verifySandboxSignature } from '../pos/terminal-provider.js';

/**
 * Online payment providers (F25, payment architecture doc §6). Stripe Connect uses one hosted page
 * per restaurant, with sequential payments. Every restaurant has its own
 * connected account and is the merchant of record (D12 recommendation: direct charges): one charge
 * per restaurant order, settled to that restaurant. The platform never holds restaurant funds and
 * takes no fee. Card data never touches our servers: customers pay on the PSP's hosted page.
 */

export const ONLINE_METHODS = ['card', 'mobilepay'] as const;
export type OnlineMethod = (typeof ONLINE_METHODS)[number];

export const PAYMENT_ACCOUNT_STATUSES = ['pending', 'enabled', 'restricted', 'disabled'] as const;
export type PaymentAccountStatus = (typeof PAYMENT_ACCOUNT_STATUSES)[number];

/** A restaurant's connected account as the PSP reports it (KYC is the PSP's job). */
export interface ProviderAccount {
  accountId: string;
  status: PaymentAccountStatus;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
}

/** One restaurant order's charge in a payment session. */
export interface SessionCharge {
  /** Our payment id (sent to the PSP as metadata; comes back in events). */
  reference: string;
  accountId: string;
  amountOre: number;
  description: string;
}

export interface CreatedSession {
  sessionId: string;
  /** The PSP's hosted payment page. */
  url: string;
  expiresAt: Date;
  charges: { reference: string; providerPaymentId: string }[];
}

/** A charge as the PSP's books have it (nightly reconciliation). */
export interface ProviderCharge {
  providerPaymentId: string;
  accountId: string;
  amountOre: number;
  status: 'pending' | 'succeeded' | 'failed';
  amountRefundedOre: number;
  createdAt: Date;
}

interface EventBase {
  /** The PSP's event id: stored once (`webhook_events`), so replays are no-ops. */
  id: string;
  occurredAt: Date;
}

export type PaymentEvent = EventBase &
  (
    | { type: 'account.updated'; account: ProviderAccount }
    | { type: 'session.completed' | 'session.expired'; sessionId: string }
    | { type: 'payment.succeeded'; providerPaymentId: string; amountOre: number }
    | { type: 'payment.failed'; providerPaymentId: string; reason: string | null }
    | {
        type: 'refund.succeeded';
        providerPaymentId: string;
        providerRefundId: string;
        amountOre: number;
      }
    | {
        type: 'chargeback.created';
        providerPaymentId: string;
        amountOre: number;
        reason: string | null;
      }
  );
export type PaymentEventType = PaymentEvent['type'];

export const PAYMENT_EVENT_TYPES = [
  'account.updated',
  'session.completed',
  'session.expired',
  'payment.succeeded',
  'payment.failed',
  'refund.succeeded',
  'chargeback.created',
] as const satisfies readonly PaymentEventType[];

/** The PSP refused or could not be reached. */
export class PaymentProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentProviderError';
  }
}

export interface PaymentProvider {
  readonly name: string;
  readonly live?: boolean;
  readonly separateSessions?: boolean;
  readonly methods: readonly OnlineMethod[];
  /** A PSP-hosted onboarding (KYC) page for a restaurant; creates the account on first call. */
  createOnboardingLink(p: {
    restaurantId: string;
    accountId: string | null;
    returnUrl: string;
  }): Promise<{ accountId: string; url: string; expiresAt: Date }>;
  /** One hosted payment page for a checkout's online orders (one charge per restaurant). */
  createSession(p: {
    reference: string;
    method: OnlineMethod;
    charges: SessionCharge[];
    returnUrl: string;
    expiresAt: Date;
  }): Promise<CreatedSession>;
  /** Closes an unpaid session (best effort: a session that was paid meanwhile stays paid). */
  expireSession(sessionId: string): Promise<void>;
  /**
   * Refunds part of a charge. The same idempotency key returns the same refund, so a retry after
   * a crash never refunds twice.
   */
  refund(p: {
    providerPaymentId: string;
    accountId: string;
    amountOre: number;
    idempotencyKey: string;
  }): Promise<{ providerRefundId: string }>;
  /** The PSP's charges in a time range; absent = the adapter cannot reconcile. */
  listCharges?(p: { from: Date; to: Date; accounts: string[] }): Promise<ProviderCharge[]>;
  /** A pushed event after checking its signature against the raw body; null = rejected. */
  verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string | undefined>,
  ): PaymentEvent | null | Promise<PaymentEvent | null | 'ignored'>;
}

/** The adapters this process knows. The first one takes new checkouts and onboarding. */
export class PaymentProviders {
  private readonly byName = new Map<string, PaymentProvider>();
  constructor(providers: PaymentProvider[] = []) {
    for (const p of providers) this.byName.set(p.name, p);
  }
  get(name: string): PaymentProvider | undefined {
    return this.byName.get(name);
  }
  get primary(): PaymentProvider | undefined {
    return this.byName.values().next().value;
  }
  get names(): string[] {
    return [...this.byName.keys()];
  }
}

// ---------- sandbox ----------

export const PAYMENT_SANDBOX_SIGNATURE_HEADER = 'x-payment-signature';
const SANDBOX_HOST = 'https://sandbox-payments.invalid';

interface SandboxEventJson {
  id?: unknown;
  type?: unknown;
  occurredAt?: unknown;
  data?: Record<string, unknown>;
}

const str = (v: unknown, max = 200) =>
  typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;
const ore = (v: unknown) =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10_000_000 ? v : null;

function parseEvent(json: SandboxEventJson): PaymentEvent | null {
  const id = str(json.id);
  const occurredAt = typeof json.occurredAt === 'string' ? new Date(json.occurredAt) : null;
  const d = json.data && typeof json.data === 'object' ? json.data : null;
  if (!id || !occurredAt || Number.isNaN(occurredAt.getTime()) || !d) return null;
  const base = { id, occurredAt };
  switch (json.type) {
    case 'account.updated': {
      const accountId = str(d.accountId);
      const status = (PAYMENT_ACCOUNT_STATUSES as readonly unknown[]).includes(d.status)
        ? (d.status as PaymentAccountStatus)
        : null;
      if (!accountId || !status) return null;
      return {
        ...base,
        type: 'account.updated',
        account: {
          accountId,
          status,
          chargesEnabled: d.chargesEnabled === true,
          payoutsEnabled: d.payoutsEnabled === true,
        },
      };
    }
    case 'session.completed':
    case 'session.expired': {
      const sessionId = str(d.sessionId);
      return sessionId ? { ...base, type: json.type, sessionId } : null;
    }
    case 'payment.succeeded': {
      const providerPaymentId = str(d.paymentId);
      const amountOre = ore(d.amountOre);
      return providerPaymentId && amountOre !== null
        ? { ...base, type: 'payment.succeeded', providerPaymentId, amountOre }
        : null;
    }
    case 'payment.failed': {
      const providerPaymentId = str(d.paymentId);
      return providerPaymentId
        ? { ...base, type: 'payment.failed', providerPaymentId, reason: str(d.reason, 300) }
        : null;
    }
    case 'refund.succeeded': {
      const providerPaymentId = str(d.paymentId);
      const providerRefundId = str(d.refundId);
      const amountOre = ore(d.amountOre);
      return providerPaymentId && providerRefundId && amountOre
        ? { ...base, type: 'refund.succeeded', providerPaymentId, providerRefundId, amountOre }
        : null;
    }
    case 'chargeback.created': {
      const providerPaymentId = str(d.paymentId);
      const amountOre = ore(d.amountOre);
      return providerPaymentId && amountOre
        ? {
            ...base,
            type: 'chargeback.created',
            providerPaymentId,
            amountOre,
            reason: str(d.reason, 300),
          }
        : null;
    }
    default:
      return null;
  }
}

const sandboxId = (prefix: string) => `${prefix}_${randomBytes(12).toString('hex')}`;

/**
 * Stands in for the PSP until it is chosen (D11), in development and tests only. Sessions,
 * accounts and refunds are kept in memory by the process that made them; webhooks are signed with
 * a shared secret (header `x-payment-signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">`).
 * Body: `{ "id", "type", "occurredAt", "data": {…} }` (see `docs/backend/features/F25`).
 * `ledger: true` (tests) lets reconciliation read the charges; otherwise `listCharges` is absent,
 * because the worker and the API are different processes in development.
 */
export class SandboxPaymentProvider implements PaymentProvider {
  readonly methods = ONLINE_METHODS;
  readonly charges = new Map<string, ProviderCharge & { sessionId: string }>();
  readonly refunds = new Map<string, { providerPaymentId: string; amountOre: number }>();
  /** Tests: the next calls fail as if the PSP were down. */
  failing = false;
  listCharges?: (p: { from: Date; to: Date }) => Promise<ProviderCharge[]>;
  private readonly toleranceSeconds: number;
  private readonly now: () => Date;

  constructor(
    readonly name: string,
    private readonly secret: string,
    opts: { ledger?: boolean; toleranceSeconds?: number; now?: () => Date } = {},
  ) {
    this.toleranceSeconds = opts.toleranceSeconds ?? 300;
    this.now = opts.now ?? (() => new Date());
    if (opts.ledger) {
      this.listCharges = ({ from, to }) =>
        Promise.resolve(
          [...this.charges.values()]
            .filter((c) => c.createdAt >= from && c.createdAt <= to)
            .map(({ sessionId: _s, ...c }) => c),
        );
    }
  }

  /** Stands for the network round trip (and the PSP being down in tests). */
  private async check() {
    await Promise.resolve();
    if (this.failing) throw new PaymentProviderError('sandbox: provider unavailable');
  }

  async createOnboardingLink(p: {
    restaurantId: string;
    accountId: string | null;
    returnUrl: string;
  }) {
    await this.check();
    const accountId = p.accountId ?? sandboxId('sbx_acct');
    return {
      accountId,
      url: `${SANDBOX_HOST}/onboarding/${accountId}?return=${encodeURIComponent(p.returnUrl)}`,
      expiresAt: new Date(this.now().getTime() + 10 * 60_000),
    };
  }

  async createSession(p: {
    reference: string;
    method: OnlineMethod;
    charges: SessionCharge[];
    returnUrl: string;
    expiresAt: Date;
  }) {
    await this.check();
    const sessionId = sandboxId('sbx_cs');
    const charges = p.charges.map((c) => {
      const providerPaymentId = sandboxId('sbx_py');
      this.charges.set(providerPaymentId, {
        providerPaymentId,
        accountId: c.accountId,
        amountOre: c.amountOre,
        status: 'pending',
        amountRefundedOre: 0,
        createdAt: this.now(),
        sessionId,
      });
      return { reference: c.reference, providerPaymentId };
    });
    return {
      sessionId,
      url: `${SANDBOX_HOST}/checkout/${sessionId}?method=${p.method}`,
      expiresAt: p.expiresAt,
      charges,
    };
  }

  /** Tests: the customer paid (or not) on the hosted page; the webhook follows separately. */
  settle(sessionId: string, status: 'succeeded' | 'failed' = 'succeeded') {
    for (const c of this.charges.values()) if (c.sessionId === sessionId) c.status = status;
  }

  async expireSession(sessionId: string) {
    await this.check();
    for (const c of this.charges.values()) {
      if (c.sessionId === sessionId && c.status === 'pending') c.status = 'failed';
    }
  }

  async refund(p: {
    providerPaymentId: string;
    accountId: string;
    amountOre: number;
    idempotencyKey: string;
  }) {
    await this.check();
    const providerRefundId = `sbx_re_${createHash('sha256').update(p.idempotencyKey).digest('hex').slice(0, 24)}`;
    if (!this.refunds.has(providerRefundId)) {
      const charge = this.charges.get(p.providerPaymentId);
      if (charge) {
        if (charge.amountRefundedOre + p.amountOre > charge.amountOre) {
          throw new PaymentProviderError('sandbox: refund exceeds the charge');
        }
        charge.amountRefundedOre += p.amountOre;
      }
      this.refunds.set(providerRefundId, {
        providerPaymentId: p.providerPaymentId,
        amountOre: p.amountOre,
      });
    }
    return { providerRefundId };
  }

  verifyWebhook(rawBody: Buffer, headers: Record<string, string | undefined>) {
    const ok = verifySandboxSignature(
      this.secret,
      rawBody,
      headers[PAYMENT_SANDBOX_SIGNATURE_HEADER],
      this.toleranceSeconds,
      this.now(),
    );
    if (!ok) return null;
    try {
      return parseEvent(JSON.parse(rawBody.toString('utf8')) as SandboxEventJson);
    } catch {
      return null;
    }
  }
}
