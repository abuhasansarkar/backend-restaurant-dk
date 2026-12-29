import type { Conversation } from '../services/order-message.service.js';

/** F38: who wrote it is the side, never the staff member's name. */
export const conversationView = (c: Conversation) => ({
  open: c.open,
  closesAt: c.closesAt?.toISOString() ?? null,
  items: c.messages.map((m) => ({
    id: m.id,
    from: m.sender,
    text: m.text,
    sentAt: m.createdAt.toISOString(),
    readAt: m.readAt?.toISOString() ?? null,
  })),
});
