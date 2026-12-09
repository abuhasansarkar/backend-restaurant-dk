import { ADMIN_INVITE_EVENTS } from '../../config/admin.js';
import type { Db } from '../../config/db.js';
import { logger } from '../../config/logger.js';
import type { Mailer } from '../../integrations/email/mailer.js';
import { issueAdminInviteToken } from '../../services/admin-users.service.js';
import { adminEmails } from '../../views/emails/admin.emails.js';
import { frontendLink } from '../../views/emails/auth.emails.js';
import type { DomainEventJob } from '../queues.js';

export interface AdminEventDeps {
  db: Db;
  mailer: Mailer;
  appPublicUrl: string;
}

export const ADMIN_EVENT_TYPES = new Set<string>([ADMIN_INVITE_EVENTS.invited]);

/**
 * admin.invited (SA02) → a fresh link token by email (only its hash is stored). A retry issues
 * another token; the last one sent is the one that works.
 */
export async function handleAdminEvent(event: DomainEventJob, deps: AdminEventDeps) {
  const inviteId = event.payload.inviteId;
  if (typeof inviteId !== 'string') return;
  const issued = await issueAdminInviteToken(deps.db, inviteId);
  if (!issued) {
    logger.info({ inviteId }, 'Admin invite not sent (accepted, withdrawn or expired)');
    return;
  }
  const { invite, token } = issued;
  await deps.mailer.send({
    to: invite.email,
    ...adminEmails.invite(
      invite.locale,
      invite.role,
      invite.firstName,
      frontendLink(deps.appPublicUrl, invite.locale, '/admin-invite', token),
    ),
  });
}
