import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Terminal vendor adapters (F24, strategy doc §5). One adapter per vendor; the marketplace works
 * without any (L0: staff record "paid by terminal" by hand). Phase 9 is L1: transactions are
 * imported (polling) or pushed (webhooks) and matched to payments. L2/L3 (payment requests and
 * refunds from our software) are optional capabilities for later.
 */

export const TERMINAL_TX_METHODS = ['card', 'mobilepay', 'other'] as const;
export const TERMINAL_TX_STATUSES = ['approved', 'declined', 'refunded'] as const;
export type TerminalTxMethod = (typeof TERMINAL_TX_METHODS)[number];
export type TerminalTxStatus = (typeof TERMINAL_TX_STATUSES)[number];

/** One transaction as the vendor reports it. */
export interface TerminalTx {
  providerTxId: string;
  terminalId: string;
  amountOre: number;
  currency: 'DKK';
  method: TerminalTxMethod;
  status: TerminalTxStatus;
  occurredAt: Date;
  /** Our reference when the vendor carries one (L2, or a reference field typed on the terminal). */
  reference?: string | null;
  /** Masked card number (e.g. "•••• 4242"); never the full number. */
  maskedPan?: string | null;
}

/** Credentials a merchant connected for a vendor (decrypted only inside the import job). */
export type TerminalCredentials = Record<string, string>;

export interface TerminalProvider {
  readonly name: string;
  /** L1: transactions of these terminals in a time range (the import job pages by time). */
  listTransactions(params: {
    credentials: TerminalCredentials | null;
    terminalIds: string[];
    from: Date;
    to: Date;
  }): Promise<TerminalTx[]>;
  /**
   * L1: a pushed event, after checking its signature. null = not signed by the vendor (or too old):
   * the webhook answers 401 and nothing is stored.
   */
  verifyWebhook(rawBody: Buffer, headers: Record<string, string | undefined>): TerminalTx[] | null;
  /** Checks credentials when a merchant connects (optional; a vendor without it accepts any). */
  validateCredentials?(credentials: TerminalCredentials): Promise<boolean>;
  /** L2 (later, needs vendor certification). */
  requestPayment?(p: {
    terminalId: string;
    amountOre: number;
    reference: string;
  }): Promise<{ requestId: string }>;
  /** L3 (later). */
  refund?(p: { transactionId: string; amountOre: number; reference: string }): Promise<void>;
}

/** The adapters this process knows, by provider name (`pos_devices.provider`). */
export class TerminalProviders {
  private readonly byName = new Map<string, TerminalProvider>();
  constructor(providers: TerminalProvider[] = []) {
    for (const p of providers) this.byName.set(p.name, p);
  }
  get(name: string): TerminalProvider | undefined {
    return this.byName.get(name);
  }
  get names(): string[] {
    return [...this.byName.keys()];
  }
}

// ---------- sandbox ----------

export const SANDBOX_SIGNATURE_HEADER = 'x-terminal-signature';

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` (Stripe-style, with a timestamp). */
export function signSandboxPayload(secret: string, rawBody: string, at = new Date()) {
  const t = Math.floor(at.getTime() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

/**
 * Checks a `t=…,v1=…` signature header against the raw body (constant time) and its age.
 * Shared by the sandbox terminal (F24) and payment (F25) adapters.
 */
export function verifySandboxSignature(
  secret: string,
  rawBody: Buffer,
  header: string | undefined,
  toleranceSeconds: number,
  now: Date,
): boolean {
  const parts = Object.fromEntries(
    (header ?? '').split(',').map((p) => p.split('=', 2) as [string, string]),
  );
  const t = Number(parts.t);
  const v1 = parts.v1 ?? '';
  if (!Number.isInteger(t) || !/^[0-9a-f]{64}$/.test(v1)) return false;
  if (Math.abs(now.getTime() / 1000 - t) > toleranceSeconds) return false;
  const expected = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${t}.`), rawBody]))
    .digest();
  return timingSafeEqual(expected, Buffer.from(v1, 'hex'));
}

interface SandboxTxJson {
  id: string;
  terminalId: string;
  amountOre: number;
  currency?: string;
  method?: string;
  status: string;
  occurredAt: string;
  reference?: string | null;
  maskedPan?: string | null;
}

/** Only the last four digits are kept, whatever the vendor sends. */
export function maskPan(pan: unknown): string | null {
  if (typeof pan !== 'string') return null;
  const digits = pan.replace(/\D/g, '');
  return digits.length >= 4 ? `•••• ${digits.slice(-4)}` : null;
}

function parseTx(t: SandboxTxJson): TerminalTx | null {
  const occurredAt = new Date(t.occurredAt);
  if (
    typeof t.id !== 'string' ||
    !t.id ||
    t.id.length > 100 ||
    typeof t.terminalId !== 'string' ||
    !t.terminalId ||
    t.terminalId.length > 100 ||
    !Number.isInteger(t.amountOre) ||
    t.amountOre < 0 ||
    t.amountOre > 10_000_000 ||
    (t.currency ?? 'DKK') !== 'DKK' ||
    !(TERMINAL_TX_STATUSES as readonly string[]).includes(t.status) ||
    Number.isNaN(occurredAt.getTime())
  )
    return null;
  const method = (TERMINAL_TX_METHODS as readonly string[]).includes(t.method ?? '')
    ? (t.method as TerminalTxMethod)
    : 'other';
  return {
    providerTxId: t.id,
    terminalId: t.terminalId,
    amountOre: t.amountOre,
    currency: 'DKK',
    method,
    status: t.status as TerminalTxStatus,
    occurredAt,
    reference: typeof t.reference === 'string' ? t.reference.slice(0, 100) : null,
    maskedPan: maskPan(t.maskedPan),
  };
}

/**
 * Stands in for the terminal vendor until it is chosen (decision D2), in development and tests
 * only. Webhooks are signed with a shared secret; `listTransactions` reads transactions added
 * with `add()` (tests); in development use the signed webhook.
 * Body: `{ "transactions": [{ id, terminalId, amountOre, method, status, occurredAt, reference?, maskedPan? }] }`.
 */
export class SandboxTerminalProvider implements TerminalProvider {
  private readonly feed: TerminalTx[] = [];
  constructor(
    readonly name: string,
    private readonly secret: string,
    private readonly toleranceSeconds = 300,
    private readonly now: () => Date = () => new Date(),
  ) {}

  add(...txs: TerminalTx[]) {
    this.feed.push(...txs);
  }

  listTransactions(params: { terminalIds: string[]; from: Date; to: Date }) {
    return Promise.resolve(
      this.feed.filter(
        (t) =>
          params.terminalIds.includes(t.terminalId) &&
          t.occurredAt >= params.from &&
          t.occurredAt <= params.to,
      ),
    );
  }

  verifyWebhook(rawBody: Buffer, headers: Record<string, string | undefined>) {
    const ok = verifySandboxSignature(
      this.secret,
      rawBody,
      headers[SANDBOX_SIGNATURE_HEADER],
      this.toleranceSeconds,
      this.now(),
    );
    if (!ok) return null;
    let body: { transactions?: unknown };
    try {
      body = JSON.parse(rawBody.toString('utf8')) as { transactions?: unknown };
    } catch {
      return null;
    }
    if (!Array.isArray(body.transactions) || body.transactions.length > 500) return null;
    const txs = (body.transactions as SandboxTxJson[]).map(parseTx);
    return txs.every((t) => t !== null) ? txs : null;
  }

  validateCredentials(credentials: TerminalCredentials) {
    return Promise.resolve(credentials.apiKey !== 'invalid');
  }
}
