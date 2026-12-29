import { permissionsForRoles } from '../config/permissions.js';
import type { SpecialHoursRow } from '../models/hours.js';
import type { Restaurant } from '../models/merchants.js';
import type { RestaurantAccess } from '../services/access.service.js';
import type { RestaurantStatusResult, ServiceStatus, WeeklyInterval } from '../services/hours.js';
import type { RestaurantProfile } from '../services/restaurant-profile.service.js';
import { imageOf, type PublicUrl } from './media.view.js';

const iso = (d: Date | null) => d?.toISOString() ?? null;
const hm = (t: string | null) => t && t.slice(0, 5);

function serviceStatusView(s: ServiceStatus | null) {
  if (!s) return null;
  return {
    open: s.open,
    acceptingOrders: s.acceptingOrders,
    closesAt: iso(s.closesAt),
    lastOrderAt: iso(s.lastOrderAt),
    nextOpenAt: iso(s.nextOpenAt),
  };
}

export function statusView(s: RestaurantStatusResult) {
  return {
    state: s.state,
    pausedUntil: iso(s.pausedUntil),
    delivery: serviceStatusView(s.delivery),
    pickup: serviceStatusView(s.pickup),
    nextOpenAt: iso(s.nextOpenAt),
  };
}

export const weeklyHoursView = (rows: WeeklyInterval[]) =>
  rows.map((r) => ({
    weekday: r.weekday,
    service: r.service,
    opensAt: r.opensAt,
    closesAt: r.closesAt,
  }));

export const specialHoursView = (r: SpecialHoursRow) => ({
  id: r.id,
  date: r.date,
  service: r.service,
  closed: r.closed,
  opensAt: hm(r.opensAt),
  closesAt: hm(r.closesAt),
  note: r.note,
});

const address = (r: Restaurant) =>
  r.addressStreet && r.addressPostcode && r.addressCity
    ? { street: r.addressStreet, postcode: r.addressPostcode, city: r.addressCity }
    : null;

const publicFields = (r: Restaurant) => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  descriptionDa: r.descriptionDa,
  descriptionEn: r.descriptionEn,
  phone: r.phone,
  address: address(r),
  location: r.location,
  deliveryEnabled: r.deliveryEnabled,
  pickupEnabled: r.pickupEnabled,
  prepMinutes: r.currentPrepMinutes,
  acceptScheduledWhenPaused: r.acceptScheduledWhenPaused,
});

/** Logo and cover variants with CDN URLs (null when not set). */
const images = (p: RestaurantProfile, url: PublicUrl) => ({
  logo: imageOf(p.logo, url),
  cover: imageOf(p.cover, url),
});

/** GET /merchant/restaurants/:id: the full profile for the merchant app. */
export function merchantRestaurantView(
  p: RestaurantProfile,
  access: RestaurantAccess,
  url: PublicUrl,
) {
  const r = p.restaurant;
  return {
    ...publicFields(r),
    ...images(p, url),
    merchantId: r.merchantId,
    status: r.status,
    lastOrderMinutes: r.lastOrderMinutes,
    pausedUntil: iso(r.pausedUntil),
    pauseReason: r.pauseReason,
    cuisines: p.cuisines,
    rating: p.rating,
    openingHours: weeklyHoursView(p.weekly),
    specialHours: p.specialHours.map(specialHoursView),
    computedStatus: statusView(p.status),
    roles: access.roles,
    permissions: permissionsForRoles(access.roles),
  };
}

/** GET /restaurants/:slug: public, cacheable for a few seconds. */
export function publicRestaurantView(p: RestaurantProfile, url: PublicUrl) {
  return {
    ...publicFields(p.restaurant),
    ...images(p, url),
    cuisines: p.cuisines,
    rating: p.rating,
    openingHours: weeklyHoursView(p.weekly),
    specialHours: p.specialHours.map(specialHoursView),
    status: statusView(p.status),
  };
}

/** Pause/resume/prep-time responses. */
export const restaurantStateView = (r: Restaurant) => ({
  id: r.id,
  status: r.status,
  pausedUntil: iso(r.pausedUntil),
  pauseReason: r.pauseReason,
  prepMinutes: r.currentPrepMinutes,
});
