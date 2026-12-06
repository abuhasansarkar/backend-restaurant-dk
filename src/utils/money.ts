/**
 * Money rules: all amounts are integer øre (1 kr. = 100 øre) in DKK. Never use floating point for
 * calculations; format only at the edge.
 */
export type Ore = number;

export function assertOre(value: number, field = 'amount'): Ore {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${field} must be an integer amount in øre, got ${value}`);
  }
  return value;
}

/** 89.5 kr → 8950 øre. Only for converting human/config input; internal maths stays in øre. */
export function krToOre(kr: number): Ore {
  return Math.round(kr * 100);
}

const dkkFormatter = new Intl.NumberFormat('da-DK', {
  style: 'currency',
  currency: 'DKK',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** 8950 → "89,50 kr." (Danish format, used in SMS/email templates). */
export function formatOre(ore: Ore): string {
  return dkkFormatter.format(assertOre(ore) / 100);
}
