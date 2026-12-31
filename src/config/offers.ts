/**
 * Timed offers (F42): a lower price on chosen items, on chosen days and hours, without a code.
 * The restaurant funds every offer: no platform money, no commission.
 */

export const OFFER_KINDS = ['percent', 'amount', 'price'] as const;
export type OfferKind = (typeof OFFER_KINDS)[number];

/** First to last day, both included. */
export const OFFER_MAX_DAYS = 92;
export const OFFER_MAX_WINDOWS = 3;
/** Rows of one offer: items, or item sizes when each has its own new price. */
export const OFFER_MAX_ITEMS = 500;
/** Offers of a restaurant that have not ended or been deleted. */
export const MAX_OPEN_OFFERS_PER_RESTAURANT = 50;
export const OFFER_PERCENT_MAX = 99;

/**
 * ⚖️ The struck-through "before" price is the lowest price used in this many days before the offer
 * started (BEK 2292/2021 § 9 a: 30 days; 14 for goods that perish quickly). Super admins can
 * change it after legal advice, without a deploy.
 */
export const OFFER_BEFORE_DAYS_SETTING = 'offers.before_price_days';
export const OFFER_BEFORE_DAYS = 30;

/**
 * How far back prices are read. A before price may be shown for at most half as long as it was
 * used, so twice the longest offer is all that can ever matter.
 */
export const OFFER_HISTORY_DAYS = OFFER_MAX_DAYS * 2;

/** What a placed order line remembers about its offer; later edits never change it. */
export interface OrderOfferSnapshot {
  offerId: string;
  nameDa: string;
  nameEn: string | null;
  kind: OfferKind;
  percent: number | null;
  /** ⚖️ The unit price customers may be shown as "before" (extras included); null = none. */
  beforeUnitPriceOre: number | null;
}
