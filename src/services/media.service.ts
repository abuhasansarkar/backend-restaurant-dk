import { and, eq, inArray, isNull, lt, ne } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Db } from '../config/db.js';
import { logger } from '../config/logger.js';
import {
  COMPLAINT_MEDIA_PURPOSE,
  ORIGINAL_RETENTION_MS,
  ORPHAN_AFTER_MS,
  originalKey,
  PRESIGN_EXPIRES_SECONDS,
  UPLOAD_MAX_BYTES,
  type MediaPurpose,
  type UploadContentType,
} from '../config/media.js';
import type { ObjectStorage } from '../integrations/storage/object-storage.js';
import { media, type Media, type MediaAttachmentType } from '../models/media.js';
import type { DbOrTx } from '../repositories/users.repository.js';
import { AppError, Errors } from '../utils/errors.js';
import { enqueueEvent } from './outbox.service.js';

export const MEDIA_EVENTS = { uploaded: 'media.uploaded' } as const;

/** Which upload purpose may be attached where. */
const PURPOSE_OF: Record<MediaAttachmentType, MediaPurpose> = {
  restaurant_logo: 'logo',
  restaurant_cover: 'cover',
  menu_item: 'menu_item',
  combo: 'combo',
  banner: 'banner',
  cuisine: 'cuisine',
  platform_slot: 'platform',
  complaint_photo: 'complaint',
};

/** Whose image it is: a restaurant's, or the platform's (null). */
export interface MediaOwner {
  restaurantId: string | null;
}
const ownedBy = ({ restaurantId }: MediaOwner) =>
  restaurantId === null
    ? // Customers' complaint photos have no restaurant either, but are not the platform's.
      and(isNull(media.restaurantId), ne(media.purpose, COMPLAINT_MEDIA_PURPOSE))
    : eq(media.restaurantId, restaurantId);

/**
 * Attaches a ready image of the same owner to an entity, replacing (detaching) the previous
 * one. Use inside the transaction that changes the entity. Returns the previous media id.
 */
export async function attachMedia(
  tx: DbOrTx,
  input: MediaOwner & { mediaId: string; type: MediaAttachmentType; entityId: string },
): Promise<string | null> {
  const [row] = await tx
    .select()
    .from(media)
    .where(and(eq(media.id, input.mediaId), ownedBy(input)))
    .limit(1)
    .for('update');
  if (!row) throw new AppError('MEDIA_NOT_FOUND', 400, 'Image not found');
  if (row.purpose !== PURPOSE_OF[input.type]) {
    throw new AppError('MEDIA_WRONG_PURPOSE', 400, `This image was uploaded as ${row.purpose}`, {
      expected: PURPOSE_OF[input.type],
    });
  }
  if (row.status !== 'ready') {
    throw new AppError('MEDIA_NOT_READY', 400, 'The image is not processed yet', {
      status: row.status,
    });
  }
  if (row.attachedToType === input.type && row.attachedToId === input.entityId) return null;
  if (row.attachedToId) {
    throw new AppError('MEDIA_IN_USE', 409, 'The image is already used elsewhere');
  }
  const previous = await detachMedia(tx, input.type, input.entityId);
  await tx
    .update(media)
    .set({ attachedToType: input.type, attachedToId: input.entityId, attachedAt: new Date() })
    .where(eq(media.id, row.id));
  return previous;
}

/** The media id attached to an entity now (for audits and no-op checks). */
export async function attachedMediaId(
  db: DbOrTx,
  type: MediaAttachmentType,
  entityId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ id: media.id })
    .from(media)
    .where(and(eq(media.attachedToType, type), eq(media.attachedToId, entityId)))
    .limit(1);
  return row?.id ?? null;
}

/** Detaches the image of an entity (it becomes an orphan and is cleaned up). */
export async function detachMedia(
  tx: DbOrTx,
  type: MediaAttachmentType,
  entityId: string,
): Promise<string | null> {
  const [previous] = await tx
    .update(media)
    .set({ attachedToType: null, attachedToId: null, attachedAt: null })
    .where(and(eq(media.attachedToType, type), eq(media.attachedToId, entityId)))
    .returning({ id: media.id });
  return previous?.id ?? null;
}

/** Ready images attached to entities, by attachment type (for profile/menu views). */
export async function attachedMedia(
  db: DbOrTx,
  type: MediaAttachmentType,
  entityIds: string[],
): Promise<Map<string, Media>> {
  if (entityIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(media)
    .where(
      and(
        eq(media.attachedToType, type),
        inArray(media.attachedToId, entityIds),
        eq(media.status, 'ready'),
      ),
    );
  return new Map(rows.map((r) => [r.attachedToId!, r]));
}

const allKeys = (m: Pick<Media, 'originalKey' | 'variants' | 'originalDeletedAt'>) => [
  ...(m.originalDeletedAt ? [] : [m.originalKey]),
  ...Object.values(m.variants ?? {}).flatMap((v) =>
    [v.webp, v.avif, v.jpeg].filter((f) => f !== undefined).map((f) => f.key),
  ),
];

/** Marks a pending upload as uploaded and starts processing. False: someone else already did. */
export async function startProcessing(
  tx: DbOrTx,
  storage: ObjectStorage,
  row: Media,
): Promise<Media | null> {
  const object = await storage.head(row.originalKey);
  if (!object) throw new AppError('UPLOAD_MISSING', 409, 'Upload the file before completing');
  const [updated] = await tx
    .update(media)
    .set({ status: 'processing', uploadedBytes: object.size })
    .where(and(eq(media.id, row.id), eq(media.status, 'pending')))
    .returning();
  if (!updated) return null;
  await enqueueEvent(tx, {
    aggregate: 'media',
    aggregateId: updated.id,
    eventType: MEDIA_EVENTS.uploaded,
    payload: { mediaId: updated.id, restaurantId: updated.restaurantId },
  });
  return updated;
}

/**
 * Hourly housekeeping (F07 §3, §7): delete uploads not attached within 24 h, and originals of
 * processed images after 7 days. Rows go first, so an image cannot be attached while its files
 * are being deleted; a failed object delete only leaks files (the bucket lifecycle rule is the backstop).
 */
export async function cleanupMedia(
  db: Db,
  storage: ObjectStorage,
  now = new Date(),
): Promise<{ orphans: number; originals: number }> {
  const cutoff = new Date(now.getTime() - ORPHAN_AFTER_MS);
  // Not attached, created more than 24 h ago and not touched since (a detach updates updated_at,
  // so a replaced logo also gets a grace period).
  const candidates = await db
    .select({ id: media.id })
    .from(media)
    .where(
      and(isNull(media.attachedToId), lt(media.createdAt, cutoff), lt(media.updatedAt, cutoff)),
    )
    .orderBy(media.createdAt)
    .limit(500);
  const orphans =
    candidates.length === 0
      ? []
      : await db
          .delete(media)
          .where(
            and(
              inArray(
                media.id,
                candidates.map((c) => c.id),
              ),
              isNull(media.attachedToId), // re-checked: attached in the meantime = kept
            ),
          )
          .returning();
  const orphanKeys = orphans.flatMap(allKeys);
  if (orphanKeys.length > 0) {
    await storage.delete(orphanKeys).catch((err: unknown) => {
      logger.error({ err, count: orphanKeys.length }, 'Deleting orphaned media files failed');
    });
  }

  const expired = await db
    .select({ id: media.id, originalKey: media.originalKey })
    .from(media)
    .where(
      and(
        eq(media.status, 'ready'),
        isNull(media.originalDeletedAt),
        lt(media.processedAt, new Date(now.getTime() - ORIGINAL_RETENTION_MS)),
      ),
    )
    .limit(500);
  if (expired.length > 0) {
    await storage.delete(expired.map((e) => e.originalKey));
    await db
      .update(media)
      .set({ originalDeletedAt: now })
      .where(
        inArray(
          media.id,
          expired.map((e) => e.id),
        ),
      );
  }
  return { orphans: orphans.length, originals: expired.length };
}

export function createMediaService({ db, storage }: { db: Db; storage: ObjectStorage }) {
  async function getFor(owner: MediaOwner, mediaId: string) {
    const [row] = await db
      .select()
      .from(media)
      .where(and(eq(media.id, mediaId), ownedBy(owner)))
      .limit(1);
    if (!row) throw Errors.notFound('Upload');
    return row;
  }

  return {
    /** Step 1: a presigned POST straight to storage (the API never handles the file bytes). */
    async presign(
      owner: MediaOwner,
      userId: string,
      input: { purpose: MediaPurpose; contentType: UploadContentType; size: number },
    ) {
      if (input.size > UPLOAD_MAX_BYTES) {
        throw new AppError('FILE_TOO_LARGE', 400, 'Images can be at most 10 MB', {
          maxBytes: UPLOAD_MAX_BYTES,
        });
      }
      const id = uuidv7();
      const key = originalKey(owner.restaurantId, id);
      const post = await storage.presignPost({
        key,
        contentType: input.contentType,
        maxBytes: UPLOAD_MAX_BYTES,
        expiresSeconds: PRESIGN_EXPIRES_SECONDS,
      });
      const [row] = await db
        .insert(media)
        .values({
          id,
          restaurantId: owner.restaurantId,
          purpose: input.purpose,
          contentType: input.contentType,
          declaredBytes: input.size,
          originalKey: key,
          createdBy: userId,
        })
        .returning();
      return {
        media: row!,
        upload: {
          url: post.url,
          fields: post.fields,
          expiresAt: new Date(Date.now() + PRESIGN_EXPIRES_SECONDS * 1000),
        },
      };
    },

    /** Step 2: the client uploaded the file; start processing. Idempotent. */
    async complete(owner: MediaOwner, mediaId: string) {
      const current = await getFor(owner, mediaId);
      if (current.status !== 'pending') return current;
      const row = await db.transaction((tx) => startProcessing(tx, storage, current));
      return row ?? getFor(owner, mediaId); // null: completed concurrently
    },

    get: getFor,
  };
}

export type MediaService = ReturnType<typeof createMediaService>;
