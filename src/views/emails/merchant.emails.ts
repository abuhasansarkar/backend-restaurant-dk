import type { EmailMessage } from '../../integrations/email/mailer.js';
import type { Locale } from '../../models/users.js';

type Email = Omit<EmailMessage, 'to'>;
const sign: Record<Locale, string> = { da: '\n\n— Restaurant DK', en: '\n\n— Restaurant DK' };

/** Merchant lifecycle emails (F05 §7). F18 moves them into editable templates. */
export const merchantEmails = {
  /** Internal (sales inbox), English. */
  applied(name: string, cvr: string, link: string, cvrVerified: boolean): Email {
    return {
      subject: `New merchant application: ${name} (CVR ${cvr})`,
      text: `${name} (CVR ${cvr}) applied to join Restaurant DK.${cvrVerified ? '' : '\n⚠️ The company details were typed by the applicant, not taken from the CVR register: verify them manually.'}\n\nReview: ${link}`,
    };
  },
  posClaimed(name: string, serial: string, link: string): Email {
    return {
      subject: `Terminal claim to verify: ${name}`,
      text: `${name} registered terminal ${serial}.\n\nReview: ${link}`,
    };
  },
  approved(locale: Locale, name: string, link: string): Email {
    return locale === 'da'
      ? {
          subject: 'Din ansøgning er godkendt',
          text: `Velkommen til Restaurant DK! ${name} er godkendt. Du kan nu oprette din restaurant: ${link}${sign.da}`,
        }
      : {
          subject: 'Your application is approved',
          text: `Welcome to Restaurant DK! ${name} is approved. You can now create your restaurant: ${link}${sign.en}`,
        };
  },
  rejected(locale: Locale, name: string, reason: string): Email {
    return locale === 'da'
      ? {
          subject: 'Din ansøgning blev ikke godkendt',
          text: `Vi kunne desværre ikke godkende ${name}.\n\nBegrundelse: ${reason}\n\nDu er velkommen til at kontakte os eller ansøge igen.${sign.da}`,
        }
      : {
          subject: 'Your application was not approved',
          text: `Unfortunately we could not approve ${name}.\n\nReason: ${reason}\n\nYou are welcome to contact us or apply again.${sign.en}`,
        };
  },
  posGraceStarted(locale: Locale, name: string, deadline: string): Email {
    return locale === 'da'
      ? {
          subject: 'Ingen aktiv betalingsterminal',
          text: `${name} har ikke længere en aktiv Restaurant DK-terminal. Registrér en terminal inden ${deadline}, ellers sættes dine restauranter på pause.${sign.da}`,
        }
      : {
          subject: 'No active payment terminal',
          text: `${name} no longer has an active Restaurant DK terminal. Register a terminal before ${deadline}, or your restaurants will be paused.${sign.en}`,
        };
  },
  posGraceExpired(locale: Locale, name: string): Email {
    return locale === 'da'
      ? {
          subject: 'Dine restauranter er sat på pause',
          text: `${name} har ikke haft en aktiv terminal i 30 dage, så dine restauranter er sat på pause. Kontakt os for at komme i gang igen.${sign.da}`,
        }
      : {
          subject: 'Your restaurants are paused',
          text: `${name} has had no active terminal for 30 days, so your restaurants are paused. Contact us to get going again.${sign.en}`,
        };
  },
  suspended(locale: Locale, name: string): Email {
    return locale === 'da'
      ? {
          subject: 'Din konto er suspenderet',
          text: `${name} er midlertidigt suspenderet, og dine restauranter er ikke synlige for kunder. Kontakt os for mere information.${sign.da}`,
        }
      : {
          subject: 'Your account is suspended',
          text: `${name} is temporarily suspended and your restaurants are not visible to customers. Contact us for more information.${sign.en}`,
        };
  },
  reinstated(locale: Locale, name: string): Email {
    return locale === 'da'
      ? {
          subject: 'Din konto er genaktiveret',
          text: `${name} er genaktiveret. Dine restauranter er sat på pause: genoptag dem, når du er klar.${sign.da}`,
        }
      : {
          subject: 'Your account is reinstated',
          text: `${name} is reinstated. Your restaurants are paused: resume them when you are ready.${sign.en}`,
        };
  },
};

export const merchantSms = {
  approved: (locale: Locale, name: string) =>
    locale === 'da'
      ? `Restaurant DK: ${name} er godkendt. Log ind for at oprette din restaurant.`
      : `Restaurant DK: ${name} is approved. Log in to create your restaurant.`,
};
