import { expoEnabled } from '../config/mobile-features.js';
import { nativeTargets, sendNative } from './native.service.js';
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { Db } from '../config/db.js';
import { logger } from '../config/logger.js';
import {
  FAILURE_ALERT_MIN,
  FAILURE_ALERT_RATE,
  IN_APP_PAGE_SIZE,
  NOTIFICATION_EVENTS,
  PUSH_SUBSCRIPTIONS_PER_OWNER,
  PUSH_TTL_SECONDS,
  preferencesOf,
  type NotificationChannel,
  type NotificationPreferences,
} from '../config/notifications.js';
import type { Mailer } from '../integrations/email/mailer.js';
import type { PushProvider } from '../integrations/push/push-provider.js';
import type { SmsProvider } from '../integrations/sms/sms-provider.js';
import {
  notifications,
  notificationTemplates,
  pushSubscriptions,
  type Notification,
  type NotificationTemplateOverride,
} from '../models/notifications.js';
import { users, type Locale } from '../models/users.js';
import type { RealtimeEmitter } from '../realtime/emitter.js';
import { ROOMS } from '../realtime/socket.js';
import { sha256 } from '../utils/crypto.js';
import { decodeCursor, encodeCursor } from '../utils/cursor.js';
import { AppError, Errors } from '../utils/errors.js';
import {
  isTemplateKey,
  TEMPLATE_KEYS,
  TEMPLATES,
  type TemplateDef,
  type TemplateKey,
  type TemplateText,
} from '../views/notifications/templates.js';
import { recordAudit, type AuditContext } from './audit.service.js';
import {
  emailHtml,
  emailText,
  renderTemplate,
  smsLength,
  validateTemplateText,
} from './notification-render.js';

/*
 * Notifications (F18). A domain event becomes planned messages (one per channel and recipient);
 * each is stored once (`event_key, channel, recipient` unique) and then delivered, in the worker
 * through the `notifications` queue (5 attempts, backoff). Retrying an event or a send job never
 * sends twice: a message that is `sent` is not sent again.
 */

export interface PlannedNotification {
  channel: NotificationChannel;
  /** email · E.164 phone · `user:{id}` / `guest:{hash}` for push and in-app. */
  recipient: string;
  userId: string | null;
  templateKey: TemplateKey;
  locale: Locale;
  /** Template variables, plus `url` (an app path) for push and in-app. */
  payload: Record<string, string>;
}

export interface NotifierDeps {
  db: Db;
  mailer: Mailer;
  sms: SmsProvider;
  push: PushProvider;
  realtime: RealtimeEmitter | null;
  /** Company name, CVR and address for the email footer. */
  legalFooter: readonly string[];
  /** The worker queues send jobs; without it (tests, admin test sends) delivery runs inline. */
  enqueue?: (rows: readonly Notification[]) => Promise<void>;
}

export const pushKeyForUser = (userId: string) => `user:${userId}`;
export const pushKeyForGuest = (phone: string) => `guest:${sha256(phone)}`;

export const NotificationErrors = {
  templateNotFound: () => Errors.notFound('Template'),
  invalidTemplate: (errors: string[]) =>
    new AppError('TEMPLATE_INVALID', 400, 'The template cannot be saved', { errors }),
  noTestRecipient: (channel: string) =>
    new AppError(
      'NO_TEST_RECIPIENT',
      409,
      'Your account has nothing to send this channel to (verified phone, email or push)',
      { channel },
    ),
};

/** The text to send: the admin's active override, else the built-in default. */
export async function resolveTemplate(
  db: Db,
  key: TemplateKey,
  channel: NotificationChannel,
  locale: Locale,
): Promise<{ text: TemplateText; version: number; overridden: boolean } | null> {
  const def = (TEMPLATES[key] as TemplateDef).channels[channel]?.[locale];
  if (!def) return null;
  const [override] = await db
    .select()
    .from(notificationTemplates)
    .where(
      and(
        eq(notificationTemplates.key, key),
        eq(notificationTemplates.channel, channel),
        eq(notificationTemplates.locale, locale),
        eq(notificationTemplates.active, true),
      ),
    )
    .limit(1);
  if (override) {
    return {
      text: { body: override.body, ...(override.subject ? { subject: override.subject } : {}) },
      version: override.version,
      overridden: true,
    };
  }
  return { text: def, version: 0, overridden: false };
}

const pushOwner = (recipient: string) =>
  recipient.startsWith('user:')
    ? eq(pushSubscriptions.userId, recipient.slice(5))
    : eq(pushSubscriptions.guestKey, recipient.slice(6));

/** Whether this user or guest has a browser to push to (else key events fall back to SMS). */
export async function hasPushSubscription(db: Db, recipient: string) {
  const [row] = await db
    .select({ id: pushSubscriptions.id })
    .from(pushSubscriptions)
    .where(pushOwner(recipient))
    .limit(1);
  return (
    !!row ||
    (expoEnabled() &&
      recipient.startsWith('user:') &&
      (await nativeTargets(db, recipient.slice(5)).limit(1)).length > 0)
  );
}

export function createNotifier(deps: NotifierDeps) {
  const { db } = deps;

  /** Stores the planned messages (duplicates are ignored) and starts their delivery. */
  async function dispatch(eventKey: string, planned: readonly PlannedNotification[]) {
    if (planned.length) {
      await db
        .insert(notifications)
        .values(planned.map((p) => ({ ...p, eventKey })))
        .onConflictDoNothing();
    }
    // New rows, and ones a crashed earlier attempt left queued or failed (retried event).
    const pending = await db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.eventKey, eventKey),
          inArray(notifications.status, ['queued', 'failed']),
        ),
      );
    if (!pending.length) return [];
    if (deps.enqueue) {
      await deps.enqueue(pending);
    } else {
      for (const n of pending) {
        await deliver(n.id).catch((err: unknown) =>
          logger.warn({ err, notificationId: n.id }, 'Notification failed'),
        );
      }
    }
    return pending;
  }

  async function markSent(n: Notification, status: 'sent' | 'skipped', providerMessageId?: string) {
    const now = new Date();
    const [row] = await db
      .update(notifications)
      .set({
        status,
        attempts: n.attempts + 1,
        error: null,
        sentAt: status === 'sent' ? now : null,
        providerMessageId: providerMessageId ?? null,
      })
      .where(eq(notifications.id, n.id))
      .returning();
    return row!;
  }

  async function sendPush(n: Notification, title: string, body: string) {
    const subs = await db.select().from(pushSubscriptions).where(pushOwner(n.recipient));
    let sent = n.recipient.startsWith('user:')
      ? await sendNative(db, n.recipient.slice(5), n.id, n.payload.url)
      : 0;
    for (const sub of subs) {
      const result = await deps.push.send(
        sub,
        {
          title,
          body,
          ...(n.payload.url ? { url: n.payload.url } : {}),
          tag: `${n.templateKey}:${n.payload.orderNumber ?? n.id}`,
        },
        PUSH_TTL_SECONDS,
      );
      if (result === 'gone') {
        await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, sub.id));
      } else {
        sent += 1;
        await db
          .update(pushSubscriptions)
          .set({ lastUsedAt: new Date() })
          .where(eq(pushSubscriptions.id, sub.id));
      }
    }
    return sent;
  }

  /** Sends one stored message. Already sent: nothing happens. Errors are stored and rethrown. */
  async function deliver(id: string): Promise<Notification> {
    const [n] = await db.select().from(notifications).where(eq(notifications.id, id)).limit(1);
    if (!n) throw Errors.notFound('Notification');
    if (n.status === 'sent' || n.status === 'skipped' || n.status === 'delivered') return n;
    try {
      const template = await resolveTemplate(db, n.templateKey as TemplateKey, n.channel, n.locale);
      if (!template) return await markSent(n, 'skipped');
      const { subject, body } = renderTemplate(template.text, n.payload);
      switch (n.channel) {
        case 'email':
          await deps.mailer.send({
            to: n.recipient,
            subject: subject ?? '',
            text: emailText(body, deps.legalFooter),
            html: emailHtml(subject ?? '', body, deps.legalFooter),
          });
          return await markSent(n, 'sent');
        case 'sms':
          await deps.sms.send({ to: n.recipient, text: body });
          return await markSent(n, 'sent');
        case 'push': {
          const sent = await sendPush(n, subject ?? '', body);
          return await markSent(n, sent > 0 ? 'sent' : 'skipped');
        }
        case 'in_app': {
          const row = await markSent(n, 'sent');
          if (n.userId) {
            deps.realtime?.emit(ROOMS.user(n.userId), NOTIFICATION_EVENTS.created, {
              id: n.id,
              title: subject ?? '',
              body,
              url: n.payload.url ?? null,
              createdAt: n.createdAt.toISOString(),
            });
          }
          return row;
        }
      }
    } catch (err) {
      await db
        .update(notifications)
        .set({
          status: 'failed',
          attempts: n.attempts + 1,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
        })
        .where(eq(notifications.id, n.id));
      throw err;
    }
  }

  return { dispatch, deliver };
}

export type Notifier = ReturnType<typeof createNotifier>;

/**
 * F18 §9: more than 5 % of the last hour's messages failed (with at least 20 messages) → an
 * error log, which the error tracker turns into an alert.
 */
export async function checkNotificationHealth(db: Db, now = new Date()) {
  const since = new Date(now.getTime() - 3_600_000);
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      failed: sql<number>`(count(*) filter (where ${notifications.status} = 'failed'))::int`,
    })
    .from(notifications)
    .where(sql`${notifications.createdAt} >= ${since.toISOString()}::timestamptz`);
  const total = Number(row?.total ?? 0);
  const failed = Number(row?.failed ?? 0);
  const rate = total ? failed / total : 0;
  const alert = total >= FAILURE_ALERT_MIN && rate > FAILURE_ALERT_RATE;
  if (alert) logger.error({ total, failed, rate }, 'Notification failure rate above 5 %');
  return { total, failed, rate, alert };
}

// ---------- the person's own: in-app messages and push subscriptions ----------

export type PushOwner = { kind: 'user'; userId: string } | { kind: 'guest'; phone: string };

export function createNotificationService({ db }: { db: Db }) {
  const ownerWhere = (owner: PushOwner) =>
    owner.kind === 'user'
      ? eq(pushSubscriptions.userId, owner.userId)
      : eq(pushSubscriptions.guestKey, sha256(owner.phone));

  async function inAppText(n: Notification) {
    const template = await resolveTemplate(db, n.templateKey as TemplateKey, 'in_app', n.locale);
    return template ? renderTemplate(template.text, n.payload) : { subject: '', body: '' };
  }

  async function unreadCount(userId: string) {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, userId),
          eq(notifications.channel, 'in_app'),
          isNull(notifications.readAt),
        ),
      );
    return Number(row?.n ?? 0);
  }

  return {
    /** Saves (or moves to this owner) a browser's subscription; keeps the newest 10. */
    async subscribe(
      owner: PushOwner,
      input: { endpoint: string; keys: { p256dh: string; auth: string } },
      userAgent: string | null,
    ) {
      const values = {
        userId: owner.kind === 'user' ? owner.userId : null,
        guestKey: owner.kind === 'guest' ? sha256(owner.phone) : null,
        endpoint: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        userAgent: userAgent?.slice(0, 300) ?? null,
      };
      const [sub] = await db
        .insert(pushSubscriptions)
        .values(values)
        .onConflictDoUpdate({
          target: pushSubscriptions.endpoint,
          set: { ...values, createdAt: new Date(), lastUsedAt: null },
        })
        .returning();
      const mine = await db
        .select({ id: pushSubscriptions.id })
        .from(pushSubscriptions)
        .where(ownerWhere(owner))
        .orderBy(desc(pushSubscriptions.createdAt));
      const extra = mine.slice(PUSH_SUBSCRIPTIONS_PER_OWNER).map((r) => r.id);
      if (extra.length)
        await db
          .delete(pushSubscriptions)
          .where(and(ownerWhere(owner), inArray(pushSubscriptions.id, extra)));
      return sub!;
    },

    async browserStatus(
      owner: PushOwner,
      input: { endpoint: string; keys: { p256dh: string; auth: string } },
    ) {
      const [row] = await db
        .select({ id: pushSubscriptions.id })
        .from(pushSubscriptions)
        .where(
          and(
            ownerWhere(owner),
            eq(pushSubscriptions.endpoint, input.endpoint),
            eq(pushSubscriptions.p256dh, input.keys.p256dh),
            eq(pushSubscriptions.auth, input.keys.auth),
          ),
        )
        .limit(1);
      return { id: row?.id ?? null };
    },

    async pushMetrics() {
      const since = new Date(Date.now() - 86400000).toISOString();
      const [web] = await db
        .select({
          registered: sql<number>`count(*)::int`,
          used: sql<number>`(count(*) filter(where ${pushSubscriptions.lastUsedAt} >= ${since}))::int`,
        })
        .from(pushSubscriptions);
      const rows = await db
        .select({ status: notifications.status, total: sql<number>`count(*)::int` })
        .from(notifications)
        .where(and(eq(notifications.channel, 'push'), sql`${notifications.createdAt} >= ${since}`))
        .groupBy(notifications.status);
      const counts = { queued: 0, sent: 0, failed: 0, skipped: 0, delivered: 0 };
      for (const r of rows) counts[r.status] = r.total;
      return { registered: web?.registered ?? 0, used: web?.used ?? 0, ...counts };
    },

    async unsubscribe(owner: PushOwner, id: string) {
      const rows = await db
        .delete(pushSubscriptions)
        .where(and(eq(pushSubscriptions.id, id), ownerWhere(owner)))
        .returning({ id: pushSubscriptions.id });
      if (!rows.length) throw Errors.notFound('Push subscription');
    },

    /** The signed-in person's in-app messages, newest first, 30 per page. */
    async list(userId: string, cursor?: string) {
      const pos = cursor ? decodeCursor(cursor) : null;
      const rows = await db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.userId, userId),
            eq(notifications.channel, 'in_app'),
            pos
              ? or(
                  lt(notifications.createdAt, pos.createdAt),
                  and(eq(notifications.createdAt, pos.createdAt), lt(notifications.id, pos.id)),
                )
              : undefined,
          ),
        )
        .orderBy(desc(notifications.createdAt), desc(notifications.id))
        .limit(IN_APP_PAGE_SIZE + 1);
      const page = rows.slice(0, IN_APP_PAGE_SIZE);
      const items = await Promise.all(page.map(async (n) => ({ row: n, ...(await inAppText(n)) })));
      return {
        items,
        unread: await unreadCount(userId),
        nextCursor: rows.length > IN_APP_PAGE_SIZE ? encodeCursor(page.at(-1)!) : null,
      };
    },

    async markRead(
      userId: string,
      input: { ids?: string[] | undefined; all?: boolean | undefined },
    ) {
      const rows = await db
        .update(notifications)
        .set({ readAt: new Date() })
        .where(
          and(
            eq(notifications.userId, userId),
            eq(notifications.channel, 'in_app'),
            isNull(notifications.readAt),
            input.all ? undefined : inArray(notifications.id, input.ids ?? []),
          ),
        )
        .returning({ id: notifications.id });
      return { updated: rows.length, unread: await unreadCount(userId) };
    },

    /** M20: the signed-in user's alert switches (defaults filled in). */
    async preferences(userId: string): Promise<NotificationPreferences> {
      const [row] = await db
        .select({ prefs: users.notificationPrefs })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (!row) throw Errors.notFound('User');
      return preferencesOf(row.prefs);
    },

    /** M20: changes only the keys sent; returns the full set. */
    async setPreferences(
      userId: string,
      input: Partial<NotificationPreferences>,
    ): Promise<NotificationPreferences> {
      const changes = Object.fromEntries(
        Object.entries(input).filter(([, v]) => v !== undefined),
      ) as Partial<NotificationPreferences>;
      const [row] = await db
        .update(users)
        .set({
          notificationPrefs: sql`${users.notificationPrefs} || ${JSON.stringify(changes)}::jsonb`,
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId))
        .returning({ prefs: users.notificationPrefs });
      if (!row) throw Errors.notFound('User');
      return preferencesOf(row.prefs);
    },
  };
}

export type NotificationService = ReturnType<typeof createNotificationService>;

// ---------- admin: template overrides ----------

const findDef = (key: string, channel: NotificationChannel, locale: Locale) => {
  if (!isTemplateKey(key)) throw NotificationErrors.templateNotFound();
  const def = TEMPLATES[key] as TemplateDef;
  const text = def.channels[channel]?.[locale];
  if (!text) throw NotificationErrors.templateNotFound();
  return { key, def, text };
};

export interface TemplateView {
  key: TemplateKey;
  channel: NotificationChannel;
  locale: Locale;
  description: string;
  variables: readonly string[];
  sample: Record<string, string>;
  default: TemplateText;
  override: NotificationTemplateOverride | null;
}

export function createTemplateAdminService({ db, notifier }: { db: Db; notifier: Notifier }) {
  async function overrideOf(key: string, channel: NotificationChannel, locale: Locale) {
    const [row] = await db
      .select()
      .from(notificationTemplates)
      .where(
        and(
          eq(notificationTemplates.key, key),
          eq(notificationTemplates.channel, channel),
          eq(notificationTemplates.locale, locale),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async function view(key: string, channel: NotificationChannel, locale: Locale) {
    const found = findDef(key, channel, locale);
    return {
      key: found.key,
      channel,
      locale,
      description: found.def.description,
      variables: found.def.variables,
      sample: found.def.sample,
      default: found.text,
      override: await overrideOf(key, channel, locale),
    } satisfies TemplateView;
  }

  return {
    /** Every template × channel × language, and whether an admin changed it. */
    async list() {
      const overrides = await db
        .select()
        .from(notificationTemplates)
        .orderBy(asc(notificationTemplates.key));
      const byId = new Map(overrides.map((o) => [`${o.key}|${o.channel}|${o.locale}`, o]));
      return TEMPLATE_KEYS.map((key) => {
        const def = TEMPLATES[key] as TemplateDef;
        return {
          key,
          description: def.description,
          variables: def.variables,
          channels: Object.entries(def.channels).flatMap(([channel, locales]) =>
            Object.keys(locales).map((locale) => {
              const o = byId.get(`${key}|${channel}|${locale}`);
              return {
                channel: channel as NotificationChannel,
                locale: locale as Locale,
                overridden: !!o?.active,
                version: o?.version ?? 0,
              };
            }),
          ),
        };
      });
    },

    view,

    async save(
      key: string,
      channel: NotificationChannel,
      locale: Locale,
      input: { subject?: string | undefined; body: string; active?: boolean | undefined },
      audit: AuditContext,
    ) {
      const { def } = findDef(key, channel, locale);
      const text: TemplateText = {
        body: input.body,
        ...(input.subject !== undefined ? { subject: input.subject } : {}),
      };
      const { errors, warnings } = validateTemplateText(def, channel, text);
      if (errors.length) throw NotificationErrors.invalidTemplate(errors);
      const before = await overrideOf(key, channel, locale);
      await db.transaction(async (tx) => {
        await tx
          .insert(notificationTemplates)
          .values({
            key,
            channel,
            locale,
            subject: input.subject ?? null,
            body: input.body,
            active: input.active ?? true,
            updatedBy: audit.actorUserId ?? null,
          })
          .onConflictDoUpdate({
            target: [
              notificationTemplates.key,
              notificationTemplates.channel,
              notificationTemplates.locale,
            ],
            set: {
              subject: input.subject ?? null,
              body: input.body,
              active: input.active ?? true,
              version: sql`${notificationTemplates.version} + 1`,
              updatedBy: audit.actorUserId ?? null,
            },
          });
        await recordAudit(tx, audit, {
          action: 'notification_template.saved',
          entity: 'notification_template',
          entityId: `${key}/${channel}/${locale}`,
          before: before
            ? { subject: before.subject, body: before.body, active: before.active }
            : null,
          after: { subject: input.subject ?? null, body: input.body, active: input.active ?? true },
        });
      });
      return { ...(await view(key, channel, locale)), warnings };
    },

    /** Back to the built-in text. */
    async reset(key: string, channel: NotificationChannel, locale: Locale, audit: AuditContext) {
      findDef(key, channel, locale);
      await db.transaction(async (tx) => {
        const rows = await tx
          .delete(notificationTemplates)
          .where(
            and(
              eq(notificationTemplates.key, key),
              eq(notificationTemplates.channel, channel),
              eq(notificationTemplates.locale, locale),
            ),
          )
          .returning();
        if (rows.length) {
          await recordAudit(tx, audit, {
            action: 'notification_template.reset',
            entity: 'notification_template',
            entityId: `${key}/${channel}/${locale}`,
            before: { subject: rows[0]!.subject, body: rows[0]!.body },
          });
        }
      });
      return view(key, channel, locale);
    },

    /** Renders a draft (or the current text) with the sample values or given ones. */
    async preview(
      key: string,
      channel: NotificationChannel,
      locale: Locale,
      input: {
        subject?: string | undefined;
        body?: string | undefined;
        variables?: Record<string, string> | undefined;
      },
      legalFooter: readonly string[],
    ) {
      const { def } = findDef(key, channel, locale);
      const current = (await resolveTemplate(db, key as TemplateKey, channel, locale))!.text;
      const text: TemplateText = {
        body: input.body ?? current.body,
        ...((input.subject ?? current.subject) !== undefined
          ? { subject: input.subject ?? current.subject! }
          : {}),
      };
      const { errors, warnings } = validateTemplateText(def, channel, text);
      const rendered = renderTemplate(text, { ...def.sample, ...input.variables });
      return {
        subject: rendered.subject ?? null,
        body: rendered.body,
        html:
          channel === 'email'
            ? emailHtml(rendered.subject ?? '', rendered.body, legalFooter)
            : null,
        sms: channel === 'sms' ? smsLength(rendered.body) : null,
        errors,
        warnings,
      };
    },

    /** Sends the current text with sample values to the admin themself. */
    async testSend(
      key: string,
      channel: NotificationChannel,
      locale: Locale,
      admin: { userId: string; email: string | null; phone: string | null },
    ) {
      const { def } = findDef(key, channel, locale);
      const recipient =
        channel === 'email'
          ? admin.email
          : channel === 'sms'
            ? admin.phone
            : pushKeyForUser(admin.userId);
      if (!recipient) throw NotificationErrors.noTestRecipient(channel);
      const eventKey = `test:${randomUUID()}`;
      const [row] = await notifier.dispatch(eventKey, [
        {
          channel,
          recipient,
          userId: admin.userId,
          templateKey: key as TemplateKey,
          locale,
          payload: { ...def.sample },
        },
      ]);
      const [after] = await db
        .select()
        .from(notifications)
        .where(eq(notifications.id, row!.id))
        .limit(1);
      return after!;
    },
  };
}

export type TemplateAdminService = ReturnType<typeof createTemplateAdminService>;
