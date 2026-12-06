import { sql } from 'drizzle-orm';
import { boolean, check, index, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { createdAt, geographyPoint, idColumn, updatedAt } from './columns.js';
import { customers } from './users.js';

/**
 * Danish postcodes (F09 §3), synced from the address provider (official list) at most monthly.
 * Postcodes that disappear from the list are kept but marked inactive (old orders reference them).
 */
export const postcodes = pgTable(
  'postcodes',
  {
    code: text('code').primaryKey(),
    name: text('name').notNull(),
    municipalityCode: text('municipality_code'),
    active: boolean('active').notNull().default(true),
    updatedAt: updatedAt(),
  },
  (t) => [check('postcodes_code_format', sql`${t.code} ~ '^[0-9]{4}$'`)],
);

/**
 * Saved customer addresses (F09). Always a provider (DAR) address with coordinates, never free
 * text; floor, door and instructions are the customer's own additions. Personal data: removed
 * with the customer (cascade).
 */
export const customerAddresses = pgTable(
  'customer_addresses',
  {
    id: idColumn(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.userId, { onDelete: 'cascade' }),
    label: text('label'),
    /** DAR access-address id from the provider. */
    darId: text('dar_id').notNull(),
    street: text('street').notNull(),
    houseNo: text('house_no').notNull(),
    floor: text('floor'),
    door: text('door'),
    postcode: text('postcode')
      .notNull()
      .references(() => postcodes.code, { onDelete: 'restrict' }),
    city: text('city').notNull(),
    location: geographyPoint('location').notNull(),
    instructions: text('instructions'),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('customer_addresses_customer_idx').on(t.customerId, t.createdAt),
    // One default per customer.
    uniqueIndex('customer_addresses_one_default')
      .on(t.customerId)
      .where(sql`${t.isDefault}`),
    check('customer_addresses_instructions_len', sql`char_length(${t.instructions}) <= 300`),
    check('customer_addresses_label_len', sql`char_length(${t.label}) <= 40`),
  ],
);

export type PostcodeRow = typeof postcodes.$inferSelect;
export type CustomerAddress = typeof customerAddresses.$inferSelect;
