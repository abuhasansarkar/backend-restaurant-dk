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
 * F27: splits a discount across VAT-rate groups in proportion to each group's amount (largest
 * remainder, integer maths only; ⚖️ accountant sign-off, D18):
 * 1. each group gets floor(discount × amount ÷ total);
 * 2. the øre left over go one each to the groups with the largest remainders;
 * 3. equal remainders: the higher VAT rate first.
 * The shares add up to the discount exactly and never exceed a group's amount.
 */
export function allocateDiscount(
  discountOre: number,
  groups: { rateBp: number; grossOre: number }[],
): Map<number, number> {
  const byRate = new Map<number, number>();
  for (const g of groups) {
    if (g.grossOre > 0) byRate.set(g.rateBp, (byRate.get(g.rateBp) ?? 0) + g.grossOre);
  }
  const total = [...byRate.values()].reduce((s, v) => s + v, 0);
  if (!Number.isSafeInteger(discountOre) || discountOre < 0 || discountOre > total) {
    throw new RangeError(`discount ${discountOre} outside 0..${total}`);
  }
  const out = new Map<number, number>();
  if (discountOre === 0) return out;
  const parts = [...byRate.entries()].map(([rateBp, gross]) => {
    // BigInt keeps discount × gross exact for any amounts.
    const product = BigInt(discountOre) * BigInt(gross);
    return {
      rateBp,
      share: Number(product / BigInt(total)),
      remainder: Number(product % BigInt(total)),
    };
  });
  let rest = discountOre - parts.reduce((s, p) => s + p.share, 0);
  const order = [...parts].sort((a, b) => b.remainder - a.remainder || b.rateBp - a.rateBp);
  for (const p of order) {
    if (rest === 0) break;
    p.share += 1;
    rest -= 1;
  }
  for (const p of parts) if (p.share > 0) out.set(p.rateBp, p.share);
  return out;
}
