/**
 * Audit configuration (F04 §3, §8).
 * Keys matching this pattern are never stored in before/after/metadata, at any depth.
 */
export const AUDIT_REDACT_KEY =
  /pass(word)?|token|secret|hash|totp|otp|code_?hash|iban|bank_?account|account_?number|card|cvv|tin$/i;

export const REDACTED = '[REDACTED]';

/** 5 years, aligned with Danish bookkeeping rules (bogføringsloven). */
export const AUDIT_RETENTION = '5 years';

/** Monthly partitions are created this many months ahead (the default partition catches the rest). */
export const AUDIT_PARTITION_MONTHS_AHEAD = 3;

/** Max date range per audit query (F04 §6). */
export const AUDIT_MAX_RANGE_DAYS = 92;
