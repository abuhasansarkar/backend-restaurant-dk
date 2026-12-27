import { Router } from 'express';
import type { NotificationController } from '../controllers/notification.controller.js';
import { requireAuth } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import {
  markReadBody,
  notificationListQuery,
  notificationPreferencesBody,
  pushSubscriptionBody,
  pushSubscriptionParams,
} from '../validators/notification.validators.js';

/** Mounted at /me (F18): in-app messages (signed in) and push subscriptions (user or guest). */
export function meNotificationRoutes(c: NotificationController): Router {
  const router = Router();
  router.post(
    '/push-subscriptions/status',
    validate({ body: pushSubscriptionBody }),
    c.browserStatus,
  );
  router.post('/push-subscriptions', validate({ body: pushSubscriptionBody }), c.subscribe);
  router.delete(
    '/push-subscriptions/:id',
    validate({ params: pushSubscriptionParams }),
    c.unsubscribe,
  );
  router.get('/notifications', requireAuth, validate({ query: notificationListQuery }), c.list);
  router.post('/notifications/read', requireAuth, validate({ body: markReadBody }), c.markRead);
  // M20: the user's own alert switches.
  router.get('/notification-preferences', requireAuth, c.preferences);
  router.put(
    '/notification-preferences',
    requireAuth,
    validate({ body: notificationPreferencesBody }),
    c.setPreferences,
  );
  return router;
}
