/** Checkout (F13). */

/** D10: unfinished, unpaid checkouts per customer or phone. Override: app_settings key below. */
export const COD_MAX_OPEN_CHECKOUTS = 2;
export const COD_MAX_OPEN_SETTING = 'checkout.cod_max_open_checkouts';

/** D10: a customer without a completed order may order at most this much per restaurant order. */
export const FIRST_ORDER_MAX_ORE = 100_000;
export const FIRST_ORDER_MAX_SETTING = 'checkout.first_order_max_ore';

/** Delivery is a service at the standard rate. ⚖️ Confirm with the accountant. */
export const DELIVERY_FEE_VAT_BP = 2500;

/** Order numbers start here per restaurant (`P-1001`). */
export const ORDER_NUMBER_START = 1001;

/** Idempotency keys are remembered this long. */
export const IDEMPOTENCY_TTL_HOURS = 24;
/**
 * An unfinished request whose work never committed is taken over after this lease (F30 B: was a
 * 120 s "stale" timeout). One whose work committed is recovered at once instead.
 */
export const IDEMPOTENCY_LEASE_SECONDS = 60;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,100}$/;

/** §8: 10 checkout attempts per 10 minutes per customer / phone / IP. */
export const CHECKOUT_RATE_LIMIT = { points: 10, durationSeconds: 600 } as const;

export const MY_ORDERS_PAGE_SIZE = 20;
