import type { EmailMessage } from '../../integrations/email/mailer.js';
import type { Locale } from '../../models/users.js';

/**
 * Auth email texts (da/en). F18 moves these into editable notification templates; until then they
 * live here. Footer: company details are added before launch (legal requirement, F18 checklist).
 */
type Email = Omit<EmailMessage, 'to'>;

const footer: Record<Locale, string> = {
  da: '\n\nHar du ikke bedt om dette, kan du se bort fra denne e-mail.\n— Restaurant DK',
  en: '\n\nIf you did not request this, you can ignore this email.\n— Restaurant DK',
};

/** Frontend links: Danish is the default locale without a prefix, English uses /en. */
export function frontendLink(base: string, locale: Locale, path: string, token: string): string {
  const prefix = locale === 'da' ? '' : `/${locale}`;
  return `${base}${prefix}${path}?token=${encodeURIComponent(token)}`;
}

export const authEmails = {
  /** The link (24 hours) and the same check as a 6-digit code to type in (30 minutes). */
  verifyEmail(locale: Locale, link: string, code: string): Email {
    return locale === 'da'
      ? {
          subject: `${code} er din kode til Restaurant DK`,
          text: `Velkommen til Restaurant DK!\n\nBekræft din e-mailadresse her (linket virker i 24 timer):\n${link}\n\nEller skriv denne kode i appen (den virker i 30 minutter):\n${code}\n\nDel ikke koden med andre.${footer.da}`,
        }
      : {
          subject: `${code} is your Restaurant DK code`,
          text: `Welcome to Restaurant DK!\n\nConfirm your email address here (the link works for 24 hours):\n${link}\n\nOr enter this code in the app (it works for 30 minutes):\n${code}\n\nDo not share the code.${footer.en}`,
        };
  },

  resetPassword(locale: Locale, link: string): Email {
    return locale === 'da'
      ? {
          subject: 'Nulstil din adgangskode',
          text: `Vælg en ny adgangskode her (linket virker i 1 time):\n${link}${footer.da}`,
        }
      : {
          subject: 'Reset your password',
          text: `Choose a new password here (the link works for 1 hour):\n${link}${footer.en}`,
        };
  },

  registerExisting(locale: Locale, resetLink: string): Email {
    return locale === 'da'
      ? {
          subject: 'Du har allerede en konto',
          text: `Nogen forsøgte at oprette en konto med din e-mailadresse, men du har allerede en konto.\n\nHar du glemt din adgangskode, kan du nulstille den her (1 time):\n${resetLink}${footer.da}`,
        }
      : {
          subject: 'You already have an account',
          text: `Someone tried to create an account with your email address, but you already have one.\n\nIf you forgot your password, reset it here (1 hour):\n${resetLink}${footer.en}`,
        };
  },
};
