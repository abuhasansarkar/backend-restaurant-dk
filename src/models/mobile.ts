import { pgTable, text, uuid, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { users } from './users.js';
import { createdAt, idColumn } from './columns.js';
export const nativeDevices = pgTable(
  'native_devices',
  {
    id: idColumn(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    familyId: uuid('family_id').notNull(),
    token: text('token').notNull().unique(),
    locale: text('locale', { enum: ['da', 'en'] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('native_devices_user_idx').on(t.userId),
    uniqueIndex('native_devices_session_uq').on(t.familyId),
  ],
);
export const nativeTickets = pgTable(
  'native_tickets',
  {
    id: idColumn(),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => nativeDevices.id, { onDelete: 'cascade' }),
    notificationId: uuid('notification_id').notNull(),
    receipt: text('receipt').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('native_tickets_time_idx').on(t.createdAt),
    uniqueIndex('native_ticket_once').on(t.deviceId, t.notificationId),
  ],
);
