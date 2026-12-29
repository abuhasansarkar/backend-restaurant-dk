import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { createdAt, idColumn } from './columns.js';
import { restaurants } from './merchants.js';
import { restaurantOrders } from './orders.js';
import { users } from './users.js';

export const MESSAGE_SENDERS = ['customer', 'restaurant'] as const;
export type MessageSender = (typeof MESSAGE_SENDERS)[number];

/** F38: messages between the customer and the restaurant about one order. Never edited. */
export const orderMessages = pgTable(
  'order_messages',
  {
    id: idColumn(),
    restaurantOrderId: uuid('restaurant_order_id')
      .notNull()
      .references(() => restaurantOrders.id, { onDelete: 'cascade' }),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id, { onDelete: 'cascade' }),
    sender: text('sender', { enum: MESSAGE_SENDERS }).notNull(),
    /** Null for guests and deleted accounts. */
    senderUserId: uuid('sender_user_id').references(() => users.id, { onDelete: 'set null' }),
    text: text('text').notNull(),
    /** When the other side opened the conversation. */
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('order_messages_order_idx').on(t.restaurantOrderId, t.createdAt),
    index('order_messages_unread_idx')
      .on(t.restaurantId, t.sender)
      .where(sql`${t.readAt} is null`),
    check('order_messages_text', sql`char_length(${t.text}) between 1 and 1000`),
  ],
);

export type OrderMessage = typeof orderMessages.$inferSelect;
