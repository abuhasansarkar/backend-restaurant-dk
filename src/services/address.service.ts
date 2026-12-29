import { createHash } from 'node:crypto';
import { and, eq, notInArray, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import {
  ADDRESS_CACHE_TTL_S,
  POSTCODE_AREA_CACHE_TTL_S,
  AUTOCOMPLETE_MAX_RESULTS,
  AUTOCOMPLETE_MIN_CHARS,
  GPS_ACCURACY_LIMIT_M,
  POSTCODE_SYNC_INTERVAL_MS,
  REVERSE_MAX_DISTANCE_M,
} from '../config/address.js';
import type { Db } from '../config/db.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { logger } from '../config/logger.js';
import {
  AddressProviderUnavailableError,
  UnconfiguredAddressProvider,
  type AddressProvider,
  type AddressSuggestion,
  type DkAddress,
  type PostcodeArea,
} from '../integrations/address/address-provider.js';
import { postcodes } from '../models/addresses.js';
import type { GeoPoint } from '../models/columns.js';
import { postcodeQuery, sanitizeAddressQuery } from '../utils/address.js';
import { AppError } from '../utils/errors.js';
import { distanceMeters } from '../utils/geo.js';

export const AddressErrors = {
  unavailable: () =>
    new AppError('ADDRESS_SERVICE_UNAVAILABLE', 503, 'Address lookup is temporarily unavailable'),
  notFound: () => new AppError('ADDRESS_NOT_FOUND', 404, 'No address found'),
  queryTooShort: () =>
    new AppError('QUERY_TOO_SHORT', 400, `Type at least ${AUTOCOMPLETE_MIN_CHARS} characters`),
  postcodeNotFound: () => new AppError('POSTCODE_NOT_FOUND', 404, 'Unknown postcode'),
};

/** Provider call: an outage becomes 503 ADDRESS_SERVICE_UNAVAILABLE. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AddressProviderUnavailableError) {
      logger.warn({ err: err.message }, 'Address provider unavailable');
      throw AddressErrors.unavailable();
    }
    throw err;
  }
}

/** Cache read/write that never fails the request (Redis down = provider every time). */
async function cached<T>(
  redis: Redis,
  key: string,
  load: () => Promise<T | null>,
  ttlS = ADDRESS_CACHE_TTL_S,
): Promise<T | null> {
  try {
    const hit = await redis.get(key);
    if (hit) return JSON.parse(hit) as T;
  } catch (err) {
    logger.warn({ err }, 'Address cache read failed');
  }
  const value = await load();
  if (value !== null) {
    redis.set(key, JSON.stringify(value), 'EX', ttlS).catch((err: unknown) => {
      logger.warn({ err }, 'Address cache write failed');
    });
  }
  return value;
}

const queryKey = (q: string) =>
  createHash('sha256').update(q.toLowerCase()).digest('hex').slice(0, 32);

export function createAddressService({
  db,
  redis,
  provider,
}: {
  db: Db;
  redis: Redis;
  provider: AddressProvider;
}) {
  async function resolve(id: string): Promise<DkAddress> {
    const address = await cached(redis, `addr:id:${id}`, () => guarded(() => provider.resolve(id)));
    if (!address) throw AddressErrors.notFound();
    return address;
  }

  return {
    /** Suggestions for what the customer typed (cached per query and postcode for 24 h). */
    async autocomplete(rawQuery: string, postcode?: string): Promise<AddressSuggestion[]> {
      const q = sanitizeAddressQuery(rawQuery);
      if (q.length < AUTOCOMPLETE_MIN_CHARS) throw AddressErrors.queryTooShort();
      const key = `addr:ac:${postcode ?? '-'}:${queryKey(q)}`;
      return (
        (await cached(redis, key, () =>
          guarded(() => provider.autocomplete(q, { postcode, limit: AUTOCOMPLETE_MAX_RESULTS })),
        )) ?? []
      );
    },

    /**
     * The whole postcode, when that is what the customer typed: they can look at restaurants
     * before giving an address. Only an extra, so a failing lookup leaves the suggestions alone.
     */
    async postcodeArea(rawQuery: string): Promise<PostcodeArea | null> {
      const typed = postcodeQuery(sanitizeAddressQuery(rawQuery));
      if (!typed) return null;
      try {
        const area = await cached(
          redis,
          `addr:area:${typed.code}`,
          () => provider.postcodeArea(typed.code),
          POSTCODE_AREA_CACHE_TTL_S,
        );
        const lower = (s: string) => s.toLocaleLowerCase('da');
        return area && lower(area.city).startsWith(lower(typed.city)) ? area : null;
      } catch (err) {
        logger.warn({ err: (err as Error).message }, 'Postcode area lookup failed');
        return null;
      }
    },

    resolve,

    /**
     * The address at a GPS position: the nearest one within 100 m, else ADDRESS_NOT_FOUND.
     * `confirm` asks the client to let the customer check it (imprecise fix, F09 §9).
     */
    async reverse(point: GeoPoint, accuracyM?: number) {
      // ~1 m grid: nearby taps share the cache entry; the distance is computed per request.
      const key = `addr:rev:${point.lat.toFixed(5)}:${point.lng.toFixed(5)}`;
      const address = await cached(redis, key, () => guarded(() => provider.reverse(point)));
      if (!address) throw AddressErrors.notFound();
      const distance = distanceMeters(point, address.location);
      if (distance > REVERSE_MAX_DISTANCE_M) throw AddressErrors.notFound();
      return {
        address,
        distanceMeters: Math.round(distance),
        confirm: accuracyM !== undefined && accuracyM > GPS_ACCURACY_LIMIT_M,
      };
    },

    async getPostcode(code: string) {
      const [row] = await db.select().from(postcodes).where(eq(postcodes.code, code)).limit(1);
      if (!row) throw AddressErrors.postcodeNotFound();
      return row;
    },
  };
}

export type AddressService = ReturnType<typeof createAddressService>;

/**
 * A provider address can carry a postcode the table does not have yet (new postcode, or the
 * monthly sync has not run): add it from the address, which is register data too.
 */
export async function ensurePostcode(tx: DbOrTx, address: DkAddress): Promise<void> {
  await tx
    .insert(postcodes)
    .values({
      code: address.postcode,
      name: address.city,
      municipalityCode: address.municipalityCode,
    })
    .onConflictDoNothing();
}

/**
 * Refreshes the postcode table from the provider (official list). Postcodes missing from the list
 * become inactive, unless the list looks truncated (fewer than 90 % of the active ones).
 */
export async function syncPostcodes(db: Db, provider: AddressProvider) {
  const list = (await provider.listPostcodes()).filter((p) => /^\d{4}$/.test(p.code));
  if (list.length === 0) return { total: 0, deactivated: 0, skipped: true };
  return db.transaction(async (tx) => {
    const [{ active }] = (await tx
      .select({ active: sql<number>`count(*)::int` })
      .from(postcodes)
      .where(eq(postcodes.active, true))) as [{ active: number }];
    for (let i = 0; i < list.length; i += 500) {
      await tx
        .insert(postcodes)
        .values(list.slice(i, i + 500).map((p) => ({ ...p, active: true })))
        .onConflictDoUpdate({
          target: postcodes.code,
          set: {
            name: sql`excluded.name`,
            municipalityCode: sql`excluded.municipality_code`,
            active: true,
            updatedAt: new Date(),
          },
        });
    }
    if (list.length < active * 0.9) {
      logger.warn(
        { received: list.length, active },
        'Postcode list looks truncated; none deactivated',
      );
      return { total: list.length, deactivated: 0, skipped: false };
    }
    const gone = await tx
      .update(postcodes)
      .set({ active: false, updatedAt: new Date() })
      .where(
        and(
          eq(postcodes.active, true),
          notInArray(
            postcodes.code,
            list.map((p) => p.code),
          ),
        ),
      )
      .returning({ code: postcodes.code });
    return { total: list.length, deactivated: gone.length, skipped: false };
  });
}

const SYNC_STAMP = 'postcodes:last-sync';
const SYNC_LOCK = 'postcodes:sync-lock';

/**
 * Worker housekeeping: syncs postcodes when the table is empty or the last sync is older than
 * POSTCODE_SYNC_INTERVAL_MS. One worker at a time (Redis lock). Skipped without a provider.
 */
export async function maybeSyncPostcodes(db: Db, redis: Redis, provider: AddressProvider) {
  if (provider instanceof UnconfiguredAddressProvider) return null;
  const last = Number((await redis.get(SYNC_STAMP)) ?? 0);
  const [any] = await db.select({ code: postcodes.code }).from(postcodes).limit(1);
  if (any && Date.now() - last < POSTCODE_SYNC_INTERVAL_MS) return null;
  if ((await redis.set(SYNC_LOCK, '1', 'EX', 600, 'NX')) !== 'OK') return null;
  try {
    const result = await syncPostcodes(db, provider);
    if (!result.skipped) await redis.set(SYNC_STAMP, String(Date.now()));
    return result;
  } finally {
    await redis.del(SYNC_LOCK);
  }
}
