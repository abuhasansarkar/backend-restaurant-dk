import { and, asc, eq, gt, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { PLATFORM_IMAGE_SLOT_NAMES, PLATFORM_IMAGE_SLOTS } from '../config/media.js';
import type { PlatformImageSlot } from '../config/media.js';
import { banners, serviceAreas, type Banner, type ServiceArea } from '../models/admin.js';
import { cuisines, restaurantCuisines } from '../models/hours.js';
import type { Media, MediaAttachmentType } from '../models/media.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors, getPgErrorCode } from '../utils/errors.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import { attachedMedia, attachedMediaId, attachMedia, detachMedia } from './media.service.js';

/*
 * Platform catalog (F21): cuisine tags, discovery banners, the apps' own images and service areas
 * (where the marketplace is open). Super admins only; every change is audited.
 */

export const CatalogErrors = {
  cuisineExists: (code: string) =>
    new AppError('CUISINE_EXISTS', 409, 'A cuisine with this code exists', {
      cuisine: code,
    }),
  cuisineInUse: (code: string, restaurants: number) =>
    new AppError('CUISINE_IN_USE', 409, 'Restaurants still use this cuisine', {
      cuisine: code,
      restaurants,
    }),
  areaExists: (name: string) =>
    new AppError('SERVICE_AREA_EXISTS', 409, 'A service area with this name exists', { name }),
  postcodeTaken: (postcodes: { postcode: string; area: string }[]) =>
    new AppError('POSTCODE_IN_OTHER_AREA', 409, 'Postcodes belong to another active area', {
      postcodes,
    }),
};

const isUniqueViolation = (err: unknown) => getPgErrorCode(err) === '23505';

export interface CuisineBody {
  nameDa: string;
  nameEn: string;
  sort?: number | undefined;
  imageMediaId?: string | null | undefined;
}

export type BannerWithImage = Banner & { image: Media | null };

export interface BannerBody {
  titleDa: string;
  titleEn?: string | null | undefined;
  imageMediaId?: string | undefined;
  imageUrl?: string | undefined;
  linkUrl?: string | null | undefined;
  startsAt: string;
  endsAt?: string | null | undefined;
  cities?: string[] | undefined;
  active?: boolean | undefined;
  sort?: number | undefined;
}

export interface AreaBody {
  name: string;
  postcodes: string[];
  active?: boolean | undefined;
}

/** Sets (null: removes) the platform image of something. */
const setImage = (tx: DbOrTx, type: MediaAttachmentType, entityId: string, id: string | null) =>
  id === null
    ? detachMedia(tx, type, entityId)
    : attachMedia(tx, { mediaId: id, restaurantId: null, type, entityId });

async function withImages(db: DbOrTx, rows: Banner[]): Promise<BannerWithImage[]> {
  const images = await attachedMedia(
    db,
    'banner',
    rows.map((b) => b.id),
  );
  return rows.map((b) => ({ ...b, image: images.get(b.id) ?? null }));
}

/** Every fixed place in the apps with the image chosen for it, if any. */
export async function platformImages(db: Db) {
  const images = await attachedMedia(db, 'platform_slot', Object.values(PLATFORM_IMAGE_SLOTS));
  return PLATFORM_IMAGE_SLOT_NAMES.map((slot) => ({
    slot,
    image: images.get(PLATFORM_IMAGE_SLOTS[slot]) ?? null,
  }));
}

/** Banners a customer sees now (in a city, or everywhere). */
export async function activeBanners(db: Db, city: string | undefined, now = new Date()) {
  const where = [
    eq(banners.active, true),
    lte(banners.startsAt, now),
    or(isNull(banners.endsAt), gt(banners.endsAt, now)),
  ];
  if (city) {
    where.push(
      or(
        sql`cardinality(${banners.cities}) = 0`,
        sql`lower(${city}) = any(select lower(c) from unnest(${banners.cities}) c)`,
      )!,
    );
  } else {
    where.push(sql`cardinality(${banners.cities}) = 0`);
  }
  const rows = await db
    .select()
    .from(banners)
    .where(and(...where))
    .orderBy(asc(banners.sort), asc(banners.startsAt));
  return (await withImages(db, rows)).filter((b) => b.image || b.imageUrl);
}

/**
 * Is the marketplace open at a postcode? With no active service area at all, everywhere is open
 * (development, before the first city launches).
 */
export async function serviceAreaFor(db: Db, postcode: string) {
  const active = await db
    .select({ name: serviceAreas.name, postcodes: serviceAreas.postcodes })
    .from(serviceAreas)
    .where(eq(serviceAreas.active, true));
  if (!active.length) return { available: true, area: null, configured: false };
  const area = active.find((a) => a.postcodes.includes(postcode));
  return { available: area !== undefined, area: area?.name ?? null, configured: true };
}

/** A cuisine as the admin list shows it (without its internal id). */
async function cuisineOut(tx: DbOrTx, { id, ...row }: typeof cuisines.$inferSelect) {
  return { ...row, image: (await attachedMedia(tx, 'cuisine', [id])).get(id) ?? null };
}

const normalizePostcodes = (codes: string[]) => [...new Set(codes.map((c) => c.trim()))].sort();

export function createAdminCatalogService({ db }: { db: Db }) {
  async function assertPostcodesFree(postcodes: string[], exceptId: string | null) {
    const others = await db
      .select({ name: serviceAreas.name, postcodes: serviceAreas.postcodes })
      .from(serviceAreas)
      .where(
        and(eq(serviceAreas.active, true), exceptId ? ne(serviceAreas.id, exceptId) : undefined),
      );
    const taken = postcodes.flatMap((postcode) =>
      others.filter((a) => a.postcodes.includes(postcode)).map((a) => ({ postcode, area: a.name })),
    );
    if (taken.length) throw CatalogErrors.postcodeTaken(taken);
  }

  return {
    // ---------- cuisines ----------

    async cuisines() {
      const rows = await db
        .select({
          id: cuisines.id,
          code: cuisines.code,
          nameDa: cuisines.nameDa,
          nameEn: cuisines.nameEn,
          sort: cuisines.sort,
          restaurants: sql<number>`(select count(*) from ${restaurantCuisines} rc where rc.cuisine_code = ${cuisines.code})::int`,
        })
        .from(cuisines)
        .orderBy(asc(cuisines.sort), asc(cuisines.code));
      const images = await attachedMedia(
        db,
        'cuisine',
        rows.map((r) => r.id),
      );
      return rows.map(({ id, ...r }) => ({
        ...r,
        restaurants: Number(r.restaurants),
        image: images.get(id) ?? null,
      }));
    },

    async createCuisine(body: CuisineBody & { code: string }, ctx: AuditContext) {
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(cuisines)
            .values({
              code: body.code,
              nameDa: body.nameDa,
              nameEn: body.nameEn,
              sort: body.sort ?? 0,
            })
            .returning();
          if (body.imageMediaId) await setImage(tx, 'cuisine', row!.id, body.imageMediaId);
          await recordAudit(tx, ctx, {
            action: 'admin.cuisine_created',
            entity: 'cuisine',
            entityId: body.code,
            after: { ...row!, imageMediaId: body.imageMediaId ?? null },
          });
          return cuisineOut(tx, row!);
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw CatalogErrors.cuisineExists(body.code);
        throw err;
      }
    },

    async updateCuisine(code: string, body: Partial<CuisineBody>, ctx: AuditContext) {
      return db.transaction(async (tx) => {
        const [before] = await tx.select().from(cuisines).where(eq(cuisines.code, code)).limit(1);
        if (!before) throw Errors.notFound('Cuisine');
        const imageBefore = await attachedMediaId(tx, 'cuisine', before.id);
        const [row] = await tx
          .update(cuisines)
          .set({
            nameDa: body.nameDa ?? before.nameDa,
            nameEn: body.nameEn ?? before.nameEn,
            sort: body.sort ?? before.sort,
          })
          .where(eq(cuisines.code, code))
          .returning();
        if (body.imageMediaId !== undefined) {
          await setImage(tx, 'cuisine', before.id, body.imageMediaId);
        }
        await recordAudit(tx, ctx, {
          action: 'admin.cuisine_updated',
          entity: 'cuisine',
          entityId: code,
          before: { ...before, imageMediaId: imageBefore },
          after: { ...row!, imageMediaId: await attachedMediaId(tx, 'cuisine', before.id) },
        });
        return cuisineOut(tx, row!);
      });
    },

    async deleteCuisine(code: string, ctx: AuditContext) {
      await db.transaction(async (tx) => {
        const [before] = await tx.select().from(cuisines).where(eq(cuisines.code, code)).limit(1);
        if (!before) throw Errors.notFound('Cuisine');
        const [used] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(restaurantCuisines)
          .where(eq(restaurantCuisines.cuisineCode, code));
        if (Number(used?.n ?? 0) > 0) throw CatalogErrors.cuisineInUse(code, Number(used!.n));
        await setImage(tx, 'cuisine', before.id, null);
        await tx.delete(cuisines).where(eq(cuisines.code, code));
        await recordAudit(tx, ctx, {
          action: 'admin.cuisine_deleted',
          entity: 'cuisine',
          entityId: code,
          before,
        });
      });
    },

    // ---------- banners ----------

    banners: async () =>
      withImages(
        db,
        await db.select().from(banners).orderBy(asc(banners.sort), asc(banners.startsAt)),
      ),

    async createBanner(body: BannerBody, ctx: AuditContext) {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(banners)
          .values({
            titleDa: body.titleDa,
            titleEn: body.titleEn ?? null,
            imageUrl: body.imageUrl ?? null,
            linkUrl: body.linkUrl ?? null,
            startsAt: new Date(body.startsAt),
            endsAt: body.endsAt ? new Date(body.endsAt) : null,
            cities: body.cities ?? [],
            active: body.active ?? true,
            sort: body.sort ?? 0,
          })
          .returning();
        if (body.imageMediaId) await setImage(tx, 'banner', row!.id, body.imageMediaId);
        await recordAudit(tx, ctx, {
          action: 'admin.banner_created',
          entity: 'banner',
          entityId: row!.id,
          after: {
            titleDa: row!.titleDa,
            startsAt: row!.startsAt,
            cities: row!.cities,
            imageMediaId: body.imageMediaId ?? null,
          },
        });
        return (await withImages(tx, [row!]))[0]!;
      });
    },

    async updateBanner(id: string, body: Partial<BannerBody>, ctx: AuditContext) {
      return db.transaction(async (tx) => {
        const [before] = await tx.select().from(banners).where(eq(banners.id, id)).limit(1);
        if (!before) throw Errors.notFound('Banner');
        const patch: Partial<Banner> = {};
        if (body.titleDa !== undefined) patch.titleDa = body.titleDa;
        if (body.titleEn !== undefined) patch.titleEn = body.titleEn;
        // An uploaded image and an external one replace each other.
        if (body.imageMediaId !== undefined) patch.imageUrl = null;
        else if (body.imageUrl !== undefined) patch.imageUrl = body.imageUrl;
        if (body.linkUrl !== undefined) patch.linkUrl = body.linkUrl;
        if (body.startsAt !== undefined) patch.startsAt = new Date(body.startsAt);
        if (body.endsAt !== undefined) patch.endsAt = body.endsAt ? new Date(body.endsAt) : null;
        if (body.cities !== undefined) patch.cities = body.cities;
        if (body.active !== undefined) patch.active = body.active;
        if (body.sort !== undefined) patch.sort = body.sort;
        const startsAt = patch.startsAt ?? before.startsAt;
        const endsAt = patch.endsAt === undefined ? before.endsAt : patch.endsAt;
        if (endsAt && endsAt <= startsAt) {
          throw Errors.badRequest('`endsAt` must be after `startsAt`', {
            errors: [{ path: ['endsAt'], message: 'Must be after startsAt' }],
          });
        }
        const imageBefore = await attachedMediaId(tx, 'banner', id);
        const [row] = await tx
          .update(banners)
          .set({ ...patch, updatedAt: new Date() })
          .where(eq(banners.id, id))
          .returning();
        if (body.imageMediaId !== undefined || body.imageUrl !== undefined) {
          await setImage(tx, 'banner', id, body.imageMediaId ?? null);
        }
        await recordAudit(tx, ctx, {
          action: 'admin.banner_updated',
          entity: 'banner',
          entityId: id,
          before: { ...before, imageMediaId: imageBefore },
          after: { ...row!, imageMediaId: await attachedMediaId(tx, 'banner', id) },
        });
        return (await withImages(tx, [row!]))[0]!;
      });
    },

    async deleteBanner(id: string, ctx: AuditContext) {
      await db.transaction(async (tx) => {
        const [before] = await tx.delete(banners).where(eq(banners.id, id)).returning();
        if (!before) throw Errors.notFound('Banner');
        await setImage(tx, 'banner', id, null);
        await recordAudit(tx, ctx, {
          action: 'admin.banner_deleted',
          entity: 'banner',
          entityId: id,
          before: { titleDa: before.titleDa },
        });
      });
    },

    // ---------- app images ----------

    platformImages: () => platformImages(db),

    /** Chooses the image of a fixed place in the apps, or (null) its built-in look. */
    async setPlatformImage(slot: PlatformImageSlot, mediaId: string | null, ctx: AuditContext) {
      const slotId = PLATFORM_IMAGE_SLOTS[slot];
      await db.transaction(async (tx) => {
        const before = await attachedMediaId(tx, 'platform_slot', slotId);
        if (before === mediaId) return;
        await setImage(tx, 'platform_slot', slotId, mediaId);
        await recordAudit(tx, ctx, {
          action: 'admin.platform_image_changed',
          entity: 'platform_image',
          entityId: slot,
          before: { imageMediaId: before },
          after: { imageMediaId: mediaId },
        });
      });
      return platformImages(db);
    },

    // ---------- service areas ----------

    serviceAreas: () => db.select().from(serviceAreas).orderBy(asc(serviceAreas.name)),

    async createArea(body: AreaBody, ctx: AuditContext) {
      const postcodes = normalizePostcodes(body.postcodes);
      if (body.active ?? true) await assertPostcodesFree(postcodes, null);
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(serviceAreas)
            .values({ name: body.name, postcodes, active: body.active ?? true })
            .returning();
          await recordAudit(tx, ctx, {
            action: 'admin.service_area_created',
            entity: 'service_area',
            entityId: row!.id,
            after: { name: row!.name, postcodes, active: row!.active },
          });
          return row!;
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw CatalogErrors.areaExists(body.name);
        throw err;
      }
    },

    async updateArea(id: string, body: Partial<AreaBody>, ctx: AuditContext) {
      const [before] = await db.select().from(serviceAreas).where(eq(serviceAreas.id, id)).limit(1);
      if (!before) throw Errors.notFound('Service area');
      const patch: Partial<ServiceArea> = {};
      if (body.name !== undefined) patch.name = body.name;
      if (body.postcodes !== undefined) patch.postcodes = normalizePostcodes(body.postcodes);
      if (body.active !== undefined) patch.active = body.active;
      if (patch.active ?? before.active) {
        await assertPostcodesFree(patch.postcodes ?? before.postcodes, id);
      }
      try {
        return await db.transaction(async (tx) => {
          const [row] = await tx
            .update(serviceAreas)
            .set({ ...patch, updatedAt: new Date() })
            .where(eq(serviceAreas.id, id))
            .returning();
          await recordAudit(tx, ctx, {
            action: 'admin.service_area_updated',
            entity: 'service_area',
            entityId: id,
            before: { name: before.name, postcodes: before.postcodes, active: before.active },
            after: { name: row!.name, postcodes: row!.postcodes, active: row!.active },
          });
          return row!;
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw CatalogErrors.areaExists(body.name ?? before.name);
        throw err;
      }
    },

    async deleteArea(id: string, ctx: AuditContext) {
      await db.transaction(async (tx) => {
        const [before] = await tx.delete(serviceAreas).where(eq(serviceAreas.id, id)).returning();
        if (!before) throw Errors.notFound('Service area');
        await recordAudit(tx, ctx, {
          action: 'admin.service_area_deleted',
          entity: 'service_area',
          entityId: id,
          before: { name: before.name, postcodes: before.postcodes },
        });
      });
    },
  };
}

export type AdminCatalogService = ReturnType<typeof createAdminCatalogService>;
