import type { NotificationChannel } from '../../config/notifications.js';
import type { Locale } from '../../models/users.js';

/**
 * Built-in notification templates (F18), Danish first. Admins may override a text per channel
 * and language (`notification_templates`); every `{{variable}}` must be one the template
 * declares. SMS texts stay within one 160-character segment with the sample values. Push and
 * in-app use `subject` as the title. Push texts carry the order number and status only.
 */
export interface TemplateText {
  subject?: string;
  body: string;
}

export interface TemplateDef {
  description: string;
  variables: readonly string[];
  /** Realistic values for previews, admin test sends and the length check. */
  sample: Record<string, string>;
  channels: Partial<Record<NotificationChannel, Record<Locale, TemplateText>>>;
}

const ORDER_SAMPLE = {
  name: 'Mette',
  orderNumber: 'DP-1042',
  restaurant: 'Pizzeria Roma Vesterbro',
  eta: '18:45',
  link: 'https://restaurant.dk/ordrer/0190a3c2-7e1b-7c55-9b1e-3f2a1d9c8e77',
};

export const TEMPLATES = {
  'checkout.confirmation': {
    description: 'Customer: order confirmation listing every restaurant order of the checkout',
    variables: ['name', 'orders', 'total', 'payment', 'link'],
    sample: {
      ...ORDER_SAMPLE,
      orders: 'DP-1042 · Pizzeria Roma Vesterbro · Levering · 245,00 kr.',
      total: '245,00 kr.',
      payment: 'Du betaler ved levering.',
    },
    channels: {
      email: {
        da: {
          subject: 'Tak for din bestilling',
          body: 'Hej {{name}}\n\nVi har sendt din bestilling videre:\n\n{{orders}}\n\nI alt: {{total}} {{payment}}\n\nFølg din bestilling her:\n{{link}}',
        },
        en: {
          subject: 'Thank you for your order',
          body: 'Hi {{name}}\n\nWe have passed your order on:\n\n{{orders}}\n\nTotal: {{total}} {{payment}}\n\nFollow your order here:\n{{link}}',
        },
      },
      in_app: {
        da: {
          subject: 'Bestilling sendt',
          body: 'I alt {{total}} Vi giver besked, når restauranten svarer.',
        },
        en: {
          subject: 'Order sent',
          body: 'Total {{total}} We will let you know when the restaurant replies.',
        },
      },
    },
  },

  'order.accepted': {
    description: 'Customer: the restaurant accepted the order (SMS only without push)',
    variables: ['orderNumber', 'restaurant', 'eta'],
    sample: ORDER_SAMPLE,
    channels: {
      push: {
        da: {
          subject: 'Ordre accepteret',
          body: '{{restaurant}} har accepteret ordre {{orderNumber}}. Forventet kl. {{eta}}.',
        },
        en: {
          subject: 'Order accepted',
          body: '{{restaurant}} accepted order {{orderNumber}}. Expected at {{eta}}.',
        },
      },
      in_app: {
        da: {
          subject: 'Ordre accepteret',
          body: '{{restaurant}} har accepteret ordre {{orderNumber}}. Forventet kl. {{eta}}.',
        },
        en: {
          subject: 'Order accepted',
          body: '{{restaurant}} accepted order {{orderNumber}}. Expected at {{eta}}.',
        },
      },
      sms: {
        da: {
          body: '{{restaurant}} har accepteret din ordre {{orderNumber}}. Forventet kl. {{eta}}. Hilsen Restaurant DK',
        },
        en: {
          body: '{{restaurant}} accepted your order {{orderNumber}}. Expected at {{eta}}. Restaurant DK',
        },
      },
    },
  },

  'order.changed': {
    description: 'Customer: the restaurant removed or replaced items (SMS only without push)',
    variables: ['name', 'orderNumber', 'restaurant', 'changes', 'total', 'link'],
    sample: {
      ...ORDER_SAMPLE,
      changes: 'Tiramisu: kan ikke leveres\nCola → Fanta',
      total: '185,00 kr.',
    },
    channels: {
      push: {
        da: {
          subject: 'Ordren er ændret',
          body: '{{restaurant}} har ændret ordre {{orderNumber}}. Ny total: {{total}}',
        },
        en: {
          subject: 'Order changed',
          body: '{{restaurant}} changed order {{orderNumber}}. New total: {{total}}',
        },
      },
      in_app: {
        da: {
          subject: 'Ordren er ændret',
          body: '{{restaurant}} har ændret ordre {{orderNumber}}. Ny total: {{total}}',
        },
        en: {
          subject: 'Order changed',
          body: '{{restaurant}} changed order {{orderNumber}}. New total: {{total}}',
        },
      },
      sms: {
        da: {
          body: '{{restaurant}} har ændret din ordre {{orderNumber}}, fordi noget var udsolgt. Ny total: {{total}} Hilsen Restaurant DK',
        },
        en: {
          body: '{{restaurant}} changed your order {{orderNumber}} because something ran out. New total: {{total}} Restaurant DK',
        },
      },
      email: {
        da: {
          subject: 'Din ordre {{orderNumber}} er ændret',
          body: 'Hej {{name}}\n\n{{restaurant}} har ændret din ordre {{orderNumber}}:\n\n{{changes}}\n\nNy total: {{total}}\nHar du betalt online, får du forskellen tilbage på dit kort.\n\nSe ordren her:\n{{link}}',
        },
        en: {
          subject: 'Your order {{orderNumber}} was changed',
          body: 'Hi {{name}}\n\n{{restaurant}} changed your order {{orderNumber}}:\n\n{{changes}}\n\nNew total: {{total}}\nIf you paid online, the difference goes back to your card.\n\nSee the order here:\n{{link}}',
        },
      },
    },
  },

  'order.message': {
    description: 'Customer: a message from the restaurant (SMS only without push, first one only)',
    variables: ['orderNumber', 'restaurant', 'link'],
    sample: ORDER_SAMPLE,
    channels: {
      push: {
        da: { subject: 'Besked fra {{restaurant}}', body: 'Om ordre {{orderNumber}}.' },
        en: { subject: 'Message from {{restaurant}}', body: 'About order {{orderNumber}}.' },
      },
      in_app: {
        da: { subject: 'Besked fra {{restaurant}}', body: 'Om ordre {{orderNumber}}.' },
        en: { subject: 'Message from {{restaurant}}', body: 'About order {{orderNumber}}.' },
      },
      sms: {
        da: {
          body: '{{restaurant}} har skrevet til dig om ordre {{orderNumber}}. Læs og svar på ordresiden. Hilsen Restaurant DK',
        },
        en: {
          body: '{{restaurant}} wrote to you about order {{orderNumber}}. Read and reply on the order page. Restaurant DK',
        },
      },
    },
  },
  'staff.order_message': {
    description: 'Counter: a message from the customer of an order',
    variables: ['orderNumber'],
    sample: ORDER_SAMPLE,
    channels: {
      push: {
        da: { subject: 'Ny besked fra kunden', body: 'Ordre {{orderNumber}}' },
        en: { subject: 'New message from the customer', body: 'Order {{orderNumber}}' },
      },
      in_app: {
        da: { subject: 'Ny besked fra kunden', body: 'Ordre {{orderNumber}}' },
        en: { subject: 'New message from the customer', body: 'Order {{orderNumber}}' },
      },
    },
  },
  'loyalty.reward_earned': {
    description: 'Customer: the stamp card is full and a discount is waiting (F40)',
    variables: ['name', 'restaurant', 'reward', 'code', 'until', 'link'],
    sample: {
      name: 'Mette',
      restaurant: 'Pizzeria Roma Vesterbro',
      reward: '50,00 kr.',
      code: 'KORT-7F3K9QPA',
      until: '31.3.2027',
      link: 'https://restaurant.dk/account/rewards',
    },
    channels: {
      push: {
        da: { subject: 'Dit stempelkort er fuldt', body: 'Du har fået {{reward}} rabat.' },
        en: { subject: 'Your stamp card is full', body: 'You earned {{reward}} off.' },
      },
      in_app: {
        da: {
          subject: 'Dit stempelkort er fuldt',
          body: '{{reward}} rabat hos {{restaurant}}. Brug den senest {{until}}.',
        },
        en: {
          subject: 'Your stamp card is full',
          body: '{{reward}} off at {{restaurant}}. Use it by {{until}}.',
        },
      },
      email: {
        da: {
          subject: 'Du har fået {{reward}} rabat hos {{restaurant}}',
          body: 'Hej {{name}}\n\nDit stempelkort hos {{restaurant}} er fuldt. Du får {{reward}} rabat på en ordre.\n\nKode: {{code}}\nGælder til og med {{until}}. Kun for din konto.\n\nSe dine belønninger:\n{{link}}',
        },
        en: {
          subject: 'You earned {{reward}} off at {{restaurant}}',
          body: 'Hi {{name}}\n\nYour stamp card at {{restaurant}} is full. You get {{reward}} off one order.\n\nCode: {{code}}\nValid until {{until}}. For your account only.\n\nSee your rewards:\n{{link}}',
        },
      },
    },
  },

  'order.rejected': {
    description: 'Customer: the restaurant could not take the order',
    variables: ['name', 'orderNumber', 'restaurant', 'reason'],
    sample: { ...ORDER_SAMPLE, reason: 'travlt lige nu' },
    channels: {
      push: {
        da: { subject: 'Ordren blev afvist', body: 'Se detaljer for ordre {{orderNumber}}.' },
        en: { subject: 'Order declined', body: 'See details for order {{orderNumber}}.' },
      },
      sms: {
        da: {
          body: 'Beklager, {{restaurant}} kunne ikke tage din ordre {{orderNumber}} ({{reason}}). Du skal ikke betale noget. Restaurant DK',
        },
        en: {
          body: 'Sorry, {{restaurant}} could not take your order {{orderNumber}} ({{reason}}). You pay nothing. Restaurant DK',
        },
      },
      email: {
        da: {
          subject: 'Din ordre {{orderNumber}} blev afvist',
          body: 'Hej {{name}}\n\nBeklager, {{restaurant}} kunne ikke tage din ordre {{orderNumber}} ({{reason}}).\n\nDu skal ikke betale noget. Prøv gerne en anden restaurant.',
        },
        en: {
          subject: 'Your order {{orderNumber}} was declined',
          body: 'Hi {{name}}\n\nSorry, {{restaurant}} could not take your order {{orderNumber}} ({{reason}}).\n\nYou pay nothing. Why not try another restaurant?',
        },
      },
      in_app: {
        da: {
          subject: 'Ordre afvist',
          body: '{{restaurant}} kunne ikke tage ordre {{orderNumber}} ({{reason}}).',
        },
        en: {
          subject: 'Order declined',
          body: '{{restaurant}} could not take order {{orderNumber}} ({{reason}}).',
        },
      },
    },
  },

  'order.expired': {
    description: 'Customer: the restaurant did not answer in time',
    variables: ['name', 'orderNumber', 'restaurant'],
    sample: ORDER_SAMPLE,
    channels: {
      push: {
        da: { subject: 'Ordren er udl\u00f8bet', body: 'Se detaljer for ordre {{orderNumber}}.' },
        en: { subject: 'Order expired', body: 'See details for order {{orderNumber}}.' },
      },
      sms: {
        da: {
          body: '{{restaurant}} svarede ikke på din ordre {{orderNumber}} i tide, så den er annulleret. Du skal ikke betale noget. Restaurant DK',
        },
        en: {
          body: '{{restaurant}} did not answer your order {{orderNumber}} in time, so it is cancelled. You pay nothing. Restaurant DK',
        },
      },
      email: {
        da: {
          subject: 'Din ordre {{orderNumber}} er annulleret',
          body: 'Hej {{name}}\n\n{{restaurant}} svarede ikke på din ordre {{orderNumber}} i tide, så vi har annulleret den.\n\nDu skal ikke betale noget.',
        },
        en: {
          subject: 'Your order {{orderNumber}} is cancelled',
          body: 'Hi {{name}}\n\n{{restaurant}} did not answer your order {{orderNumber}} in time, so we cancelled it.\n\nYou pay nothing.',
        },
      },
      in_app: {
        da: {
          subject: 'Ordre annulleret',
          body: '{{restaurant}} svarede ikke i tide på ordre {{orderNumber}}.',
        },
        en: {
          subject: 'Order cancelled',
          body: '{{restaurant}} did not answer order {{orderNumber}} in time.',
        },
      },
    },
  },

  'order.cancelled': {
    description: 'Customer: the restaurant or support cancelled an accepted order',
    variables: ['name', 'orderNumber', 'restaurant', 'reason'],
    sample: { ...ORDER_SAMPLE, reason: 'problem i køkkenet' },
    channels: {
      push: {
        da: { subject: 'Ordren er annulleret', body: 'Se detaljer for ordre {{orderNumber}}.' },
        en: { subject: 'Order cancelled', body: 'See details for order {{orderNumber}}.' },
      },
      sms: {
        da: {
          body: '{{restaurant}} har desværre annulleret din ordre {{orderNumber}} ({{reason}}). Du skal ikke betale noget. Restaurant DK',
        },
        en: {
          body: '{{restaurant}} has cancelled your order {{orderNumber}} ({{reason}}). You pay nothing. Restaurant DK',
        },
      },
      email: {
        da: {
          subject: 'Din ordre {{orderNumber}} er annulleret',
          body: 'Hej {{name}}\n\n{{restaurant}} har desværre annulleret din ordre {{orderNumber}} ({{reason}}).\n\nDu skal ikke betale noget.',
        },
        en: {
          subject: 'Your order {{orderNumber}} is cancelled',
          body: 'Hi {{name}}\n\n{{restaurant}} has cancelled your order {{orderNumber}} ({{reason}}).\n\nYou pay nothing.',
        },
      },
      in_app: {
        da: {
          subject: 'Ordre annulleret',
          body: '{{restaurant}} har annulleret ordre {{orderNumber}} ({{reason}}).',
        },
        en: {
          subject: 'Order cancelled',
          body: '{{restaurant}} cancelled order {{orderNumber}} ({{reason}}).',
        },
      },
    },
  },

  'order.delivered': {
    description: 'Customer: order delivered',
    variables: ['orderNumber'],
    sample: ORDER_SAMPLE,
    channels: {
      push: {
        da: { subject: 'Ordre leveret', body: 'Se detaljer for ordre {{orderNumber}}.' },
        en: { subject: 'Order delivered', body: 'See details for order {{orderNumber}}.' },
      },
    },
  },

  'order.ready': {
    description: 'Customer: a pickup order is ready',
    variables: ['orderNumber', 'restaurant'],
    sample: ORDER_SAMPLE,
    channels: {
      sms: {
        da: {
          body: 'Din ordre {{orderNumber}} er klar til afhentning hos {{restaurant}}. Hilsen Restaurant DK',
        },
        en: {
          body: 'Your order {{orderNumber}} is ready for pickup at {{restaurant}}. Restaurant DK',
        },
      },
      push: {
        da: {
          subject: 'Klar til afhentning',
          body: 'Ordre {{orderNumber}} er klar hos {{restaurant}}.',
        },
        en: {
          subject: 'Ready for pickup',
          body: 'Order {{orderNumber}} is ready at {{restaurant}}.',
        },
      },
      in_app: {
        da: {
          subject: 'Klar til afhentning',
          body: 'Ordre {{orderNumber}} er klar hos {{restaurant}}.',
        },
        en: {
          subject: 'Ready for pickup',
          body: 'Order {{orderNumber}} is ready at {{restaurant}}.',
        },
      },
    },
  },

  'order.out_for_delivery': {
    description: 'Customer: the driver is on the way',
    variables: ['orderNumber', 'restaurant', 'eta'],
    sample: ORDER_SAMPLE,
    channels: {
      sms: {
        da: {
          body: 'Din mad er på vej! Ordre {{orderNumber}} fra {{restaurant}} forventes kl. {{eta}}. Hilsen Restaurant DK',
        },
        en: {
          body: 'Your food is on the way! Order {{orderNumber}} from {{restaurant}} is expected at {{eta}}. Restaurant DK',
        },
      },
      push: {
        da: { subject: 'Maden er på vej', body: 'Ordre {{orderNumber}} forventes kl. {{eta}}.' },
        en: { subject: 'Food on the way', body: 'Order {{orderNumber}} is expected at {{eta}}.' },
      },
      in_app: {
        da: {
          subject: 'Maden er på vej',
          body: 'Ordre {{orderNumber}} fra {{restaurant}} forventes kl. {{eta}}.',
        },
        en: {
          subject: 'Food on the way',
          body: 'Order {{orderNumber}} from {{restaurant}} is expected at {{eta}}.',
        },
      },
    },
  },

  'order.receipt': {
    description: 'Customer: receipt once the payment is recorded (delivery or counter)',
    variables: [
      'name',
      'orderNumber',
      'restaurant',
      'date',
      'items',
      'total',
      'paid',
      'method',
      'link',
    ],
    sample: {
      ...ORDER_SAMPLE,
      date: '6.12.2026 18:47',
      items: '1 × Margherita (stor) – 99,00 kr.\n2 × Cola – 50,00 kr.',
      total: '178,00 kr.',
      paid: '178,00 kr.',
      method: 'kontant',
    },
    channels: {
      email: {
        da: {
          subject: 'Kvittering for ordre {{orderNumber}}',
          body: 'Hej {{name}}\n\nTak, du har betalt {{paid}} ({{method}}) til {{restaurant}}.\n\nOrdre {{orderNumber}} · {{date}}\n{{items}}\nI alt: {{total}}\n\nSe ordren: {{link}}',
        },
        en: {
          subject: 'Receipt for order {{orderNumber}}',
          body: 'Hi {{name}}\n\nThank you, you paid {{paid}} ({{method}}) to {{restaurant}}.\n\nOrder {{orderNumber}} · {{date}}\n{{items}}\nTotal: {{total}}\n\nView the order: {{link}}',
        },
      },
      in_app: {
        da: {
          subject: 'Kvittering',
          body: 'Du har betalt {{paid}} til {{restaurant}} for ordre {{orderNumber}}.',
        },
        en: {
          subject: 'Receipt',
          body: 'You paid {{paid}} to {{restaurant}} for order {{orderNumber}}.',
        },
      },
    },
  },

  'delivery.failed': {
    description: 'Customer: the driver could not deliver',
    variables: ['orderNumber', 'restaurant', 'restaurantPhone'],
    sample: { ...ORDER_SAMPLE, restaurantPhone: '+45 33 12 34 56' },
    channels: {
      sms: {
        da: {
          body: 'Vi kunne ikke levere ordre {{orderNumber}} fra {{restaurant}}. Ring til restauranten på {{restaurantPhone}}. Restaurant DK',
        },
        en: {
          body: 'We could not deliver order {{orderNumber}} from {{restaurant}}. Call the restaurant on {{restaurantPhone}}. Restaurant DK',
        },
      },
    },
  },

  'refund.recorded': {
    description: 'Customer: the restaurant refunded money outside the platform',
    variables: ['name', 'orderNumber', 'restaurant', 'amount', 'reason'],
    sample: { ...ORDER_SAMPLE, amount: '20,00 kr.', reason: 'Manglende dip' },
    channels: {
      push: {
        da: { subject: 'Refusion registreret', body: 'Se detaljer for ordre {{orderNumber}}.' },
        en: { subject: 'Refund recorded', body: 'See details for order {{orderNumber}}.' },
      },
      email: {
        da: {
          subject: 'Refusion for ordre {{orderNumber}}',
          body: 'Hej {{name}}\n\n{{restaurant}} har refunderet {{amount}} for ordre {{orderNumber}}.\nBegrundelse: {{reason}}\n\nPengene får du direkte fra restauranten.',
        },
        en: {
          subject: 'Refund for order {{orderNumber}}',
          body: 'Hi {{name}}\n\n{{restaurant}} refunded {{amount}} for order {{orderNumber}}.\nReason: {{reason}}\n\nThe restaurant pays the money back to you directly.',
        },
      },
      in_app: {
        da: {
          subject: 'Refusion',
          body: '{{restaurant}} har refunderet {{amount}} for ordre {{orderNumber}}.',
        },
        en: {
          subject: 'Refund',
          body: '{{restaurant}} refunded {{amount}} for order {{orderNumber}}.',
        },
      },
    },
  },

  'staff.order_placed': {
    description: 'Restaurant staff: a new order arrived (push next to the screen alarm)',
    variables: ['orderNumber', 'restaurant', 'fulfilment', 'total'],
    sample: { ...ORDER_SAMPLE, fulfilment: 'Levering', total: '245,00 kr.' },
    channels: {
      push: {
        da: {
          subject: 'Ny ordre {{orderNumber}}',
          body: '{{restaurant}} · {{fulfilment}} · {{total}}',
        },
        en: {
          subject: 'New order {{orderNumber}}',
          body: '{{restaurant}} · {{fulfilment}} · {{total}}',
        },
      },
    },
  },

  'staff.order_escalated': {
    description: 'Owners and managers: an order is not accepted after 3 minutes',
    variables: ['orderNumber', 'restaurant', 'minutes'],
    sample: { ...ORDER_SAMPLE, minutes: '3' },
    channels: {
      sms: {
        da: {
          body: 'Restaurant DK: Ordre {{orderNumber}} hos {{restaurant}} er ikke accepteret efter {{minutes}} min. Åbn ordreskærmen nu.',
        },
        en: {
          body: 'Restaurant DK: Order {{orderNumber}} at {{restaurant}} is not accepted after {{minutes}} min. Open the order screen now.',
        },
      },
    },
  },

  'staff.delivery_failed': {
    description: 'Managers: a delivery failed; retry or close it',
    variables: ['orderNumber', 'reason'],
    sample: { ...ORDER_SAMPLE, reason: 'kunden svarede ikke' },
    channels: {
      push: {
        da: {
          subject: 'Levering mislykkedes',
          body: 'Ordre {{orderNumber}}: {{reason}}. Prøv igen eller luk ordren.',
        },
        en: {
          subject: 'Delivery failed',
          body: 'Order {{orderNumber}}: {{reason}}. Retry or close the order.',
        },
      },
    },
  },

  'driver.delivery_assigned': {
    description: 'Driver: a delivery was assigned to you',
    variables: ['orderNumber', 'restaurant'],
    sample: ORDER_SAMPLE,
    channels: {
      push: {
        da: { subject: 'Ny levering', body: 'Ordre {{orderNumber}} fra {{restaurant}}.' },
        en: { subject: 'New delivery', body: 'Order {{orderNumber}} from {{restaurant}}.' },
      },
      in_app: {
        da: {
          subject: 'Ny levering',
          body: 'Ordre {{orderNumber}} fra {{restaurant}} er tildelt dig.',
        },
        en: {
          subject: 'New delivery',
          body: 'Order {{orderNumber}} from {{restaurant}} is assigned to you.',
        },
      },
    },
  },

  'merchant.support_session': {
    description: 'Owner: platform support is working in your restaurant (act-as-support, F21)',
    variables: ['name', 'restaurant', 'reason', 'until'],
    sample: {
      name: 'Ali',
      restaurant: 'Pizzeria Roma Vesterbro',
      reason: 'Retter menupriser efter aftale i telefonen',
      until: '14:30',
    },
    channels: {
      email: {
        da: {
          subject: 'Support arbejder i {{restaurant}}',
          body: 'Hej {{name}}\n\nVores support har åbnet {{restaurant}} for at hjælpe dig (til kl. {{until}}).\n\nBegrundelse: {{reason}}\n\nAlle ændringer kan ses i aktivitetsloggen. Kontakt os, hvis du ikke kender til dette.',
        },
        en: {
          subject: 'Support is working in {{restaurant}}',
          body: 'Hi {{name}}\n\nOur support team has opened {{restaurant}} to help you (until {{until}}).\n\nReason: {{reason}}\n\nEvery change shows in the activity log. Contact us if you do not know about this.',
        },
      },
      in_app: {
        da: {
          subject: 'Support arbejder i {{restaurant}}',
          body: 'Til kl. {{until}}: {{reason}}',
        },
        en: {
          subject: 'Support is working in {{restaurant}}',
          body: 'Until {{until}}: {{reason}}',
        },
      },
    },
  },
  'account.export_ready': {
    description: 'Customer: the data export is ready to download (F22)',
    variables: ['name', 'until', 'link'],
    sample: {
      name: 'Anna',
      until: '8. dec. kl. 14:30',
      link: 'https://example.dk/konto/privatliv',
    },
    channels: {
      email: {
        da: {
          subject: 'Dine data er klar til download',
          body: 'Hej {{name}}\n\nDu bad om en kopi af dine data. Filen kan hentes til {{until}}:\n\n{{link}}\n\nHvis det ikke var dig, så skift din adgangskode.',
        },
        en: {
          subject: 'Your data is ready to download',
          body: 'Hi {{name}}\n\nYou asked for a copy of your data. You can download the file until {{until}}:\n\n{{link}}\n\nIf this was not you, change your password.',
        },
      },
      in_app: {
        da: { subject: 'Dine data er klar', body: 'Hent filen til {{until}}.' },
        en: { subject: 'Your data is ready', body: 'Download the file until {{until}}.' },
      },
    },
  },
  'merchant.review_received': {
    description: 'Owner/manager: a new public review of the restaurant (F23)',
    variables: ['name', 'restaurant', 'rating'],
    sample: { name: 'Ali', restaurant: 'Pizzeria Roma Vesterbro', rating: '4' },
    channels: {
      in_app: {
        da: {
          subject: 'Ny anmeldelse af {{restaurant}}',
          body: '{{rating}} af 5 stjerner. Du kan svare på anmeldelsen.',
        },
        en: {
          subject: 'New review of {{restaurant}}',
          body: '{{rating}} out of 5 stars. You can reply to the review.',
        },
      },
    },
  },
} as const satisfies Record<string, TemplateDef>;

export type TemplateKey = keyof typeof TEMPLATES;
export const TEMPLATE_KEYS = Object.keys(TEMPLATES) as TemplateKey[];

export const isTemplateKey = (key: string): key is TemplateKey => key in TEMPLATES;

/** What customers read for a reason code (codes stay in the data, F14). */
export const REASON_TEXT: Record<Locale, Record<string, string>> = {
  da: {
    too_busy: 'travlt lige nu',
    item_unavailable: 'en vare er udsolgt',
    closing: 'restauranten lukker',
    outside_area: 'adressen er uden for leveringsområdet',
    kitchen_problem: 'problem i køkkenet',
    customer_request: 'efter dit ønske',
    no_answer: 'kunden svarede ikke',
    wrong_address: 'forkert adresse',
    refused: 'kunden afviste ordren',
    unsafe: 'utryg leveringssituation',
    age_not_verified: 'alderen kunne ikke bekræftes med ID',
    other: 'andet',
  },
  en: {
    too_busy: 'too busy right now',
    item_unavailable: 'an item is sold out',
    closing: 'the restaurant is closing',
    outside_area: 'the address is outside the delivery area',
    kitchen_problem: 'a kitchen problem',
    customer_request: 'at your request',
    no_answer: 'the customer did not answer',
    wrong_address: 'wrong address',
    refused: 'the customer refused the order',
    unsafe: 'an unsafe delivery situation',
    age_not_verified: 'the age could not be confirmed with ID',
    other: 'other',
  },
};

export const reasonText = (locale: Locale, code: unknown) =>
  typeof code === 'string' ? (REASON_TEXT[locale][code] ?? code) : '';
