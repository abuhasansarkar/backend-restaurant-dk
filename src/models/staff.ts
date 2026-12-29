import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { citext, createdAt, idColumn, updatedAt } from './columns.js';
import { merchants, restaurants, type StaffRole } from './merchants.js';
import { LOCALES, users } from './users.js';

export interface InviteRoleGrant {
  restaurantId: string;
  role: StaffRole;
}

/**
 * Staff invitations (F15). The link token is created by the worker when it sends the SMS or email,
 * so only its hash is ever stored; a resend replaces the hash (the old link stops working).
 * Pending = not accepted, not revoked, not expired.
 */
export const staffInvites = pgTable(
  'staff_invites',
  {
    id: idColumn(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'cascade' }),
    email: citext('email'),
    phoneE164: text('phone_e164'),
    firstName: text('first_name'),
    locale: text('locale', { enum: LOCALES }).notNull().default('da'),
    roles: jsonb('roles').$type<InviteRoleGrant[]>().notNull(),
    tokenHash: text('token_hash'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedUserId: uuid('accepted_user_id').references(() => users.id, { onDelete: 'set null' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('staff_invites_contact', sql`${t.email} is not null or ${t.phoneE164} is not null`),
    uniqueIndex('staff_invites_token_uq')
      .on(t.tokenHash)
      .where(sql`${t.tokenHash} is not null`),
    index('staff_invites_merchant_idx').on(t.merchantId, t.createdAt),
  ],
);

/**
 * Kitchen screen logins (F15). Each device is a `users` row of kind `device` with a kitchen
 * membership in one restaurant. It signs in once with a short pairing code (only its hash is
 * stored) and then keeps a 90-day sliding session until revoked.
 */
export const staffDevices = pgTable(
  'staff_devices',
  {
    id: idColumn(),
    merchantId: uuid('merchant_id').notNull(),
    restaurantId: uuid('restaurant_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    pairingCodeHash: text('pairing_code_hash'),
    pairingExpiresAt: timestamp('pairing_expires_at', { withTimezone: true }),
    pairedAt: timestamp('paired_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'staff_devices_restaurant_same_merchant_fk',
      columns: [t.restaurantId, t.merchantId],
      foreignColumns: [restaurants.id, restaurants.merchantId],
    }).onDelete('cascade'),
    uniqueIndex('staff_devices_pairing_uq')
      .on(t.pairingCodeHash)
      .where(sql`${t.pairingCodeHash} is not null`),
    index('staff_devices_restaurant_idx').on(t.restaurantId),
  ],
);

export type StaffInvite = typeof staffInvites.$inferSelect;
export type StaffDevice = typeof staffDevices.$inferSelect;
