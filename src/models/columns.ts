import { customType, timestamp, uuid } from 'drizzle-orm/pg-core';
import { v7 as uuidv7 } from 'uuid';

/** Case-insensitive text (requires the citext extension, enabled in migration 0000). */
export const citext = customType<{ data: string }>({
  dataType: () => 'citext',
});

/** UUIDv7 primary key: time-ordered, so indexes stay compact and ids sort by creation. */
export const idColumn = () =>
  uuid('id')
    .primaryKey()
    .$defaultFn(() => uuidv7());

export const createdAt = () =>
  timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

export interface GeoPoint {
  lat: number;
  lng: number;
}

/** Decodes a PostGIS EWKB point (hex), as returned for geography/geometry columns. */
function parseEwkbPoint(hex: string): GeoPoint {
  const buf = Buffer.from(hex, 'hex');
  const le = buf[0] === 1;
  const type = le ? buf.readUInt32LE(1) : buf.readUInt32BE(1);
  const offset = type & 0x20000000 ? 9 : 5; // skip the SRID if present
  const x = le ? buf.readDoubleLE(offset) : buf.readDoubleBE(offset);
  const y = le ? buf.readDoubleLE(offset + 8) : buf.readDoubleBE(offset + 8);
  return { lng: x, lat: y };
}

/** PostGIS geography(Point, 4326): distances in metres, used for restaurant and address pins. */
export const geographyPoint = customType<{ data: GeoPoint; driverData: string }>({
  dataType: () => 'geography(Point,4326)',
  toDriver: (p) => `SRID=4326;POINT(${p.lng} ${p.lat})`,
  fromDriver: (value) => parseEwkbPoint(value),
});
