/** Order chat between the customer and the restaurant (F38). */

export const ORDER_MESSAGE_MAX = 1000;
/** Both sides can write until this long after the order ended; then it is read-only. */
export const ORDER_CHAT_OPEN_HOURS = 24;
/** Messages per sender (customer, or staff member) per 10 minutes. */
export const ORDER_MESSAGE_RATE_LIMIT = { points: 30, durationSeconds: 600 } as const;
/** The conversation shows at most this many messages (the newest). */
export const ORDER_MESSAGES_SHOWN = 200;

export const ORDER_MESSAGE_EVENTS = {
  /** Ids only: the text never goes through the outbox. */
  created: 'order.message',
} as const;
