import { toCopenhagenParts } from '../utils/time.js';

/** Online payments (F25): card and MobilePay/Vipps through a PSP, one charge per restaurant order. */

/** Platform kill switch (F21 setting, 0/1). Online methods also need a configured provider. */
export const ONLINE_ENABLED_SETTING = 'payments.online_enabled';

/** A hosted payment page stays open this long; unpaid orders then become `payment_expired`. */
export const PAYMENT_SESSION_MINUTES = 30;
/** The expiry sweep waits this much longer, so a payment made in the last second still lands. */
export const PAYMENT_EXPIRY_GRACE_MINUTES = 2;
/** The expiry sweep runs this often. */
export const PAYMENT_EXPIRY_INTERVAL_MS = 60_000;

/** Nightly reconciliation: after this Copenhagen hour, once a day, over this many hours back. */
export const RECONCILE_HOUR = 3;
export const RECONCILE_LOOKBACK_HOURS = 48;

/** Webhooks from PSPs: per provider and IP. */
export const PAYMENT_WEBHOOK_RATE_LIMIT = { points: 600, durationSeconds: 60 } as const;

/** Refunds by admins need a longer reason than by restaurants. */
export const ADMIN_REFUND_REASON_MIN = 10;

/** MobilePay becomes Vipps (Vipps MobilePay rebrand): labels change from this date (Copenhagen). */
export const VIPPS_LABEL_FROM = '2027-01-12';

export const ONLINE_PAYMENT_EVENTS = {
  /** A paid charge whose order was already closed (paid after expiry): refunded at once. */
  latePaid: 'payment.late_paid',
  failed: 'payment.failed',
  chargeback: 'payment.chargeback',
  accountUpdated: 'payment_account.updated',
} as const;

/** "MobilePay" until the Vipps rebrand date, "Vipps" from then (labels, receipts, exports). */
export const mobilePayName = (at = new Date()) =>
  toCopenhagenParts(at).date >= VIPPS_LABEL_FROM ? 'Vipps' : 'MobilePay';
