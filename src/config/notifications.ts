/** Notifications (F18): email, SMS, web push and in-app messages. */

export const NOTIFICATION_CHANNELS = ['email', 'sms', 'push', 'in_app'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/** queued → sent | failed (retried) | skipped (nothing to send to, e.g. no push subscription). */
export const NOTIFICATION_STATUSES = ['queued', 'sent', 'failed', 'skipped', 'delivered'] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

/** Send jobs: 5 attempts with exponential backoff; SMS first (BullMQ: lower = sooner). */
export const SEND_ATTEMPTS = 5;
export const SEND_BACKOFF_MS = 2_000;
export const CHANNEL_PRIORITY: Record<NotificationChannel, number> = {
  sms: 1,
  push: 2,
  email: 3,
  in_app: 4,
};

/** One SMS segment of GSM-7 (æøå are part of it). Templates are checked against this. */
export const SMS_MAX_CHARS = 160;
/** Push payloads stay small: order number and status only (F18 §8). */
export const PUSH_TTL_SECONDS = 60 * 60;

export const IN_APP_PAGE_SIZE = 30;
export const PUSH_SUBSCRIPTIONS_PER_OWNER = 10;

/** Alert when more than this share of the last hour's messages failed (at least ALERT_MIN). */
export const FAILURE_ALERT_RATE = 0.05;
export const FAILURE_ALERT_MIN = 20;

export const NOTIFICATION_EVENTS = { created: 'notification.created' } as const;

/**
 * M20: a user's own alert switches. Only staff alerts can be switched off; customer order
 * messages are transactional. Unset keys mean the default (on).
 */
export interface NotificationPreferences {
  /** SMS when an order is not accepted in time (owners/managers). */
  escalationSms: boolean;
  /** Browser push for new orders (staff). */
  newOrderPush: boolean;
}
export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  escalationSms: true,
  newOrderPush: true,
};
export const preferencesOf = (
  stored: Partial<NotificationPreferences> | null | undefined,
): NotificationPreferences => ({ ...DEFAULT_NOTIFICATION_PREFERENCES, ...(stored ?? {}) });
