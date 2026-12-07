import { describe, expect, it } from 'vitest';
import {
  SANDBOX_SIGNATURE_HEADER,
  SandboxTerminalProvider,
  signSandboxPayload,
  TerminalProviders,
} from '../../src/integrations/pos/terminal-provider.js';
import { MERCHANT_ROUTES } from '../../src/routes/merchant/merchant-route-table.js';
import { decodeTxCursor, encodeTxCursor } from '../../src/services/terminal.service.js';
import {
  connectBody,
  matchBody,
  terminalTxQuery,
  webhookParams,
} from '../../src/validators/terminal.validators.js';

const SECRET = 'unit-test-terminal-secret';
const NOW = new Date('2026-12-07T12:00:00.000Z');
const ID = '0190a8b2-7c1d-7e3f-8a4b-123456789abc';

const tx = (over: Record<string, unknown> = {}) => ({
  id: 'tx-1',
  terminalId: 'TID-1',
  amountOre: 24500,
  method: 'card',
  status: 'approved',
  occurredAt: '2026-12-07T11:58:00.000Z',
  maskedPan: '•••• 4242',
  ...over,
});

function signed(body: unknown, opts: { secret?: string; at?: Date } = {}) {
  const raw = JSON.stringify(body);
  return {
    raw: Buffer.from(raw),
    headers: {
      [SANDBOX_SIGNATURE_HEADER]: signSandboxPayload(opts.secret ?? SECRET, raw, opts.at ?? NOW),
    },
  };
}

describe('sandbox terminal adapter · webhook verification', () => {
  const provider = new SandboxTerminalProvider('default', SECRET, 300, () => NOW);

  it('accepts a signed body and maps the transactions', () => {
    const { raw, headers } = signed({ transactions: [tx({ reference: 'A-1001' })] });
    expect(provider.verifyWebhook(raw, headers)).toEqual([
      {
        providerTxId: 'tx-1',
        terminalId: 'TID-1',
        amountOre: 24500,
        currency: 'DKK',
        method: 'card',
        status: 'approved',
        occurredAt: new Date('2026-12-07T11:58:00.000Z'),
        reference: 'A-1001',
        maskedPan: '•••• 4242',
      },
    ]);
  });

  it('refuses a wrong secret, a missing or garbled header, a changed body and old timestamps', () => {
    const body = { transactions: [tx()] };
    expect(
      provider.verifyWebhook(
        ...(Object.values(signed(body, { secret: 'other-secret-xx' })) as [
          Buffer,
          Record<string, string>,
        ]),
      ),
    ).toBeNull();
    expect(provider.verifyWebhook(Buffer.from(JSON.stringify(body)), {})).toBeNull();
    expect(
      provider.verifyWebhook(Buffer.from(JSON.stringify(body)), {
        [SANDBOX_SIGNATURE_HEADER]: 't=abc,v1=zz',
      }),
    ).toBeNull();
    const { headers } = signed(body);
    expect(
      provider.verifyWebhook(
        Buffer.from(JSON.stringify({ transactions: [tx({ amountOre: 1 })] })),
        headers,
      ),
    ).toBeNull();
    const old = signed(body, { at: new Date(NOW.getTime() - 301_000) });
    expect(provider.verifyWebhook(old.raw, old.headers)).toBeNull();
    const recent = signed(body, { at: new Date(NOW.getTime() - 299_000) });
    expect(provider.verifyWebhook(recent.raw, recent.headers)).not.toBeNull();
  });

  it('refuses unreadable transactions (signed or not)', () => {
    for (const bad of [
      tx({ amountOre: -1 }),
      tx({ amountOre: 1.5 }),
      tx({ currency: 'EUR' }),
      tx({ status: 'pending' }),
      tx({ occurredAt: 'yesterday' }),
      tx({ id: '' }),
    ]) {
      const { raw, headers } = signed({ transactions: [bad] });
      expect(provider.verifyWebhook(raw, headers)).toBeNull();
    }
    const notJson = Buffer.from('not json');
    expect(
      provider.verifyWebhook(notJson, {
        [SANDBOX_SIGNATURE_HEADER]: signSandboxPayload(SECRET, 'not json', NOW),
      }),
    ).toBeNull();
  });

  it('unknown methods become "other"; only the last four card digits are kept', () => {
    const { raw, headers } = signed({
      transactions: [tx({ method: 'bitcoin', maskedPan: '1234 5678 9999 4242' })],
    });
    const [t] = provider.verifyWebhook(raw, headers)!;
    expect(t).toMatchObject({ method: 'other', maskedPan: '•••• 4242' });
  });

  it('lists added transactions of the asked terminals and time range', async () => {
    const p = new SandboxTerminalProvider('default', SECRET);
    const base = {
      currency: 'DKK' as const,
      method: 'card' as const,
      status: 'approved' as const,
      amountOre: 100,
    };
    p.add(
      {
        ...base,
        providerTxId: 'a',
        terminalId: 'T1',
        occurredAt: new Date('2026-12-07T10:00:00Z'),
      },
      {
        ...base,
        providerTxId: 'b',
        terminalId: 'T2',
        occurredAt: new Date('2026-12-07T10:00:00Z'),
      },
      {
        ...base,
        providerTxId: 'c',
        terminalId: 'T1',
        occurredAt: new Date('2026-12-05T10:00:00Z'),
      },
    );
    const list = await p.listTransactions({
      terminalIds: ['T1'],
      from: new Date('2026-12-07T00:00:00Z'),
      to: NOW,
    });
    expect(list.map((t) => t.providerTxId)).toEqual(['a']);
  });
});

describe('terminal providers registry', () => {
  it('finds adapters by provider name', () => {
    const p = new SandboxTerminalProvider('default', SECRET);
    const reg = new TerminalProviders([p]);
    expect(reg.get('default')).toBe(p);
    expect(reg.get('nets')).toBeUndefined();
    expect(reg.names).toEqual(['default']);
    expect(new TerminalProviders().names).toEqual([]);
  });
});

describe('terminal validators', () => {
  it('connect: terminal id, optional restaurant and credentials', () => {
    expect(connectBody.safeParse({ terminalId: 'TID-DEMO-0001' }).success).toBe(true);
    expect(connectBody.safeParse({ terminalId: 'TID 1' }).success).toBe(false);
    expect(
      connectBody.safeParse({ terminalId: 'T1', restaurantId: ID, credentials: { apiKey: 'k' } })
        .success,
    ).toBe(true);
    expect(connectBody.safeParse({ terminalId: 'T1', credentials: {} }).success).toBe(false);
    expect(connectBody.safeParse({ terminalId: 'T1', status: 'verified' }).success).toBe(false);
  });

  it('match: exactly one of paymentId and orderId', () => {
    expect(matchBody.safeParse({ orderId: ID }).success).toBe(true);
    expect(matchBody.safeParse({ paymentId: ID }).success).toBe(true);
    expect(matchBody.safeParse({}).success).toBe(false);
    expect(matchBody.safeParse({ orderId: ID, paymentId: ID }).success).toBe(false);
  });

  it('list query and webhook provider names', () => {
    expect(terminalTxQuery.parse({ matched: 'false' })).toEqual({ matched: false });
    expect(terminalTxQuery.safeParse({ cursor: 'nope' }).success).toBe(false);
    expect(webhookParams.safeParse({ provider: 'default' }).success).toBe(true);
    expect(webhookParams.safeParse({ provider: '../etc' }).success).toBe(false);
  });

  it('cursor round trip; garbage is refused', () => {
    const at = new Date('2026-12-07T10:00:00.000Z');
    expect(decodeTxCursor(encodeTxCursor({ occurredAt: at, id: ID }))).toEqual({ at, id: ID });
    expect(decodeTxCursor(Buffer.from('2026-12-07|x').toString('base64url'))).toBeNull();
  });
});

describe('terminal routes', () => {
  it('owners connect terminals; owners and managers work the matching queue', () => {
    const rows = MERCHANT_ROUTES.filter(
      (r) => r.id === 'pos.connect' || r.id.startsWith('terminalTx.'),
    );
    expect(rows.map((r) => [r.id, r.method, r.permission])).toEqual([
      ['pos.connect', 'post', 'merchant.settings.write'],
      ['terminalTx.list', 'get', 'terminal.reconcile'],
      ['terminalTx.match', 'post', 'terminal.reconcile'],
      ['terminalTx.unmatch', 'post', 'terminal.reconcile'],
    ]);
  });
});
