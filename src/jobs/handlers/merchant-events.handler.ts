import { and, eq } from 'drizzle-orm';
import type { Db } from '../../config/db.js';
import { logger } from '../../config/logger.js';
import type { Mailer } from '../../integrations/email/mailer.js';
import type { SmsProvider } from '../../integrations/sms/sms-provider.js';
import { merchantMemberships, merchants } from '../../models/merchants.js';
import { merchantApplications, posDevices } from '../../models/onboarding.js';
import { users, type User } from '../../models/users.js';
import { MERCHANT_EVENTS } from '../../services/onboarding.service.js';
import { merchantEmails, merchantSms } from '../../views/emails/merchant.emails.js';
import type { DomainEventJob } from '../queues.js';

export interface MerchantEventDeps {
  db: Db;
  mailer: Mailer;
  sms: SmsProvider;
  appPublicUrl: string;
  salesInbox: string;
}

export const MERCHANT_EVENT_TYPES = new Set<string>(Object.values(MERCHANT_EVENTS));

const dateDa = (iso: string) =>
  new Intl.DateTimeFormat('da-DK', { dateStyle: 'long', timeZone: 'Europe/Copenhagen' }).format(
    new Date(iso),
  );

async function owners(db: Db, merchantId: string): Promise<User[]> {
  const rows = await db
    .select({ user: users })
    .from(merchantMemberships)
    .innerJoin(users, eq(users.id, merchantMemberships.userId))
    .where(
      and(
        eq(merchantMemberships.merchantId, merchantId),
        eq(merchantMemberships.isOwner, true),
        eq(merchantMemberships.status, 'active'),
      ),
    );
  return rows.map((r) => r.user).filter((u) => u.status === 'active');
}

/**
 * Merchant lifecycle notifications (F05 §7). At-least-once delivery: a retried job may send an
 * email twice, which is acceptable for these messages.
 */
export async function handleMerchantEvent(event: DomainEventJob, deps: MerchantEventDeps) {
  const merchantId = event.payload.merchantId;
  if (typeof merchantId !== 'string') return;
  const [merchant] = await deps.db
    .select()
    .from(merchants)
    .where(eq(merchants.id, merchantId))
    .limit(1);
  if (!merchant) return;
  const base = deps.appPublicUrl;
  const name = merchant.legalName;

  const toOwners = async (build: (owner: User) => { subject: string; text: string }) => {
    for (const owner of await owners(deps.db, merchantId)) {
      if (owner.email) await deps.mailer.send({ to: owner.email, ...build(owner) });
    }
  };

  switch (event.eventType) {
    case MERCHANT_EVENTS.applied: {
      const link = `${base}/admin/merchant-applications/${String(event.payload.applicationId)}`;
      await deps.mailer.send({
        to: deps.salesInbox,
        ...merchantEmails.applied(name, merchant.cvr, link, merchant.cvrVerified),
      });
      return;
    }
    case MERCHANT_EVENTS.posClaimed: {
      const [device] = await deps.db
        .select()
        .from(posDevices)
        .where(eq(posDevices.id, String(event.payload.posDeviceId)))
        .limit(1);
      if (!device) return;
      await deps.mailer.send({
        to: deps.salesInbox,
        ...merchantEmails.posClaimed(
          name,
          device.serialNo,
          `${base}/admin/merchants/${merchantId}`,
        ),
      });
      return;
    }
    case MERCHANT_EVENTS.approved: {
      for (const owner of await owners(deps.db, merchantId)) {
        const prefix = owner.locale === 'da' ? '' : `/${owner.locale}`;
        if (owner.email) {
          await deps.mailer.send({
            to: owner.email,
            ...merchantEmails.approved(owner.locale, name, `${base}${prefix}/merchant`),
          });
        }
        if (owner.phoneE164 && owner.phoneVerifiedAt) {
          await deps.sms.send({
            to: owner.phoneE164,
            text: merchantSms.approved(owner.locale, name),
          });
        }
      }
      return;
    }
    case MERCHANT_EVENTS.rejected: {
      // The applicant is no longer a member after a rejection: find them via the application.
      const [row] = await deps.db
        .select({ application: merchantApplications, user: users })
        .from(merchantApplications)
        .innerJoin(users, eq(users.id, merchantApplications.submittedBy))
        .where(eq(merchantApplications.id, String(event.payload.applicationId)))
        .limit(1);
      if (!row?.user.email) return;
      await deps.mailer.send({
        to: row.user.email,
        ...merchantEmails.rejected(row.user.locale, name, row.application.reason ?? ''),
      });
      return;
    }
    case MERCHANT_EVENTS.posGraceStarted: {
      const deadline = dateDa(String(event.payload.deadline));
      await toOwners((o) => merchantEmails.posGraceStarted(o.locale, name, deadline));
      return;
    }
    case MERCHANT_EVENTS.posGraceExpired:
      await toOwners((o) => merchantEmails.posGraceExpired(o.locale, name));
      return;
    case MERCHANT_EVENTS.suspended:
      await toOwners((o) => merchantEmails.suspended(o.locale, name));
      return;
    case MERCHANT_EVENTS.reinstated:
      await toOwners((o) => merchantEmails.reinstated(o.locale, name));
      return;
    default:
      logger.debug({ eventType: event.eventType }, 'Unhandled merchant event');
  }
}
