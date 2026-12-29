import type { EmailMessage } from '../../integrations/email/mailer.js';
import type { Locale } from '../../models/users.js';
import { INVITE_TTL_HOURS } from '../../config/staff.js';

/** Staff invitation texts, da/en (F15 §12). F18 moves them into editable templates. */
type Email = Omit<EmailMessage, 'to'>;

export const staffMessages = {
  inviteSms(locale: Locale, place: string, link: string): string {
    return locale === 'da'
      ? `Restaurant DK: ${place} har inviteret dig som medarbejder. Opret din adgang her (${INVITE_TTL_HOURS} timer): ${link}`
      : `Restaurant DK: ${place} invited you to join their staff. Set up your access here (${INVITE_TTL_HOURS} hours): ${link}`;
  },

  inviteEmail(locale: Locale, place: string, firstName: string | null, link: string): Email {
    return locale === 'da'
      ? {
          subject: `Invitation fra ${place}`,
          text: `Hej${firstName ? ` ${firstName}` : ''}\n\n${place} har inviteret dig som medarbejder på Restaurant DK.\n\nOpret din adgang her (linket virker i ${INVITE_TTL_HOURS} timer):\n${link}\n\nKender du ikke ${place}, kan du se bort fra denne e-mail.\n— Restaurant DK`,
        }
      : {
          subject: `Invitation from ${place}`,
          text: `Hi${firstName ? ` ${firstName}` : ''}\n\n${place} invited you to join their staff on Restaurant DK.\n\nSet up your access here (the link works for ${INVITE_TTL_HOURS} hours):\n${link}\n\nIf you do not know ${place}, you can ignore this email.\n— Restaurant DK`,
        };
  },
};
