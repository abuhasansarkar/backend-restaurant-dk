import type { Notification, PushSubscription } from '../models/notifications.js';

/** An in-app message as the bell list shows it (rendered in the reader's language). */
export function inAppView(item: { row: Notification; subject?: string | undefined; body: string }) {
  return {
    id: item.row.id,
    type: item.row.templateKey,
    title: item.subject ?? '',
    body: item.body,
    url: item.row.payload.url ?? null,
    readAt: item.row.readAt?.toISOString() ?? null,
    createdAt: item.row.createdAt.toISOString(),
  };
}

export function pushSubscriptionView(s: PushSubscription) {
  return { id: s.id, createdAt: s.createdAt.toISOString() };
}

/** What an admin sees of a test send: no recipient address in the answer. */
export function notificationStatusView(n: Notification) {
  return {
    id: n.id,
    channel: n.channel,
    templateKey: n.templateKey,
    locale: n.locale,
    status: n.status,
    error: n.error,
    sentAt: n.sentAt?.toISOString() ?? null,
  };
}
