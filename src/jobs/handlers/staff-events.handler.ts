import { inArray } from 'drizzle-orm';
import type { Db } from '../../config/db.js';
import { logger } from '../../config/logger.js';
import type { Mailer } from '../../integrations/email/mailer.js';
import type { SmsProvider } from '../../integrations/sms/sms-provider.js';
import { restaurants } from '../../models/merchants.js';
import type { RealtimeEmitter } from '../../realtime/emitter.js';
import { ROOMS } from '../../realtime/socket.js';
import { MEMBERSHIP_EVENTS } from '../../services/membership.service.js';
import { issueInviteToken, markInviteSent, STAFF_EVENTS } from '../../services/staff.service.js';
import { frontendLink } from '../../views/emails/auth.emails.js';
import { staffMessages } from '../../views/emails/staff.messages.js';
import type { DomainEventJob } from '../queues.js';

export interface StaffEventDeps {
  db: Db;
  mailer: Mailer;
  sms: SmsProvider;
  appPublicUrl: string;
  realtime: RealtimeEmitter | null;
}

export const STAFF_EVENT_TYPES = new Set<string>([STAFF_EVENTS.invited, MEMBERSHIP_EVENTS.changed]);

/** Membership changes after which open sockets must reconnect (and re-check their rooms). */
const KICK_ON = new Set(['deactivated', 'removed', 'roles_changed', 'owner_revoked']);

/**
 * staff.invited → a fresh link token (only its hash is stored) by SMS and/or email. A retry
 * issues another token; the last one sent is the one that works.
 * membership.changed → close the person's sockets on every API instance (F15 §3).
 */
export async function handleStaffEvent(event: DomainEventJob, deps: StaffEventDeps) {
  const p = event.payload;
  if (event.eventType === MEMBERSHIP_EVENTS.changed) {
    if (deps.realtime && typeof p.userId === 'string' && KICK_ON.has(String(p.change))) {
      deps.realtime.disconnect(ROOMS.user(p.userId));
    }
    return;
  }

  if (typeof p.inviteId !== 'string') return;
  const issued = await issueInviteToken(deps.db, p.inviteId);
  if (!issued) {
    logger.info({ inviteId: p.inviteId }, 'Invite not sent (accepted, withdrawn or expired)');
    return;
  }
  const { invite, token } = issued;
  // The restaurant name means more to staff than the company's legal name.
  const ids = [...new Set(invite.roles.map((g) => g.restaurantId))];
  const names = ids.length
    ? await deps.db
        .select({ name: restaurants.name })
        .from(restaurants)
        .where(inArray(restaurants.id, ids))
    : [];
  const place = names.map((n) => n.name).sort()[0] ?? 'En restaurant';
  const link = frontendLink(deps.appPublicUrl, invite.locale, '/staff/invite', token);

  if (invite.phoneE164) {
    await deps.sms.send({
      to: invite.phoneE164,
      text: staffMessages.inviteSms(invite.locale, place, link),
    });
  }
  if (invite.email) {
    await deps.mailer.send({
      to: invite.email,
      ...staffMessages.inviteEmail(invite.locale, place, invite.firstName, link),
    });
  }
  await markInviteSent(deps.db, invite.id);
}
