import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { MEDIA_PURPOSES, OWNERLESS_MEDIA_PURPOSES, UPLOAD_CONTENT_TYPES } from '../config/media.js';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { restaurants } from './merchants.js';
import { users } from './users.js';

export const MEDIA_STATUSES = ['pending', 'processing', 'ready', 'failed'] as const;
export type MediaStatus = (typeof MEDIA_STATUSES)[number];

/** What an image is attached to: one image per (type, entity). */
export const MEDIA_ATTACHMENT_TYPES = [
  'restaurant_logo',
  'restaurant_cover',
  'menu_item',
  'combo',
  'banner',
  'cuisine',
  'platform_slot',
  'complaint_photo',
] as const;
export type MediaAttachmentType = (typeof MEDIA_ATTACHMENT_TYPES)[number];

export interface MediaFile {
  key: string;
  bytes: number;
}
export interface MediaVariant {
  width: number;
  height: number;
  webp: MediaFile;
  avif: MediaFile;
  jpeg?: MediaFile;
}
export type MediaVariants = Record<string, MediaVariant>;

/**
 * Uploaded images (F07). The original goes to a private key, processed variants to `public/…`.
 * Status: pending (presigned) → processing (upload completed) → ready | failed.
 */
export const media = pgTable(
  'media',
  {
    id: idColumn(),
    /** null = of the platform itself (banner, cuisine, app image) or a complaint photo (F32). */
    restaurantId: uuid('restaurant_id').references(() => restaurants.id, { onDelete: 'cascade' }),
    purpose: text('purpose', { enum: MEDIA_PURPOSES }).notNull(),
    status: text('status', { enum: MEDIA_STATUSES }).notNull().default('pending'),
    contentType: text('content_type', { enum: UPLOAD_CONTENT_TYPES }).notNull(),
    declaredBytes: integer('declared_bytes').notNull(),
    uploadedBytes: integer('uploaded_bytes'),
    originalKey: text('original_key').notNull(),
    variants: jsonb('variants').$type<MediaVariants>(),
    width: integer('width'),
    height: integer('height'),
    failureReason: text('failure_reason'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    attachedToType: text('attached_to_type', { enum: MEDIA_ATTACHMENT_TYPES }),
    attachedToId: uuid('attached_to_id'),
    attachedAt: timestamp('attached_at', { withTimezone: true }),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    originalDeletedAt: timestamp('original_deleted_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('media_restaurant_idx').on(t.restaurantId),
    // A restaurant's image and a platform image can never be mixed up.
    check(
      'media_owner_matches_purpose',
      sql`(${t.restaurantId} is null) = (${t.purpose} in (${sql.raw(
        OWNERLESS_MEDIA_PURPOSES.map((p) => `'${p}'`).join(', '),
      )}))`,
    ),
    check(
      'media_attachment_pair',
      sql`(${t.attachedToType} is null) = (${t.attachedToId} is null)`,
    ),
    uniqueIndex('media_attachment_uq')
      .on(t.attachedToType, t.attachedToId)
      .where(sql`${t.attachedToId} is not null`),
    // Housekeeping: unattached uploads, originals past retention.
    index('media_unattached_idx')
      .on(t.createdAt)
      .where(sql`${t.attachedToId} is null`),
    index('media_original_retention_idx')
      .on(t.processedAt)
      .where(sql`${t.originalDeletedAt} is null and ${t.status} = 'ready'`),
  ],
);

export type Media = typeof media.$inferSelect;
