import { describe, expect, it } from 'vitest';
import { redactUrl } from '../../src/middlewares/httpLogger.js';
import {
  createZoneBody,
  deliveryQuoteQuery,
  updateZoneBody,
  zoneGeometry,
} from '../../src/validators/zone.validators.js';

const ring = [
  [12.55, 55.67],
  [12.58, 55.67],
  [12.58, 55.69],
  [12.55, 55.69],
  [12.55, 55.67],
];

describe('zone GeoJSON validation', () => {
  it('accepts a Polygon, a MultiPolygon and a Feature wrapper', () => {
    expect(zoneGeometry.safeParse({ type: 'Polygon', coordinates: [ring] }).success).toBe(true);
    expect(zoneGeometry.safeParse({ type: 'MultiPolygon', coordinates: [[ring]] }).success).toBe(
      true,
    );
    const feature = zoneGeometry.parse({
      type: 'Feature',
      properties: { name: 'drawn' },
      geometry: { type: 'Polygon', coordinates: [ring] },
    });
    expect(feature).toEqual({ type: 'Polygon', coordinates: [ring] });
  });

  it('drops foreign members (crs, bbox, properties) before PostGIS sees the shape', () => {
    const parsed = zoneGeometry.parse({
      type: 'Polygon',
      coordinates: [ring],
      crs: { type: 'name', properties: { name: 'EPSG:3857' } },
      bbox: [0, 0, 1, 1],
    });
    expect(Object.keys(parsed).sort()).toEqual(['coordinates', 'type']);
  });

  it('allows an altitude but needs [lng, lat] inside Denmark', () => {
    const withAltitude = ring.map(([lng, lat]) => [lng!, lat!, 12]);
    expect(zoneGeometry.safeParse({ type: 'Polygon', coordinates: [withAltitude] }).success).toBe(
      true,
    );
    const swapped = ring.map(([lng, lat]) => [lat, lng]);
    const res = zoneGeometry.safeParse({ type: 'Polygon', coordinates: [swapped] });
    expect(res.success).toBe(false);
    expect(JSON.stringify(res.error?.issues)).toContain('[lng, lat]');
    // Over the water just off the coast is fine (margin around the land bounds).
    const offshore = ring.map(([lng, lat]) => [lng! - 4.8, lat!]); // ~7.75°E, west of Jutland
    expect(zoneGeometry.safeParse({ type: 'Polygon', coordinates: [offshore] }).success).toBe(true);
  });

  it('refuses open, short and non-polygon shapes', () => {
    const open = zoneGeometry.safeParse({ type: 'Polygon', coordinates: [ring.slice(0, 4)] });
    expect(open.success).toBe(false);
    expect(JSON.stringify(open.error?.issues)).toContain('closed');
    const short = [ring[0], ring[1], ring[0]];
    expect(zoneGeometry.safeParse({ type: 'Polygon', coordinates: [short] }).success).toBe(false);
    expect(zoneGeometry.safeParse({ type: 'Polygon', coordinates: [] }).success).toBe(false);
    expect(zoneGeometry.safeParse({ type: 'Point', coordinates: [12.5, 55.6] }).success).toBe(
      false,
    );
    expect(
      zoneGeometry.safeParse({ type: 'Polygon', coordinates: [ring.map(() => [NaN, 55])] }).success,
    ).toBe(false);
  });

  it('refuses more than 5,000 positions', () => {
    const many = Array.from({ length: 5001 }, (_, i) => [12.5 + i * 1e-6, 55.6 + (i % 2) * 1e-3]);
    many.push(many[0]!);
    const res = zoneGeometry.safeParse({ type: 'Polygon', coordinates: [many] });
    expect(res.success).toBe(false);
    expect(JSON.stringify(res.error?.issues)).toContain('5000');
  });
});

describe('zone bodies', () => {
  it('create: kind decides the geometry field; defaults applied', () => {
    const radius = createZoneBody.parse({
      kind: 'radius',
      name: ' Inner ',
      radiusM: 3000,
      deliveryFeeOre: 2900,
    });
    expect(radius).toEqual({
      kind: 'radius',
      name: 'Inner',
      radiusM: 3000,
      deliveryFeeOre: 2900,
      minOrderOre: 0,
      extraMinutes: 0,
      active: true,
    });
    expect(
      createZoneBody.safeParse({
        kind: 'radius',
        name: 'x',
        geojson: { type: 'Polygon', coordinates: [ring] },
        deliveryFeeOre: 0,
      }).success,
    ).toBe(false);
    expect(
      createZoneBody.safeParse({ kind: 'radius', name: 'x', radiusM: 299, deliveryFeeOre: 0 })
        .success,
    ).toBe(false);
    expect(
      createZoneBody.safeParse({ kind: 'radius', name: 'x', radiusM: 1000, deliveryFeeOre: 20001 })
        .success,
    ).toBe(false);
    expect(
      createZoneBody.safeParse({ kind: 'radius', name: 'x', radiusM: 1000, deliveryFeeOre: 9.5 })
        .success,
    ).toBe(false);
  });

  it('update: something to change, never radius and shape together', () => {
    expect(updateZoneBody.safeParse({}).success).toBe(false);
    expect(updateZoneBody.safeParse({ priority: 2 }).success).toBe(true);
    expect(
      updateZoneBody.safeParse({ radiusM: 1000, geojson: { type: 'Polygon', coordinates: [ring] } })
        .success,
    ).toBe(false);
    expect(updateZoneBody.safeParse({ kind: 'polygon' }).success).toBe(false);
  });

  it('public quote coordinates are coerced and bounded to Denmark', () => {
    expect(deliveryQuoteQuery.parse({ lat: '55.67', lng: '12.56' })).toEqual({
      lat: 55.67,
      lng: 12.56,
    });
    expect(deliveryQuoteQuery.safeParse({ lat: '48.8', lng: '2.3' }).success).toBe(false);
  });
});

describe('delivery quote logging', () => {
  it('never logs the customer position', () => {
    expect(redactUrl('/api/v1/restaurants/demo-pizzeria/delivery?lat=55.6&lng=12.5')).toBe(
      '/api/v1/restaurants/demo-pizzeria/delivery?[redacted]',
    );
    expect(redactUrl('/api/v1/restaurants/demo-pizzeria/menu?lang=en')).toBe(
      '/api/v1/restaurants/demo-pizzeria/menu?lang=en',
    );
  });
});
