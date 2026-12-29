import { ADMIN_INVITE_TTL_HOURS } from '../../config/admin.js';
import type { EmailMessage } from '../../integrations/email/mailer.js';
import type { AdminRole, Locale } from '../../models/users.js';

type Email = Omit<EmailMessage, 'to'>;

const ROLE = {
  da: { super: 'superadministrator', support: 'support', sales: 'salg' },
  en: { super: 'super admin', support: 'support', sales: 'sales' },
} as const;

/** SA02: the admin invitation (da/en). */
export const adminEmails = {
  invite(locale: Locale, role: AdminRole, firstName: string | null, link: string): Email {
    return locale === 'da'
      ? {
          subject: 'Invitation til Restaurant DK administration',
          text: `Hej${firstName ? ` ${firstName}` : ''}\n\nDu er inviteret som administrator (${ROLE.da[role]}) på Restaurant DK.\n\nÅbn linket for at sætte en godkendelsesapp op og vælge din adgangskode (linket virker i ${ADMIN_INVITE_TTL_HOURS} timer):\n${link}\n\nVenter du ikke denne invitation, så se bort fra e-mailen og giv os besked.\n— Restaurant DK`,
        }
      : {
          subject: 'Invitation to Restaurant DK administration',
          text: `Hi${firstName ? ` ${firstName}` : ''}\n\nYou have been invited as an administrator (${ROLE.en[role]}) on Restaurant DK.\n\nOpen the link to set up an authenticator app and choose your password (the link works for ${ADMIN_INVITE_TTL_HOURS} hours):\n${link}\n\nIf you did not expect this invitation, ignore this email and let us know.\n— Restaurant DK`,
        };
  },
};
