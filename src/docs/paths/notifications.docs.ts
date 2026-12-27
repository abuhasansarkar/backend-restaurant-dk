import { z } from 'zod';
import { NOTIFICATION_CHANNELS, NOTIFICATION_STATUSES } from '../../config/notifications.js';
import { LOCALES } from '../../models/users.js';
import * as nv from '../../validators/notification.validators.js';
import { TEMPLATE_KEYS } from '../../views/notifications/templates.js';
import { problemResponse, registry } from '../registry.js';

// ---------- Schemas (F18) ----------

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });

const InAppSchema = registry.register(
  'InAppNotification',
  z.object({
    id: z.uuid(),
    type: z.enum(TEMPLATE_KEYS).openapi({ description: 'The template key' }),
    title: z.string(),
    body: z.string(),
    url: z.string().nullable().openapi({ description: 'App path to open, e.g. /orders/{id}' }),
    readAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
  }),
);

const TemplateTextSchema = z.object({ subject: z.string().optional(), body: z.string() });

const TemplateSchema = registry.register(
  'NotificationTemplate',
  z.object({
    key: z.enum(TEMPLATE_KEYS),
    channel: z.enum(NOTIFICATION_CHANNELS),
    locale: z.enum(LOCALES),
    description: z.string(),
    variables: z.array(z.string()),
    sample: z.record(z.string(), z.string()),
    default: TemplateTextSchema,
    override: z
      .object({
        subject: z.string().nullable(),
        body: z.string(),
        version: z.number().int(),
        active: z.boolean(),
        updatedBy: z.uuid().nullable(),
        updatedAt: z.iso.datetime(),
      })
      .nullable(),
  }),
);

const tplPath = '/api/v1/admin/notification-templates/{key}/{channel}/{locale}';
const adminErrors = {
  401: problemResponse('UNAUTHORIZED'),
  403: problemResponse('FORBIDDEN'),
  404: problemResponse('NOT_FOUND (no such template, channel or language)'),
};
const admin = (
  method: 'get' | 'put' | 'post' | 'delete',
  path: string,
  rest: Record<string, unknown>,
) =>
  registry.registerPath({
    method,
    path,
    tags: ['Admin'],
    'x-permissions': ['admin.settings.write'],
    responses: {},
    ...rest,
  } as Parameters<typeof registry.registerPath>[0]);

// ---------- Push and in-app (anyone) ----------
registry.registerPath({
  method: 'post',
  path: '/api/v1/me/push-subscriptions/status',
  tags: ['Notifications'],
  summary:
    'Match this browser against the current user or verified guest without transferring ownership',
  request: { body: json(nv.pushSubscriptionBody) },
  responses: {
    200: { description: 'Matching ID or null', ...json(z.object({ id: z.uuid().nullable() })) },
    401: problemResponse('UNAUTHORIZED'),
  },
});
registry.registerPath({
  method: 'get',
  path: '/api/v1/admin/metrics/push',
  tags: ['Admin'],
  'x-permissions': ['admin.dashboard.read'],
  summary:
    'Web subscriptions and current statuses of push jobs created in the last 24 hours across web and native',
  responses: {
    200: {
      description: 'Provider acceptance does not confirm display',
      ...json(
        z.object({
          configured: z.boolean(),
          registered: z.number(),
          used: z.number(),
          queued: z.number(),
          sent: z.number(),
          failed: z.number(),
          skipped: z.number(),
          delivered: z.number(),
        }),
      ),
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/push/public-key',
  tags: ['Notifications'],
  summary: 'The VAPID public key for PushManager.subscribe()',
  description: '`null` when web push is not configured: hide the "turn on notifications" prompt.',
  responses: {
    200: { description: 'Key', ...json(z.object({ publicKey: z.string().nullable() })) },
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/me/push-subscriptions',
  tags: ['Notifications'],
  summary: "Save this browser's push subscription (signed in, or a verified guest)",
  description:
    'Send `PushSubscription.toJSON()`. The same endpoint again moves it to the caller. Max 10 per person (oldest dropped). Subscriptions the push service reports as gone (404/410) are deleted automatically.',
  request: { body: json(nv.pushSubscriptionBody) },
  responses: {
    201: {
      description: 'Saved',
      ...json(z.object({ id: z.uuid(), createdAt: z.iso.datetime() })),
    },
    400: problemResponse('VALIDATION_FAILED'),
    401: problemResponse('UNAUTHORIZED (no session and no guest cookie)'),
  },
});

registry.registerPath({
  method: 'delete',
  path: '/api/v1/me/push-subscriptions/{id}',
  tags: ['Notifications'],
  summary: 'Turn push off for a browser',
  request: { params: nv.pushSubscriptionParams },
  responses: {
    204: { description: 'Deleted' },
    401: problemResponse('UNAUTHORIZED'),
    404: problemResponse('NOT_FOUND'),
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/me/notifications',
  tags: ['Notifications'],
  summary: 'In-app messages (the bell), newest first, 30 per page',
  description:
    'Rendered in the language the message was made in. New messages also arrive live as the socket event `notification.created` in the personal room.',
  request: { query: nv.notificationListQuery },
  responses: {
    200: {
      description: 'Messages',
      ...json(
        z.object({
          items: z.array(InAppSchema),
          unread: z.number().int(),
          nextCursor: z.string().nullable(),
        }),
      ),
    },
    400: problemResponse('VALIDATION_FAILED, INVALID_CURSOR'),
    401: problemResponse('UNAUTHORIZED'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/me/notifications/read',
  tags: ['Notifications'],
  summary: 'Mark messages read: `{ ids }` or `{ all: true }`',
  request: { body: json(nv.markReadBody) },
  responses: {
    200: {
      description: 'Updated',
      ...json(z.object({ updated: z.number().int(), unread: z.number().int() })),
    },
    400: problemResponse('VALIDATION_FAILED'),
    401: problemResponse('UNAUTHORIZED'),
  },
});

// ---------- Admin: templates ----------

admin('get', '/api/v1/admin/notification-templates', {
  summary: 'Every template with its channels and languages, and which an admin changed',
  responses: {
    200: {
      description: 'Templates',
      ...json(
        z.object({
          items: z.array(
            z.object({
              key: z.enum(TEMPLATE_KEYS),
              description: z.string(),
              variables: z.array(z.string()),
              channels: z.array(
                z.object({
                  channel: z.enum(NOTIFICATION_CHANNELS),
                  locale: z.enum(LOCALES),
                  overridden: z.boolean(),
                  version: z.number().int(),
                }),
              ),
            }),
          ),
        }),
      ),
    },
    ...adminErrors,
  },
});

admin('get', tplPath, {
  summary: 'One template: the built-in text, the override and the allowed variables',
  request: { params: nv.templateParams },
  responses: { 200: { description: 'Template', ...json(TemplateSchema) }, ...adminErrors },
});

admin('put', tplPath, {
  summary: 'Save an override (audited)',
  description:
    'Only the declared `{{variables}}`; a subject except for SMS. SMS length is checked with the sample values: a warning above 160 GSM characters (70 with Unicode), an error above three parts. Takes effect for the next message; `active: false` keeps the text but sends the default.',
  request: { params: nv.templateParams, body: json(nv.saveTemplateBody) },
  responses: {
    200: {
      description: 'Saved',
      ...json(TemplateSchema.extend({ warnings: z.array(z.string()) })),
    },
    400: problemResponse('VALIDATION_FAILED, TEMPLATE_INVALID (`errors`: what to fix)'),
    ...adminErrors,
  },
});

admin('delete', tplPath, {
  summary: 'Back to the built-in text (audited)',
  request: { params: nv.templateParams },
  responses: { 200: { description: 'Template', ...json(TemplateSchema) }, ...adminErrors },
});

admin('post', `${tplPath}/preview`, {
  summary: 'Render a draft (or the current text) with the sample or given values',
  request: { params: nv.templateParams, body: json(nv.previewTemplateBody) },
  responses: {
    200: {
      description: 'Rendered',
      ...json(
        z.object({
          subject: z.string().nullable(),
          body: z.string(),
          html: z.string().nullable().openapi({ description: 'Email only, with the legal footer' }),
          sms: z.object({ chars: z.number().int(), unicode: z.boolean() }).nullable(),
          errors: z.array(z.string()),
          warnings: z.array(z.string()),
        }),
      ),
    },
    400: problemResponse('VALIDATION_FAILED'),
    ...adminErrors,
  },
});

admin('post', `${tplPath}/test`, {
  summary: 'Send the current text with sample values to yourself',
  description:
    'Email to your verified email, SMS to your verified phone, push/in-app to your own browsers. The answer is the stored message status (no address).',
  request: { params: nv.templateParams },
  responses: {
    200: {
      description: 'Sent (or failed / skipped)',
      ...json(
        z.object({
          id: z.uuid(),
          channel: z.enum(NOTIFICATION_CHANNELS),
          templateKey: z.string(),
          locale: z.enum(LOCALES),
          status: z.enum(NOTIFICATION_STATUSES),
          error: z.string().nullable(),
          sentAt: z.iso.datetime().nullable(),
        }),
      ),
    },
    409: problemResponse('NO_TEST_RECIPIENT'),
    ...adminErrors,
  },
});

// ---------- My alert switches (M20) ----------

const PreferencesSchema = registry.register(
  'NotificationPreferences',
  z.object({
    escalationSms: z.boolean().openapi({
      description:
        'SMS when an order is not accepted in time (owners/managers). If every recipient of a restaurant turned it off, they all get it anyway.',
    }),
    newOrderPush: z.boolean().openapi({ description: 'Browser push for new orders (staff)' }),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/api/v1/me/notification-preferences',
  tags: ['Notifications'],
  summary: 'My alert switches',
  description:
    'Staff alerts only: customer order messages are transactional and cannot be switched off. The language follows the profile `locale`.',
  responses: {
    200: { description: 'Switches (defaults filled in)', ...json(PreferencesSchema) },
    401: problemResponse('UNAUTHORIZED'),
  },
});

registry.registerPath({
  method: 'put',
  path: '/api/v1/me/notification-preferences',
  tags: ['Notifications'],
  summary: 'Change my alert switches',
  description: 'Send only the switches to change.',
  request: { body: json(nv.notificationPreferencesBody) },
  responses: {
    200: { description: 'All switches after the change', ...json(PreferencesSchema) },
    400: problemResponse('VALIDATION_FAILED'),
    401: problemResponse('UNAUTHORIZED'),
  },
});
