/**
 * Merchant onboarding settings (F05).
 * MERCHANT_TERMS_VERSION must match the terms text the frontend shows; applicants send it back.
 * ⚖️ v1 must be approved by a lawyer before launch (F05 production checklist).
 */
export const MERCHANT_TERMS_VERSION = '2026-12-v1';

/**
 * POS providers and their serial-number formats. The terminal vendor is not decided yet (D2), so
 * there is one generic provider; add the real one(s) here with a strict pattern.
 */
export const POS_PROVIDERS = {
  default: /^[A-Z0-9][A-Z0-9-]{5,39}$/,
} as const satisfies Record<string, RegExp>;

export type PosProvider = keyof typeof POS_PROVIDERS;
export const POS_PROVIDER_NAMES = Object.keys(POS_PROVIDERS) as [PosProvider, ...PosProvider[]];

/** D7: days a merchant may run without a verified terminal before its restaurants are paused. */
export const POS_GRACE_DAYS = 30;

/** Sold-terminal CSV import limits. */
export const SOLD_TERMINALS_MAX_ROWS = 50_000;
