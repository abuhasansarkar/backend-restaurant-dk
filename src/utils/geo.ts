import type { GeoPoint } from '../models/columns.js';

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (deg: number) => (deg * Math.PI) / 180;

/** Great-circle distance in metres (haversine); accurate to well under 1 % at Danish distances. */
export function distanceMeters(a: GeoPoint, b: GeoPoint): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Rough bounding box of Denmark incl. Bornholm (not Greenland/Faroe Islands). */
export const DENMARK_BOUNDS = { minLat: 54.5, maxLat: 57.8, minLng: 8.0, maxLng: 15.3 } as const;

export function isInDenmark(p: GeoPoint): boolean {
  const b = DENMARK_BOUNDS;
  return p.lat >= b.minLat && p.lat <= b.maxLat && p.lng >= b.minLng && p.lng <= b.maxLng;
}
