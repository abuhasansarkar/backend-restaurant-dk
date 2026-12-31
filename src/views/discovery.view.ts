import type { DiscoveryCard, Eligibility, SearchResult } from '../services/discovery.service.js';
import { encodeCursor } from '../validators/discovery.validators.js';
import { imageOf, type PublicUrl } from './media.view.js';

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

/** One restaurant in a list: what a card needs, nothing internal (no merchant id, no zone ids). */
export function cardView(c: DiscoveryCard, url: PublicUrl) {
  const r = c.restaurant;
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    logo: imageOf(c.logo, url),
    cover: imageOf(c.cover, url),
    cuisines: c.cuisines,
    rating: c.rating ?? null,
    distanceM: c.distanceM,
    /** The pickup point (a public business address) for the map view. */
    location: r.location ? { lat: r.location.lat, lng: r.location.lng } : null,
    status: {
      /** Taking orders now for the requested mode. */
      open: c.service?.acceptingOrders === true,
      closesAt: iso(c.service?.closesAt),
      nextOpenAt: iso(c.service?.nextOpenAt),
    },
    mode: c.mode,
    modes: c.modes,
    deliveryFeeOre: c.zone?.deliveryFeeOre ?? null,
    minOrderOre: c.zone?.minOrderOre ?? null,
    etaMin: c.etaMin,
    etaMax: c.etaMax,
    badges: [
      ...(c.zone?.deliveryFeeOre === 0 ? ['free_delivery' as const] : []),
      // F42: something on the menu is on offer right now.
      ...(c.onOffer ? ['offer' as const] : []),
    ],
  };
}

export const discoveryListView = (
  r: {
    items: DiscoveryCard[];
    total: number;
    nextOffset: number | null;
    suggestPickup: boolean;
    serviceArea: ServiceAreaStatus | null;
  },
  url: PublicUrl,
) => ({
  items: r.items.map((c) => cardView(c, url)),
  total: r.total,
  nextCursor: r.nextOffset === null ? null : encodeCursor(r.nextOffset),
  suggestPickup: r.suggestPickup,
  serviceArea: serviceAreaView(r.serviceArea),
});

interface ServiceAreaStatus {
  available: boolean;
  area: string | null;
  configured: boolean;
}

/** With `postcode`: is the marketplace open there ("Not available in your area yet", F21)? */
const serviceAreaView = (s: ServiceAreaStatus | null) =>
  s ? { available: s.available, area: s.area } : null;

export const searchView = (r: SearchResult, url: PublicUrl) => ({
  items: r.items.map((i) => ({
    restaurant: cardView(i.card, url),
    matchedOn: i.matchedOn,
    dishes: i.dishes.map((d) => ({
      id: d.id,
      nameDa: d.nameDa,
      nameEn: d.nameEn,
      basePriceOre: d.basePriceOre,
      /** F26: lowest variant price, or the base price (no modifiers). */
      fromPriceOre: d.fromPriceOre,
      onOffer: d.onOffer,
      hasSizes: d.hasSizes,
    })),
  })),
  total: r.total,
  serviceArea: serviceAreaView(r.serviceArea),
});

export const eligibilityView = (e: Eligibility) => ({
  delivery: {
    ok: e.delivery.ok,
    reason: e.delivery.reason,
    deliveryFeeOre: e.delivery.zone?.deliveryFeeOre ?? null,
    minOrderOre: e.delivery.zone?.minOrderOre ?? null,
    etaMin: e.delivery.etaMin,
    etaMax: e.delivery.etaMax,
  },
  pickup: {
    ok: e.pickup.ok,
    reason: e.pickup.reason,
    distanceM: e.pickup.distanceM,
    etaMin: e.pickup.etaMin,
    etaMax: e.pickup.etaMax,
  },
});
