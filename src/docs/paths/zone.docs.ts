import { z } from 'zod';
import type { MerchantRouteId } from '../../routes/merchant/merchant-route-table.js';
import * as zv from '../../validators/zone.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, restaurantParams, route, tenantErrors } from './merchant.docs.js';

// ---------- Schemas (F10) ----------

const pricing = {
  id: z.uuid(),
  name: z.string(),
  deliveryFeeOre: z.number().int(),
  minOrderOre: z.number().int(),
  extraMinutes: z.number().int(),
  priority: z.number().int().openapi({ description: 'Overlaps: the lowest number wins' }),
};

const ZoneSchema = registry.register(
  'DeliveryZone',
  z.object({
    ...pricing,
    kind: z.enum(['polygon', 'radius']),
    radiusM: z.number().int().nullable(),
    geojson: z
      .object({ type: z.literal('MultiPolygon'), coordinates: z.array(z.unknown()) })
      .openapi({
        description:
          'GeoJSON MultiPolygon, [lng, lat], 6 decimals. Radius zones: a 64-point circle around the pin.',
      }),
    areaKm2: z.number(),
    vertices: z.number().int(),
    active: z.boolean(),
    needsReview: z.boolean().openapi({
      description: 'Polygon zone kept after the restaurant moved: check it and redraw or save it',
    }),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  }),
);

const TestPointSchema = registry.register(
  'DeliveryZoneTestPoint',
  z.object({
    delivers: z.boolean(),
    match: z.object(pricing).nullable().openapi({ description: 'The active zone that applies' }),
    covering: z.array(z.object({ ...pricing, active: z.boolean() })),
  }),
);

const QuoteSchema = registry.register(
  'DeliveryQuote',
  z.object({
    delivers: z.boolean(),
    deliveryFeeOre: z.number().int().nullable(),
    minOrderOre: z.number().int().nullable(),
    extraMinutes: z.number().int().nullable(),
    zoneName: z.string().nullable(),
    reason: z.enum(['OUT_OF_AREA', 'DELIVERY_DISABLED']).nullable(),
  }),
);

// ---------- Paths ----------

const notFound = { 404: problemResponse('NOT_FOUND') };
const withZone = restaurantParams.extend({ zoneId: z.uuid() });
const zoneOk = (status: number, description: string) => ({
  [status]: { description, ...json(ZoneSchema) },
});
const geometryErrors = {
  400: problemResponse('VALIDATION_FAILED, ZONE_GEOMETRY_INVALID, ZONE_TOO_LARGE, ZONE_TOO_FAR'),
};

function path(
  id: MerchantRouteId,
  summary: string,
  request: Record<string, unknown>,
  ok: Record<number, unknown>,
  errors: Record<number, unknown> = {},
  description?: string,
) {
  registry.registerPath({
    ...route(id),
    summary,
    ...(description ? { description } : {}),
    request,
    responses: { ...ok, ...errors, ...notFound, ...tenantErrors },
  } as Parameters<typeof registry.registerPath>[0]);
}

path(
  'zone.list',
  'Delivery zones of the restaurant, by priority',
  { params: restaurantParams },
  { 200: { description: 'Zones', ...json(z.object({ items: z.array(ZoneSchema) })) } },
);
path(
  'zone.create',
  'Create a radius or polygon delivery zone',
  { params: restaurantParams, body: json(zv.createZoneBody) },
  zoneOk(201, 'Created'),
  { ...geometryErrors, 409: problemResponse('LOCATION_REQUIRED, ZONE_LIMIT_REACHED') },
  'Radius: 300–15,000 m around the restaurant pin. Polygon: GeoJSON Polygon or MultiPolygon (also ' +
    'inside a Feature), [lng, lat], closed rings, inside Denmark, ≤ 5,000 positions. Shapes that are ' +
    'not valid (e.g. self-intersecting) are refused with the reason, never repaired. Stored ' +
    'polygons are simplified to ≤ 500 vertices, ≤ 1,500 km², within 20 km of the restaurant.',
);
path(
  'zone.testPoint',
  'Which zone applies to an address (lat/lng)',
  { params: restaurantParams, body: json(zv.testPointBody) },
  { 200: { description: 'Result', ...json(TestPointSchema) } },
);
path(
  'zone.update',
  'Update price, name, priority or shape (the kind cannot change)',
  { params: withZone, body: json(zv.updateZoneBody) },
  zoneOk(200, 'Updated'),
  {
    400: problemResponse(
      'VALIDATION_FAILED, ZONE_KIND_MISMATCH, ZONE_GEOMETRY_INVALID, ZONE_TOO_LARGE, ZONE_TOO_FAR',
    ),
  },
  'A new shape clears `needsReview`.',
);
path(
  'zone.delete',
  'Delete a zone',
  { params: withZone },
  { 204: { description: 'Deleted' } },
  { 409: problemResponse('NO_DELIVERY_ZONE_OR_PICKUP') },
);
path('zone.activate', 'Switch a zone on', { params: withZone }, zoneOk(200, 'Zone'));
path(
  'zone.deactivate',
  'Switch a zone off (e.g. the outer zone at rush hour)',
  { params: withZone },
  zoneOk(200, 'Zone'),
  { 409: problemResponse('NO_DELIVERY_ZONE_OR_PICKUP') },
  'A live, delivery-only restaurant cannot switch off its last active zone.',
);

registry.registerPath({
  method: 'get',
  path: '/api/v1/restaurants/{slug}/delivery',
  tags: ['Public'],
  summary: 'Does the restaurant deliver to this point, and at what fee and minimum order?',
  description:
    'Cache-Control: public, max-age=60. Live and paused restaurants only. The query is not logged.',
  request: { params: z.object({ slug: z.string() }), query: zv.deliveryQuoteQuery },
  responses: { 200: { description: 'Quote', ...json(QuoteSchema) }, ...notFound },
});
