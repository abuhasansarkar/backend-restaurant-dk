import { describe, expect, it } from 'vitest';
import type { NotificationChannel } from '../../src/config/notifications.js';
import {
  applyPreferences,
  NOTIFICATION_EVENT_TYPES,
  routeEvent,
} from '../../src/jobs/handlers/notification-events.handler.js';
import {
  FailoverSmsProvider,
  type SmsMessage,
  type SmsProvider,
} from '../../src/integrations/sms/sms-provider.js';
import type { Locale } from '../../src/models/users.js';
import {
  emailHtml,
  emailText,
  renderTemplate,
  smsLength,
  templateVariables,
  validateTemplateText,
} from '../../src/services/notification-render.js';
import {
  reasonText,
  TEMPLATE_KEYS,
  TEMPLATES,
  type TemplateDef,
} from '../../src/views/notifications/templates.js';
import {
  markReadBody,
  pushSubscriptionBody,
} from '../../src/validators/notification.validators.js';

const summary = (eventType: string, payload: Record<string, unknown> = {}) =>
  routeEvent(eventType, payload).map(
    (r) => `${r.audience}:${r.templateKey}:${r.channels.join('+')}${r.smsIfNoPush ? '(+sms)' : ''}`,
  );

describe('routing matrix (F18 §3)', () => {
  it.each([
    ['checkout.placed', {}, ['customer:checkout.confirmation:email+in_app']],
    ['order.placed', { scheduledFor: null }, ['staff:staff.order_placed:push']],
    ['order.placed', { scheduledFor: '2026-12-06T18:00:00Z' }, []],
    ['order.released', {}, ['staff:staff.order_placed:push']],
    ['order.escalated', {}, ['escalation:staff.order_escalated:sms']],
    ['order.updated', { status: 'accepted' }, ['customer:order.accepted:push+in_app(+sms)']],
    ['order.updated', { status: 'rejected' }, ['customer:order.rejected:sms+email+in_app+push']],
    ['order.updated', { status: 'expired' }, ['customer:order.expired:sms+email+in_app+push']],
    [
      'order.updated',
      { status: 'cancelled_by_restaurant' },
      ['customer:order.cancelled:sms+email+in_app+push'],
    ],
    [
      'order.updated',
      { status: 'cancelled_by_admin' },
      ['customer:order.cancelled:sms+email+in_app+push'],
    ],
    ['order.updated', { status: 'cancelled_by_customer' }, []],
    [
      'order.updated',
      { status: 'ready', fulfilment: 'pickup' },
      ['customer:order.ready:sms+push+in_app'],
    ],
    ['order.updated', { status: 'ready', fulfilment: 'delivery' }, []],
    [
      'order.updated',
      { status: 'out_for_delivery' },
      ['customer:order.out_for_delivery:sms+push+in_app'],
    ],
    ['order.updated', { status: 'preparing' }, []],
    [
      'order.updated',
      { status: 'completed', fulfilment: 'delivery' },
      ['customer:order.delivered:push'],
    ],
    ['order.updated', { status: 'completed', fulfilment: 'pickup' }, []],
    ['delivery.assigned', {}, ['driver:driver.delivery_assigned:push+in_app']],
    [
      'delivery.failed',
      {},
      ['customer:delivery.failed:sms', 'managers:staff.delivery_failed:push'],
    ],
    ['payment.paid', {}, ['customer:order.receipt:email+in_app']],
    ['refund.recorded', {}, ['customer:refund.recorded:email+in_app+push']],
    ['delivery.updated', {}, []],
    ['user.registered', {}, []],
  ])('%s %j', (eventType, payload, expected) => {
    expect(summary(eventType, payload)).toEqual(expected);
  });

  it('every routed event is subscribed, and every route uses channels its template has', () => {
    const samples: [string, Record<string, unknown>][] = [
      ['checkout.placed', {}],
      ['order.placed', {}],
      ['order.released', {}],
      ['order.escalated', {}],
      ...[
        'accepted',
        'rejected',
        'expired',
        'cancelled_by_restaurant',
        'out_for_delivery',
        'completed',
        'ready',
      ].map((status) => ['order.updated', { status, fulfilment: 'pickup' }] as [string, object]),
      ['delivery.assigned', {}],
      ['delivery.failed', {}],
      ['payment.paid', {}],
      ['refund.recorded', {}],
    ];
    for (const [eventType, payload] of samples) {
      expect(NOTIFICATION_EVENT_TYPES.has(eventType)).toBe(true);
      for (const route of routeEvent(eventType, payload)) {
        const def = TEMPLATES[route.templateKey] as TemplateDef;
        for (const channel of route.channels) expect(def.channels[channel]).toBeDefined();
        if (route.smsIfNoPush) expect(def.channels.sms).toBeDefined();
      }
    }
  });
});

describe('alert switches (M20)', () => {
  const person = (id: string, prefs?: { escalationSms: boolean; newOrderPush: boolean }) => ({
    userId: id,
    locale: 'da' as const,
    name: id,
    email: null,
    phone: '+4512345678',
    pushKey: id,
    ...(prefs ? { prefs } : {}),
  });
  const [escalation] = routeEvent('order.escalated', {});
  const [placed] = routeEvent('order.placed', {});

  it('drops people who switched an alert off', () => {
    const people = [
      person('a', { escalationSms: false, newOrderPush: false }),
      person('b', { escalationSms: true, newOrderPush: true }),
      person('c'),
    ];
    expect(applyPreferences(escalation!, people).map((p) => p.userId)).toEqual(['b', 'c']);
    expect(applyPreferences(placed!, people).map((p) => p.userId)).toEqual(['b', 'c']);
  });

  it('the escalation SMS always reaches someone', () => {
    const people = [person('a', { escalationSms: false, newOrderPush: true })];
    expect(applyPreferences(escalation!, people).map((p) => p.userId)).toEqual(['a']);
  });
});

describe('templates', () => {
  const all = TEMPLATE_KEYS.flatMap((key) => {
    const def = TEMPLATES[key] as TemplateDef;
    return Object.entries(def.channels).flatMap(([channel, locales]) =>
      (['da', 'en'] as Locale[]).map((locale) => ({
        key,
        def,
        channel: channel as NotificationChannel,
        locale,
        text: locales[locale],
      })),
    );
  });

  it.each(all.map((t) => [`${t.key} ${t.channel} ${t.locale}`, t] as const))(
    '%s renders with its sample, uses only declared variables and passes validation',
    (_, t) => {
      expect(t.text).toBeDefined();
      const used = templateVariables(`${t.text.subject ?? ''} ${t.text.body}`);
      for (const v of used) expect(t.def.variables).toContain(v);
      for (const v of t.def.variables) expect(t.def.sample[v]).toBeTruthy();
      const out = renderTemplate(t.text, t.def.sample);
      expect(`${out.subject ?? ''}${out.body}`).not.toMatch(/\{\{|\}\}/);
      expect(validateTemplateText(t.def, t.channel, t.text).errors).toEqual([]);
      if (t.channel === 'sms') {
        expect(t.text.subject).toBeUndefined();
        const len = smsLength(out.body);
        expect(len.unicode).toBe(false);
        expect(len.chars).toBeLessThanOrEqual(160);
      } else {
        expect(t.text.subject).toBeTruthy();
      }
    },
  );

  it('missing values render as empty text, not as the placeholder', () => {
    expect(renderTemplate({ body: 'Hej {{ name }}!' }, {}).body).toBe('Hej !');
  });

  it('reason codes read as text in each language', () => {
    expect(reasonText('da', 'too_busy')).toBe('travlt lige nu');
    expect(reasonText('en', 'too_busy')).toBe('too busy right now');
    expect(reasonText('da', 'something_new')).toBe('something_new');
    expect(reasonText('da', null)).toBe('');
  });
});

describe('admin template validation', () => {
  const def = TEMPLATES['order.ready'] as TemplateDef;

  it('rejects unknown variables, empty texts and a missing subject; SMS has none', () => {
    expect(validateTemplateText(def, 'push', { body: 'Hi {{secret}}' }).errors).toEqual([
      'Unknown variables: secret',
      'A subject (title) is required',
    ]);
    expect(validateTemplateText(def, 'sms', { body: '  ' }).errors).toContain('The text is empty');
    expect(validateTemplateText(def, 'sms', { subject: 'x', body: 'y' }).errors).toContain(
      'SMS has no subject',
    );
  });

  it('warns above one SMS, refuses above three, flags Unicode', () => {
    const long = 'a'.repeat(200);
    expect(validateTemplateText(def, 'sms', { body: long }).warnings).toEqual([
      '200 characters: sent as more than one SMS',
    ]);
    expect(validateTemplateText(def, 'sms', { body: 'a'.repeat(481) }).errors[0]).toMatch(
      /Too long/,
    );
    expect(validateTemplateText(def, 'sms', { body: 'Klar 🍕' }).warnings[0]).toMatch(/Unicode/);
  });
});

describe('rendering helpers', () => {
  it('counts GSM-7: æøå once, € and brackets twice, emoji → Unicode', () => {
    expect(smsLength('Hej æøå ÆØÅ')).toEqual({ chars: 11, unicode: false });
    expect(smsLength('10€ [x]')).toEqual({ chars: 10, unicode: false });
    expect(smsLength('Hej 🍕')).toEqual({ chars: 5, unicode: true });
  });

  it('email: escaped HTML, clickable https links, legal footer in text and HTML', () => {
    const footer = ['Restaurant DK ApS', 'CVR 12345678'];
    const html = emailHtml('Tak <3', 'Hej <b>Mette</b>\n\nSe https://x.dk/o/1', footer);
    expect(html).toContain('Hej &lt;b&gt;Mette&lt;/b&gt;');
    expect(html).toContain('<a href="https://x.dk/o/1">https://x.dk/o/1</a>');
    expect(html).toContain('<title>Tak &lt;3</title>');
    expect(html).toContain('Restaurant DK ApS<br>CVR 12345678');
    expect(emailText('Hej', footer)).toBe('Hej\n\n—\nRestaurant DK ApS\nCVR 12345678');
  });
});

describe('SMS failover', () => {
  class Fake implements SmsProvider {
    readonly sent: SmsMessage[] = [];
    constructor(
      readonly name: string,
      private readonly fail = false,
    ) {}
    async send(m: SmsMessage) {
      if (this.fail) throw new Error(`${this.name} down`);
      this.sent.push(m);
    }
  }

  it('uses the primary, and the fallback only when the primary fails', async () => {
    const a = new Fake('a');
    const b = new Fake('b');
    await new FailoverSmsProvider(a, b).send({ to: '+4512345678', text: 'x' });
    expect([a.sent.length, b.sent.length]).toEqual([1, 0]);

    const down = new Fake('down', true);
    await new FailoverSmsProvider(down, b).send({ to: '+4512345678', text: 'y' });
    expect(b.sent.map((m) => m.text)).toEqual(['y']);

    await expect(
      new FailoverSmsProvider(down, new Fake('also', true)).send({ to: '+45', text: 'z' }),
    ).rejects.toThrow('also down');
  });
});

describe('validators', () => {
  it('push subscriptions need an https endpoint and both keys', () => {
    const keys = { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) };
    expect(
      pushSubscriptionBody.safeParse({ endpoint: 'https://fcm.googleapis.com/x', keys }).success,
    ).toBe(true);
    expect(pushSubscriptionBody.safeParse({ endpoint: 'http://evil.test/x', keys }).success).toBe(
      false,
    );
    expect(pushSubscriptionBody.safeParse({ endpoint: 'https://x.dk/a', keys: {} }).success).toBe(
      false,
    );
  });

  it('mark read takes ids or all: true', () => {
    expect(markReadBody.safeParse({ all: true }).success).toBe(true);
    expect(markReadBody.safeParse({ ids: [] }).success).toBe(false);
    expect(markReadBody.safeParse({ all: false }).success).toBe(false);
  });
});
