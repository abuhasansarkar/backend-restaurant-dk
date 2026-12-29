import type { Request, RequestHandler } from 'express';
import { eq } from 'drizzle-orm';
import type { Db } from '../config/db.js';
import { users } from '../models/users.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type {
  NotificationService,
  PushOwner,
  TemplateAdminService,
} from '../services/notification.service.js';
import { Errors } from '../utils/errors.js';
import type {
  MarkReadBody,
  NotificationPreferencesBody,
  PreviewTemplateBody,
  PushSubscriptionBody,
  SaveTemplateBody,
  TemplateParams,
} from '../validators/notification.validators.js';
import {
  inAppView,
  notificationStatusView,
  pushSubscriptionView,
} from '../views/notification.view.js';

/** A signed-in user, else a verified guest (the guest-checkout cookie). */
function pushOwner(req: Request): PushOwner {
  if (req.auth) return { kind: 'user', userId: req.auth.userId };
  if (req.guest) return { kind: 'guest', phone: req.guest.phone };
  throw Errors.unauthorized();
}

export function createNotificationController({
  db,
  notifications,
  templates,
  vapidPublicKey,
  legalFooter,
}: {
  db: Db;
  notifications: NotificationService;
  templates: TemplateAdminService;
  vapidPublicKey: string | null;
  legalFooter: readonly string[];
}) {
  const tp = (req: Request) => req.valid.params as TemplateParams;

  return {
    /** The VAPID key the browser subscribes with; null = web push is not configured. */
    publicKey: ((_req, res) => {
      res.json({ publicKey: vapidPublicKey });
    }) satisfies RequestHandler,

    browserStatus: (async (req, res) => {
      res
        .set('Cache-Control', 'private, no-store')
        .json(
          await notifications.browserStatus(pushOwner(req), req.valid.body as PushSubscriptionBody),
        );
    }) satisfies RequestHandler,

    pushMetrics: (async (_req, res) => {
      res
        .set('Cache-Control', 'private, no-store')
        .json({ configured: !!vapidPublicKey, ...(await notifications.pushMetrics()) });
    }) satisfies RequestHandler,

    subscribe: (async (req, res) => {
      const sub = await notifications.subscribe(
        pushOwner(req),
        req.valid.body as PushSubscriptionBody,
        req.get('user-agent') ?? null,
      );
      res.status(201).json(pushSubscriptionView(sub));
    }) satisfies RequestHandler,

    unsubscribe: (async (req, res) => {
      await notifications.unsubscribe(pushOwner(req), (req.valid.params as { id: string }).id);
      res.status(204).end();
    }) satisfies RequestHandler,

    list: (async (req, res) => {
      const { cursor } = req.valid.query as { cursor?: string };
      const page = await notifications.list(req.auth!.userId, cursor);
      res.json({
        items: page.items.map(inAppView),
        unread: page.unread,
        nextCursor: page.nextCursor,
      });
    }) satisfies RequestHandler,

    markRead: (async (req, res) => {
      const body = req.valid.body as MarkReadBody;
      res.json(await notifications.markRead(req.auth!.userId, body));
    }) satisfies RequestHandler,

    preferences: (async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      res.json(await notifications.preferences(req.auth!.userId));
    }) satisfies RequestHandler,

    setPreferences: (async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      res.json(
        await notifications.setPreferences(
          req.auth!.userId,
          req.valid.body as NotificationPreferencesBody,
        ),
      );
    }) satisfies RequestHandler,

    // ---------- admin ----------

    listTemplates: (async (_req, res) => {
      res.json({ items: await templates.list() });
    }) satisfies RequestHandler,

    getTemplate: (async (req, res) => {
      const { key, channel, locale } = tp(req);
      res.json(await templates.view(key, channel, locale));
    }) satisfies RequestHandler,

    saveTemplate: (async (req, res) => {
      const { key, channel, locale } = tp(req);
      res.json(
        await templates.save(
          key,
          channel,
          locale,
          req.valid.body as SaveTemplateBody,
          auditContextFromRequest(req),
        ),
      );
    }) satisfies RequestHandler,

    resetTemplate: (async (req, res) => {
      const { key, channel, locale } = tp(req);
      res.json(await templates.reset(key, channel, locale, auditContextFromRequest(req)));
    }) satisfies RequestHandler,

    previewTemplate: (async (req, res) => {
      const { key, channel, locale } = tp(req);
      res.json(
        await templates.preview(
          key,
          channel,
          locale,
          req.valid.body as PreviewTemplateBody,
          legalFooter,
        ),
      );
    }) satisfies RequestHandler,

    testTemplate: (async (req, res) => {
      const { key, channel, locale } = tp(req);
      const [admin] = await db.select().from(users).where(eq(users.id, req.auth!.userId)).limit(1);
      if (!admin) throw Errors.unauthorized();
      const row = await templates.testSend(key, channel, locale, {
        userId: admin.id,
        email: admin.emailVerifiedAt ? admin.email : null,
        phone: admin.phoneVerifiedAt ? admin.phoneE164 : null,
      });
      res.json(notificationStatusView(row));
    }) satisfies RequestHandler,
  };
}

export type NotificationController = ReturnType<typeof createNotificationController>;
