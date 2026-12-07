import type { TerminalTransaction } from '../models/pos.js';
import type { MatchInfo, Suggestion } from '../services/terminal.service.js';

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

export const matchView = (m: MatchInfo | null) =>
  m
    ? {
        paymentId: m.paymentId,
        orderId: m.orderId,
        orderNumber: m.orderNumber,
        type: m.matchType,
        matchedBy: m.matchedBy,
        matchedAt: iso(m.matchedAt),
      }
    : null;

/** One terminal transaction for the restaurant (masked card only). */
export const terminalTxView = (x: {
  tx: TerminalTransaction;
  match: MatchInfo | null;
  suggestions?: Suggestion[];
}) => ({
  id: x.tx.id,
  provider: x.tx.provider,
  providerTxId: x.tx.providerTxId,
  terminalId: x.tx.terminalId,
  amountOre: x.tx.amountOre,
  currency: x.tx.currency,
  method: x.tx.method,
  status: x.tx.status,
  occurredAt: iso(x.tx.occurredAt),
  reference: x.tx.reference,
  maskedPan: x.tx.maskedPan,
  source: x.tx.source,
  autoMatch: !x.tx.autoMatchDisabled,
  match: matchView(x.match),
  ...(x.suggestions
    ? {
        suggestions: x.suggestions.map((s) => ({
          paymentId: s.paymentId,
          orderId: s.orderId,
          orderNumber: s.orderNumber,
          openOre: s.openOre,
          recordedAt: iso(s.recordedAt),
        })),
      }
    : {}),
});
