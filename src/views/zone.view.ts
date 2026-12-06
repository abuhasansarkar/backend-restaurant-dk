import type { Zone, ZonePricing } from '../services/zone.service.js';

export const zoneView = (z: Zone) => ({
  id: z.id,
  name: z.name,
  kind: z.kind,
  radiusM: z.radiusM,
  /** GeoJSON MultiPolygon, [lng, lat], 6 decimals (~0.1 m). Radius zones: the 64-point circle. */
  geojson: JSON.parse(z.geojson) as unknown,
  areaKm2: Number(z.areaKm2),
  vertices: Number(z.vertices),
  deliveryFeeOre: z.deliveryFeeOre,
  minOrderOre: z.minOrderOre,
  extraMinutes: z.extraMinutes,
  priority: z.priority,
  active: z.active,
  needsReview: z.needsReview,
  createdAt: z.createdAt,
  updatedAt: z.updatedAt,
});

const pricingView = (z: ZonePricing) => ({
  id: z.id,
  name: z.name,
  deliveryFeeOre: z.deliveryFeeOre,
  minOrderOre: z.minOrderOre,
  extraMinutes: z.extraMinutes,
  priority: z.priority,
});

export const testPointView = (r: {
  match: (ZonePricing & { active: boolean }) | null;
  covering: (ZonePricing & { active: boolean })[];
}) => ({
  delivers: r.match !== null,
  match: r.match && pricingView(r.match),
  covering: r.covering.map((z) => ({ ...pricingView(z), active: z.active })),
});

export const deliveryQuoteView = (r: { deliveryEnabled: boolean; zone: ZonePricing | null }) => ({
  delivers: r.zone !== null,
  deliveryFeeOre: r.zone?.deliveryFeeOre ?? null,
  minOrderOre: r.zone?.minOrderOre ?? null,
  extraMinutes: r.zone?.extraMinutes ?? null,
  zoneName: r.zone?.name ?? null,
  reason: r.zone ? null : r.deliveryEnabled ? 'OUT_OF_AREA' : 'DELIVERY_DISABLED',
});
