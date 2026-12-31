import {
  offerBegun,
  offerStatus,
  type OfferDetail,
  type OfferPreview,
  type OfferWarning,
} from '../services/offer.service.js';
import { periodAt } from '../services/offer-price.js';

/** F42: an offer as its restaurant manages it. */
export function offerView({ offer, terms, lines, stats }: OfferDetail, now = new Date()) {
  const status = offerStatus(terms, now);
  const period = status === 'ended' || status === 'paused' ? null : periodAt(terms, now);
  return {
    id: offer.id,
    nameDa: offer.nameDa,
    nameEn: offer.nameEn,
    kind: offer.kind,
    percent: offer.percent,
    amountOre: offer.amountOre,
    startsOn: offer.startsOn,
    endsOn: offer.endsOn,
    weekdays: offer.weekdays,
    windows: terms.windows,
    combineWithCoupons: offer.combineWithCoupons,
    items: terms.items,
    /** What it does to each price (per size), with today's normal prices. */
    lines,
    status,
    /** Once begun, only its name, last day, hours and coupon switch can change. */
    begun: offerBegun(terms, now),
    /** The hours running now, or the next ones. */
    period: period && {
      startsAt: new Date(period.start).toISOString(),
      endsAt: new Date(period.end).toISOString(),
    },
    stats,
    version: offer.version,
    createdAt: offer.createdAt.toISOString(),
    updatedAt: offer.updatedAt.toISOString(),
  };
}

export const offerPreviewView = (p: OfferPreview) => ({
  lines: p.lines,
  first: p.first && {
    startsAt: p.first.startsAt.toISOString(),
    endsAt: p.first.endsAt.toISOString(),
  },
  warnings: p.warnings satisfies OfferWarning[],
});
