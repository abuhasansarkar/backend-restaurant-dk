import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { NOTIFICATION_CHANNELS, NOTIFICATION_STATUSES } from '../config/notifications.js';
import { createdAt, idColumn, updatedAt } from './columns.js';
import { LOCALES, users } from './users.js';

/**
 * Every message sent (or tried) for a domain event (F18). `(event_key, channel, recipient)` is
 * unique, so a retried event never sends twice. In-app messages are rows with channel `in_app`
 * and are read by the user (`read_at`).
 */
export const notifications = pgTable(
  'notifications',
  {
    id: idColumn(),
    /** `outbox:{id}` for domain events; `test:{uuid}` for an admin test send. */
    eventKey: text('event_key').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    /** email address · E.164 phone · `user:{id}` / `guest:{sha256(phone)}` (push, in-app). */
    recipient: text('recipient').notNull(),
    channel: text('channel', { enum: NOTIFICATION_CHANNELS }).notNull(),
    templateKey: text('template_key').notNull(),
    locale: text('locale', { enum: LOCALES }).notNull(),
    /** Template variables (no secrets: links are built from ids at send time). */
    payload: jsonb('payload').$type<Record<string, string>>().notNull(),
    status: text('status', { enum: NOTIFICATION_STATUSES }).notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    providerMessageId: text('provider_message_id'),
    error: text('error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('notifications_dedup_uq').on(t.eventKey, t.channel, t.recipient),
    index('notifications_in_app_idx')
      .on(t.userId, t.createdAt.desc())
      .where(sql`${t.channel} = 'in_app'`),
    index('notifications_status_idx').on(t.status, t.createdAt),
    // F22 retention: messages are deleted after 12 months.
    index('notifications_created_idx').on(t.createdAt),
  ],
);

/** A browser's web push subscription, for a signed-in user or a guest (by phone hash). */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: idColumn(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    /** sha256 of the guest's verified phone; never the number itself. */
    guestKey: text('guest_key'),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('push_subscriptions_endpoint_uq').on(t.endpoint),
    index('push_subscriptions_user_idx').on(t.userId),
    index('push_subscriptions_guest_idx').on(t.guestKey),
    check(
      'push_subscriptions_owner',
      sql`(${t.userId} is not null) <> (${t.guestKey} is not null)`,
    ),
  ],
);

/** An admin's edit of a built-in template (the code holds the defaults). */
export const notificationTemplates = pgTable(
  'notification_templates',
  {
    key: text('key').notNull(),
    channel: text('channel', { enum: NOTIFICATION_CHANNELS }).notNull(),
    locale: text('locale', { enum: LOCALES }).notNull(),
    subject: text('subject'),
    body: text('body').notNull(),
    version: integer('version').notNull().default(1),
    active: boolean('active').notNull().default(true),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.key, t.channel, t.locale] })],
);

export type Notification = typeof notifications.$inferSelect;
export type PushSubscription = typeof pushSubscriptions.$inferSelect;
export type NotificationTemplateOverride = typeof notificationTemplates.$inferSelect;
