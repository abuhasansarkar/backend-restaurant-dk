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
