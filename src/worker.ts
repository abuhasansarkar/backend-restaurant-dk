import 'dotenv/config';
import './instrument.js';
import { checkReceipts } from './services/native.service.js';
import { and, count, eq, lt } from 'drizzle-orm';
import { paymentSessions } from './models/online-payments.js';
import { PAYMENT_EXPIRY_GRACE_MINUTES } from './config/online-payments.js';
import { Worker } from 'bullmq';
import { authConfigFromEnv } from './config/app-config.js';
import { createDb, createPool } from './config/db.js';
import { loadEnv } from './config/env.js';
import { logger } from './config/logger.js';
import {
  createAddressProvider,
  createAppleProvider,
  createBreachChecker,
  createMailer,
  createObjectStorage,
  createPushProvider,
  createSmsProvider,
  createTerminalProviders,
  createPaymentProviders,
} from './config/providers.js';
import { CHANNEL_PRIORITY } from './config/notifications.js';
import { createRedis } from './config/redis.js';
import { warnIfNotMigrated } from './db/migrate.js';
import { handleDomainEvent } from './jobs/domain-events.js';
import { relayOutboxBatch, type PublishFn } from './jobs/outbox-relay.job.js';
import { outboxAlerts, outboxMetrics } from './services/outbox.service.js';
import {
  QUEUES,
  createDomainEventsQueue,
  createImageProcessingQueue,
  createNotificationsQueue,
  type DomainEventJob,
  type ImageProcessingJob,
  type NotificationJob,
} from './jobs/queues.js';
import { checkNotificationHealth, createNotifier } from './services/notification.service.js';
import { UnconfiguredStorage } from './integrations/storage/object-storage.js';
import { media } from './models/media.js';
import { processMedia } from './services/image-processing.js';
import { maybeSyncPostcodes } from './services/address.service.js';
import { cleanupMedia } from './services/media.service.js';
import { clearExpiredSoldOut } from './services/menu.service.js';
import { cleanupExpiredCarts } from './services/cart.service.js';
import { cleanupIdempotencyKeys } from './services/idempotency.service.js';
import { runOrderLifecycle } from './services/order.service.js';
import { maybeReconcile, runPaymentExpiry } from './services/online-payment.service.js';
import { PAYMENT_EXPIRY_INTERVAL_MS } from './config/online-payments.js';
import { runShiftAutoEnd } from './services/payment.service.js';
import { createReportService } from './services/report.service.js';
import { runRetentionSweep } from './services/privacy.service.js';
import { refreshAllRatingStats } from './services/review.service.js';
import { runTerminalImport } from './services/terminal.service.js';
import { IMPORT_INTERVAL_MINUTES } from './config/pos.js';
import { createRealtimeEmitter } from './realtime/emitter.js';
import { LIFECYCLE_SWEEP_MS } from './config/orders.js';
import { MENU_REVALIDATE_DEBOUNCE_MS } from './config/menu.js';
import { MENU_REVALIDATE_EVENT } from './jobs/handlers/restaurant-events.handler.js';
import { AUDIT_PARTITION_MONTHS_AHEAD, AUDIT_RETENTION } from './config/audit.js';
import { createAccessService } from './services/access.service.js';
import { maintainAuditPartitions } from './services/audit.service.js';
import { runPosGraceCheck } from './services/pos-grace.service.js';
import { runAutoResume } from './services/restaurant-profile.service.js';
import { createAuthService } from './services/auth.service.js';
import { createOtpService } from './services/otp.service.js';
import { createTokenService } from './services/token.service.js';
import { onShutdown } from './utils/shutdown.js';

const RELAY_INTERVAL_MS = 500;
/** Batches per tick while there is work (each keeps per-aggregate order). */
const RELAY_ROUNDS_PER_TICK = 10;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

const env = loadEnv();
const authConfig = authConfigFromEnv(env);
const pool = createPool(env.DATABASE_URL, 5);
const db = createDb(pool);
void warnIfNotMigrated(pool, logger);
const queueConnection = createRedis(env.REDIS_URL, 'restaurant-dk-worker-queue');
const workerConnection = createRedis(env.REDIS_URL, 'restaurant-dk-worker');
const mailer = createMailer(env);
const sms = createSmsProvider(env);

const storage = createObjectStorage(env);
const addressProvider = createAddressProvider(env);

const domainEvents = createDomainEventsQueue(queueConnection);
// Socket events (F14): published through Redis to the API's Socket.IO servers.
const realtime = createRealtimeEmitter(queueConnection);
const imageQueue = createImageProcessingQueue(queueConnection);
const notificationsQueue = createNotificationsQueue(queueConnection);

// Notifications (F18): events store messages; each is sent by its own job (retries, priority).
const notifier = createNotifier({
  db,
  mailer,
  sms,
  push: createPushProvider(env),
  realtime,
  legalFooter: env.EMAIL_LEGAL_FOOTER.split('|'),
  enqueue: async (rows) => {
    await notificationsQueue.addBulk(
      rows.map((n) => ({
        name: n.channel,
        data: { notificationId: n.id },
        opts: { jobId: `notif-${n.id}`, priority: CHANNEL_PRIORITY[n.channel] },
      })),
    );
  },
});

// Outbox relay: DB → BullMQ. jobId = outbox id, so a re-published event is deduplicated by BullMQ.
// F30 A: claim, publish outside the transaction with a timeout, mark; drain a few rounds per tick.
let relayRunning = false;
let stopped = false;
const publishEvent: PublishFn = async (event) => {
  await domainEvents.add(
    event.eventType,
    {
      outboxId: event.id,
      aggregate: event.aggregate,
      aggregateId: event.aggregateId,
      eventType: event.eventType,
      payload: event.payload,
      occurredAt: event.createdAt.toISOString(),
    },
    { jobId: `outbox-${event.id}` },
  );
};
const relayTimer = setInterval(() => {
  if (relayRunning || stopped) return;
  relayRunning = true;
  (async () => {
    for (let round = 0; round < RELAY_ROUNDS_PER_TICK && !stopped; round++) {
      const r = await relayOutboxBatch(db, publishEvent);
      if (r.published > 0) logger.debug({ ...r }, 'Outbox events published');
      if (r.failed > 0) logger.warn({ ...r }, 'Outbox publish failures');
      // Nothing more to do, or the queue is failing: wait for the next tick (backoff applies).
      if (r.claimed === 0 || r.failed > 0) break;
    }
  })()
    .catch((err: unknown) => logger.error({ err }, 'Outbox relay failed'))
    .finally(() => {
      relayRunning = false;
    });
}, RELAY_INTERVAL_MS);

// F30 A: outbox health once a minute (structured log; alerts on backlog and dead events).
async function heartbeat() {
  const counts = await notificationsQueue.getJobCounts('failed', 'waiting', 'active');
  const [oldest] = await notificationsQueue.getWaiting(0, 0);
  const waitingMs = oldest ? Date.now() - oldest.timestamp : 0;
  const [row] = await db
    .select({ total: count() })
    .from(paymentSessions)
    .where(
      and(
        eq(paymentSessions.status, 'open'),
        lt(
          paymentSessions.expiresAt,
          new Date(Date.now() - (PAYMENT_EXPIRY_GRACE_MINUTES + 2) * 60000),
        ),
      ),
    );
  const overduePayments = row?.total ?? 0;
  if (overduePayments) logger.error({ overduePayments }, 'Overdue payment sessions');
  const metrics = { overduePayments, ...counts, waitingMs, at: new Date().toISOString() };
  if (counts.failed || waitingMs > 120000)
    logger.warn(metrics, 'Notification queue needs attention');
  await queueConnection.set('health:worker', JSON.stringify(metrics), 'EX', 90);
}
const pulse = () =>
  void heartbeat().catch((err: unknown) => logger.error({ err }, 'Worker heartbeat failed'));
pulse();
const pulseTimer = setInterval(pulse, 30000);
const receiptsTimer = setInterval(
  () =>
    void checkReceipts(db).catch((err: unknown) => logger.warn({ err }, 'Expo receipts failed')),
  60000,
);
const outboxMetricsTimer = setInterval(() => {
  outboxMetrics(db)
    .then((m) => {
      const alerts = outboxAlerts(m);
      if (alerts.length > 0) logger.error({ outbox: m, alerts }, 'Outbox needs attention');
      else logger.info({ outbox: m }, 'Outbox metrics');
    })
    .catch((err: unknown) => logger.error({ err }, 'Outbox metrics failed'));
}, 60_000);

// F25: online payment providers (refunds, expiry, reconciliation).
const paymentProviders = createPaymentProviders(env);

const apple = createAppleProvider(env);
const domainEventsWorker = new Worker<DomainEventJob>(
  QUEUES.domainEvents,
  async (job) => {
    await handleDomainEvent(job.data, {
      db,
      payments: paymentProviders,
      apple,
      mailer,
      sms,
      realtime,
      notifier,
      appPublicUrl: authConfig.appPublicUrl,
      encryptionKey: authConfig.encryptionKey,
      salesInbox: env.SALES_INBOX_EMAIL,
      revalidate:
        env.FRONTEND_REVALIDATE_URL && env.REVALIDATE_SECRET
          ? { url: env.FRONTEND_REVALIDATE_URL, secret: env.REVALIDATE_SECRET }
          : null,
      scheduleMenuRevalidation: async (restaurantId, slug) => {
        await domainEvents.add(
          MENU_REVALIDATE_EVENT,
          {
            outboxId: 0,
            aggregate: 'restaurant',
            aggregateId: restaurantId,
            eventType: MENU_REVALIDATE_EVENT,
            payload: { restaurantId, slug },
            occurredAt: new Date().toISOString(),
          },
          {
            delay: MENU_REVALIDATE_DEBOUNCE_MS,
            // Debounce: a newer change replaces the waiting job and restarts the delay.
            deduplication: {
              id: `menu-revalidate-${restaurantId}`,
              ttl: MENU_REVALIDATE_DEBOUNCE_MS,
              extend: true,
              replace: true,
            },
          },
        );
      },
      enqueueImageProcessing: async (mediaId) => {
        await imageQueue.add('process', { mediaId }, { jobId: `media-${mediaId}` });
      },
    });
  },
  { connection: workerConnection, concurrency: 10 },
);
domainEventsWorker.on('failed', (job, err) =>
  logger.error({ err, jobId: job?.id, eventType: job?.name }, 'Domain event job failed'),
);

const notificationsWorker = new Worker<NotificationJob>(
  QUEUES.notifications,
  async (job) => {
    await notifier.deliver(job.data.notificationId);
  },
  { connection: workerConnection, concurrency: 10 },
);
notificationsWorker.on('failed', (job, err) =>
  logger.warn(
    { err, notificationId: job?.data.notificationId, attempt: job?.attemptsMade },
    'Notification send failed',
  ),
);

// Image processing (F07): CPU-heavy, so low concurrency per worker process.
const imageWorker = new Worker<ImageProcessingJob>(
  QUEUES.imageProcessing,
  async (job) => {
    const result = await processMedia({ db, storage }, job.data.mediaId);
    logger.info({ mediaId: job.data.mediaId, result }, 'Image processed');
  },
  { connection: workerConnection, concurrency: 2 },
);
imageWorker.on('failed', (job, err) => {
  logger.error({ err, mediaId: job?.data.mediaId }, 'Image processing job failed');
  // Out of retries (storage/database errors): give the merchant a final answer.
  if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
    db.update(media)
      .set({ status: 'failed', failureReason: 'PROCESSING_ERROR', processedAt: new Date() })
      .where(and(eq(media.id, job.data.mediaId), eq(media.status, 'processing')))
      .catch((e: unknown) => logger.error({ err: e }, 'Marking media failed did not work'));
  }
});

// Hourly housekeeping: expired refresh tokens, email tokens and OTP codes; audit partitions.
const authService = createAuthService({
  db,
  config: authConfig,
  tokens: createTokenService(authConfig.accessTokenSecret),
  breachChecker: createBreachChecker(env),
});
const otpService = createOtpService({
  db,
  redis: queueConnection,
  sms,
  config: authConfig,
});
const access = createAccessService({ db, redis: queueConnection });
const reports = createReportService({ db });
function housekeeping() {
  Promise.all([authService.cleanupExpired(), otpService.cleanupExpired()]).catch((err: unknown) =>
    logger.error({ err }, 'Auth cleanup failed'),
  );
  // Audit log (F04): create upcoming monthly partitions, drop partitions past retention.
  maintainAuditPartitions(db, AUDIT_PARTITION_MONTHS_AHEAD, AUDIT_RETENTION)
    .then((r) => {
      if (r.dropped > 0) logger.info({ dropped: r.dropped }, 'Expired audit partitions dropped');
      // F30 C: rows in the default partition mean a month had no partition (missed maintenance).
      if (r.moved > 0 || r.expired > 0) {
        logger.warn({ ...r }, 'Audit rows moved out of the default partition');
      }
      if (r.remaining > 0) {
        logger.error({ alert: 'audit_default_rows', ...r }, 'Audit rows left in default partition');
      }
    })
    .catch((err: unknown) => logger.error({ err }, 'Audit partition maintenance failed'));
  // Uploads (F07): orphans after 24 h, originals after 7 days.
  if (!(storage instanceof UnconfiguredStorage)) {
    cleanupMedia(db, storage)
      .then((r) => {
        if (r.orphans || r.originals) logger.info(r, 'Media cleanup');
      })
      .catch((err: unknown) => logger.error({ err }, 'Media cleanup failed'));
  }
  // Menu (F08): expired "sold out" marks (the public menu also checks them lazily).
  clearExpiredSoldOut(db)
    .then((ids) => {
      if (ids.length) logger.info({ restaurants: ids.length }, 'Sold-out marks cleared');
    })
    .catch((err: unknown) => logger.error({ err }, 'Sold-out cleanup failed'));
  // Postcodes (F09): monthly refresh from the address provider (and on an empty table).
  maybeSyncPostcodes(db, queueConnection, addressProvider)
    .then((r) => {
      if (r) logger.info(r, 'Postcodes synced');
    })
    .catch((err: unknown) => logger.error({ err }, 'Postcode sync failed'));
  // Carts (F12): 7 days without a change.
  cleanupExpiredCarts(db)
    .then((n) => {
      if (n) logger.info({ carts: n }, 'Expired carts deleted');
    })
    .catch((err: unknown) => logger.error({ err }, 'Cart cleanup failed'));
  // Idempotency keys (F13): remembered for 24 hours.
  cleanupIdempotencyKeys(db)
    .then((n) => {
      if (n) logger.info({ keys: n }, 'Expired idempotency keys deleted');
    })
    .catch((err: unknown) => logger.error({ err }, 'Idempotency key cleanup failed'));
  // D7: terminal grace period (F05).
  runPosGraceCheck(db, access)
    .then((r) => {
      if (r.started || r.expired || r.cleared) logger.info(r, 'POS grace check');
    })
    .catch((err: unknown) => logger.error({ err }, 'POS grace check failed'));
  // F17: shifts a driver forgot to end are ended and flagged for the cash count.
  runShiftAutoEnd(db)
    .then((n) => {
      if (n) logger.info({ shifts: n }, 'Forgotten driver shifts ended');
    })
    .catch((err: unknown) => logger.error({ err }, 'Shift auto-end failed'));
  // F18: alert when more than 5 % of the last hour's messages failed.
  checkNotificationHealth(db).catch((err: unknown) =>
    logger.error({ err }, 'Notification health check failed'),
  );
  // F20: last month's statements, once the month is over (only restaurants that had orders).
  reports
    .generateDue()
    .then((r) => {
      if (r.generated) logger.info(r, 'Monthly statements generated');
    })
    .catch((err: unknown) => logger.error({ err }, 'Statement generation failed'));
  // F22: retention (guest contact data, messages, old events, expired exports) and unfinished deletions.
  runRetentionSweep(db)
    .then((r) => {
      if (Object.values(r).some((n) => n > 0)) logger.info(r, 'Retention sweep');
    })
    .catch((err: unknown) => logger.error({ err }, 'Retention sweep failed'));
  // F25: nightly reconciliation of online payments against the PSP (once a day after 03:00).
  maybeReconcile(db, queueConnection, paymentProviders)
    .then((r) => {
      if (r)
        logger.info({ checked: r.checked, mismatches: r.mismatches.length }, 'Payments reconciled');
    })
    .catch((err: unknown) => logger.error({ err }, 'Payment reconciliation failed'));
  // F23: ratings cover the last 12 months, so old reviews drop out even without new ones.
  refreshAllRatingStats(db).catch((err: unknown) => logger.error({ err }, 'Rating refresh failed'));
}
// F24: terminal transaction import (vendors with a reporting API), then automatic matching.
const terminalProviders = createTerminalProviders(env);
let importRunning = false;
function terminalImport() {
  if (importRunning || stopped || !terminalProviders.names.length) return;
  importRunning = true;
  runTerminalImport(db, terminalProviders, authConfig.encryptionKey)
    .then((r) => {
      if (r.stored || r.failed) logger.info(r, 'Terminal import');
    })
    .catch((err: unknown) => logger.error({ err }, 'Terminal import failed'))
    .finally(() => {
      importRunning = false;
    });
}
const terminalImportTimer = setInterval(terminalImport, IMPORT_INTERVAL_MINUTES * 60_000);
housekeeping();
const cleanupTimer = setInterval(housekeeping, CLEANUP_INTERVAL_MS);

// Every minute: end expired busy pauses so a "resumed" event goes out (F06 §7).
const AUTO_RESUME_INTERVAL_MS = 60 * 1000;
const autoResumeTimer = setInterval(() => {
  if (stopped) return;
  runAutoResume(db)
    .then((count) => {
      if (count > 0) logger.info({ count }, 'Paused restaurants resumed');
    })
    .catch((err: unknown) => logger.error({ err }, 'Auto-resume failed'));
}, AUTO_RESUME_INTERVAL_MS);

// Orders (F14): release scheduled orders, escalate at 3 min, expire at 8 min. Idempotent.
let lifecycleRunning = false;
const lifecycleTimer = setInterval(() => {
  if (lifecycleRunning || stopped) return;
  lifecycleRunning = true;
  runOrderLifecycle(db)
    .then((r) => {
      if (r.released || r.escalated || r.expired) logger.info(r, 'Order lifecycle');
    })
    .catch((err: unknown) => logger.error({ err }, 'Order lifecycle failed'))
    .finally(() => {
      lifecycleRunning = false;
    });
}, LIFECYCLE_SWEEP_MS);

// F25: online orders unpaid when their payment page closed → payment_expired.
let expiryRunning = false;
const paymentExpiryTimer = setInterval(() => {
  if (expiryRunning || stopped || !paymentProviders.names.length) return;
  expiryRunning = true;
  runPaymentExpiry(db, paymentProviders)
    .then((r) => {
      if (r.expired || r.sessions) logger.info(r, 'Online payments expired');
    })
    .catch((err: unknown) => logger.error({ err }, 'Payment expiry failed'))
    .finally(() => {
      expiryRunning = false;
    });
}, PAYMENT_EXPIRY_INTERVAL_MS);

logger.info('Worker started');

onShutdown(async () => {
  stopped = true;
  clearInterval(pulseTimer);
  clearInterval(receiptsTimer);
  clearInterval(relayTimer);
  clearInterval(outboxMetricsTimer);
  clearInterval(cleanupTimer);
  clearInterval(autoResumeTimer);
  clearInterval(lifecycleTimer);
  clearInterval(terminalImportTimer);
  clearInterval(paymentExpiryTimer);
  await Promise.all([domainEventsWorker.close(), imageWorker.close(), notificationsWorker.close()]);
  await Promise.all([domainEvents.close(), imageQueue.close(), notificationsQueue.close()]);
  await pool.end();
  await Promise.all([queueConnection.quit(), workerConnection.quit()]);
});
