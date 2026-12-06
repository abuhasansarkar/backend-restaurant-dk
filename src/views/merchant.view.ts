import { permissionsForRoles } from '../config/permissions.js';
import type { Restaurant } from '../models/merchants.js';
import type { MerchantAccess, RestaurantAccess } from '../services/access.service.js';

const restaurantSummary = (r: RestaurantAccess) => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  status: r.status,
  roles: r.roles,
  /** Lets the frontend show only what the user may do; the API still checks every request. */
  permissions: permissionsForRoles(r.roles),
});

export function merchantMeView(access: MerchantAccess) {
  return {
    merchant: { id: access.merchantId, name: access.merchantName, status: access.merchantStatus },
    membershipId: access.membershipId,
    isOwner: access.isOwner,
    restaurants: access.restaurants.map(restaurantSummary),
  };
}

/** Compact form for /me/session. */
export function membershipSummary(access: MerchantAccess | null) {
  if (!access) return [];
  return [
    {
      merchantId: access.merchantId,
      merchantName: access.merchantName,
      merchantStatus: access.merchantStatus,
      isOwner: access.isOwner,
      restaurants: access.restaurants.map((r) => ({ id: r.id, name: r.name, roles: r.roles })),
    },
  ];
}

export type MembershipSummary = ReturnType<typeof membershipSummary>;

export function restaurantView(restaurant: Restaurant, access: RestaurantAccess) {
  return {
    id: restaurant.id,
    merchantId: restaurant.merchantId,
    name: restaurant.name,
    slug: restaurant.slug,
    status: restaurant.status,
    roles: access.roles,
    permissions: permissionsForRoles(access.roles),
  };
}
