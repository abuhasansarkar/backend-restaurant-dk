import { z } from 'zod';
import { IN_APP_PAGE_SIZE, NOTIFICATION_CHANNELS } from '../config/notifications.js';
import { LOCALES } from '../models/users.js';

/** A browser's PushSubscription.toJSON() (F18). Only https endpoints are accepted. */
export const pushSubscriptionBody = z.object({
  endpoint: z.url({ protocol: /^https$/ }).max(1000),
  keys: z.object({
    p256dh: z.string().min(16).max(200),
    auth: z.string().min(8).max(100),
  }),
});

export const pushSubscriptionParams = z.object({ id: z.uuid() });

/** M20: send only the switches to change. */
export const notificationPreferencesBody = z
  .object({ escalationSms: z.boolean().optional(), newOrderPush: z.boolean().optional() })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to change');
export type NotificationPreferencesBody = z.infer<typeof notificationPreferencesBody>;

export const notificationListQuery = z.object({
  cursor: z.string().max(200).optional(),
});

export const markReadBody = z.union([
  z.object({
    ids: z
      .array(z.uuid())
      .min(1)
      .max(IN_APP_PAGE_SIZE * 4),
  }),
  z.object({ all: z.literal(true) }),
]);

export const templateParams = z.object({
  key: z.string().min(1).max(60),
  channel: z.enum(NOTIFICATION_CHANNELS),
  locale: z.enum(LOCALES),
});

const subject = z.string().trim().min(1).max(200);
const body = z.string().max(5000);

export const saveTemplateBody = z.object({
  subject: subject.optional(),
  body: body.min(1),
  active: z.boolean().optional(),
});

export const previewTemplateBody = z.object({
  subject: subject.optional(),
  body: body.min(1).optional(),
  variables: z.record(z.string().max(60), z.string().max(1000)).optional(),
});

export type PushSubscriptionBody = z.infer<typeof pushSubscriptionBody>;
export type MarkReadBody = z.infer<typeof markReadBody>;
export type TemplateParams = z.infer<typeof templateParams>;
export type SaveTemplateBody = z.infer<typeof saveTemplateBody>;
export type PreviewTemplateBody = z.infer<typeof previewTemplateBody>;
