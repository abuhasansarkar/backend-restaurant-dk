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

/**
 * Splits an amount across VAT rates in proportion to weights (largest remainder, integer maths
 * only; ⚖️ accountant sign-off, D18):
 * 1. each rate gets floor(amount × weight ÷ total weight);
 * 2. the øre left over go one each to the rates with the largest remainders;
 * 3. equal remainders: the higher VAT rate first.
 * The shares add up to the amount exactly. With no positive weight it all goes to the highest
 * rate given (F28: a combo of free parts).
 */
export function allocateProportional(
  amountOre: number,
  weights: { rateBp: number; grossOre: number }[],
): Map<number, number> {
  if (!Number.isSafeInteger(amountOre) || amountOre < 0) {
    throw new RangeError(`amount ${amountOre} is not a whole number of øre >= 0`);
  }
  const byRate = new Map<number, number>();
  for (const w of weights) {
    if (w.grossOre > 0) byRate.set(w.rateBp, (byRate.get(w.rateBp) ?? 0) + w.grossOre);
  }
  const out = new Map<number, number>();
  if (amountOre === 0) return out;
  const total = [...byRate.values()].reduce((s, v) => s + v, 0);
  if (total === 0) {
    if (weights.length === 0) throw new RangeError('nothing to split across');
    out.set(Math.max(...weights.map((w) => w.rateBp)), amountOre);
    return out;
  }
  const parts = [...byRate.entries()].map(([rateBp, weight]) => {
    // BigInt keeps amount × weight exact for any amounts.
    const product = BigInt(amountOre) * BigInt(weight);
    return {
      rateBp,
      share: Number(product / BigInt(total)),
      remainder: Number(product % BigInt(total)),
    };
  });
  let rest = amountOre - parts.reduce((s, p) => s + p.share, 0);
  const order = [...parts].sort((a, b) => b.remainder - a.remainder || b.rateBp - a.rateBp);
  for (const p of order) {
    if (rest === 0) break;
    p.share += 1;
    rest -= 1;
  }
  for (const p of parts) if (p.share > 0) out.set(p.rateBp, p.share);
  return out;
}

/**
 * F27: splits a discount across VAT-rate groups in proportion to each group's amount
 * (`allocateProportional`). The shares never exceed a group's amount.
 */
export function allocateDiscount(
  discountOre: number,
  groups: { rateBp: number; grossOre: number }[],
): Map<number, number> {
  const total = groups.reduce((s, g) => s + Math.max(g.grossOre, 0), 0);
  if (!Number.isSafeInteger(discountOre) || discountOre < 0 || discountOre > total) {
    throw new RangeError(`discount ${discountOre} outside 0..${total}`);
  }
  return allocateProportional(discountOre, groups);
}
