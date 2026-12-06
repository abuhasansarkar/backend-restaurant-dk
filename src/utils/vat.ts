import type { VatLine } from '../models/orders.js';

/**
 * VAT included in a gross amount: gross × rate ÷ (1 + rate), rounded half-up to whole øre
 * (F13 §3; ⚖️ confirm the rounding approach with an accountant). Integer maths only.
 */
export function includedVat(grossOre: number, rateBp: number): number {
  if (!Number.isSafeInteger(grossOre) || !Number.isInteger(rateBp) || rateBp < 0) {
    throw new TypeError(`invalid VAT input ${grossOre} @ ${rateBp}`);
  }
  if (grossOre === 0 || rateBp === 0) return 0;
  const sign = grossOre < 0 ? -1 : 1;
  const d = 10_000 + rateBp;
  // floor((g·r·2 + d) / 2d) = round half up of g·r/d (for g ≥ 0).
  return sign * Math.floor((Math.abs(grossOre) * rateBp * 2 + d) / (2 * d));
}

/** Sums lines per rate (each line's VAT is rounded on its own), highest rate first. */
export function vatBreakdown(lines: { grossOre: number; rateBp: number }[]): VatLine[] {
  const byRate = new Map<number, VatLine>();
  for (const l of lines) {
    if (l.grossOre === 0) continue;
    const entry = byRate.get(l.rateBp) ?? { rateBp: l.rateBp, grossOre: 0, vatOre: 0 };
    entry.grossOre += l.grossOre;
    entry.vatOre += includedVat(l.grossOre, l.rateBp);
    byRate.set(l.rateBp, entry);
  }
  return [...byRate.values()].sort((a, b) => b.rateBp - a.rateBp);
}
