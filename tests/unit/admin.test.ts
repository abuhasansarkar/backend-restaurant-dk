import { describe, expect, it } from 'vitest';
import { MERCHANT_PERMISSIONS, SUPPORT_SESSION_PERMISSIONS } from '../../src/config/permissions.js';
import { SETTINGS, SETTING_KEYS, type Settings } from '../../src/config/settings.js';
import {
  NOTIFICATION_EVENT_TYPES,
  routeEvent,
  SUPPORT_SESSION_STARTED,
} from '../../src/jobs/handlers/notification-events.handler.js';
import { ipAllowed } from '../../src/middlewares/adminAccess.js';
import { likePattern, phoneOf } from '../../src/services/admin-ops.service.js';
import { crossCheck, settingValue } from '../../src/services/settings.service.js';
import * as av from '../../src/validators/admin.validators.js';
import { TEMPLATES } from '../../src/views/notifications/templates.js';

const reason = 'Customer called about it';

describe('search helpers', () => {
  it.each([
    ['61234567', '+4561234567'],
    ['61 23 45 67', '+4561234567'],
    ['+45 61 23 45 67', '+4561234567'],
    ['004561234567', '+4561234567'],
    ['4561234567', '+4561234567'],
    ['(+46) 701-234-567', '+46701234567'],
    ['6123456', null],
    ['ORD-1234', null],
    ['anna@example.dk', null],
  ])('phoneOf(%s) = %s', (q, expected) => expect(phoneOf(q)).toBe(expected));

  it('likePattern escapes the wildcards', () => {
    expect(likePattern('pizza')).toBe('%pizza%');
    expect(likePattern('50%_off\\')).toBe('%50\\%\\_off\\\\%');
  });
});

describe('ipAllowed', () => {
  const list = ['203.0.113.7', '10.0.0.0/8', '192.168.1.0/24', '2001:db8::1'];
  it.each([
    ['203.0.113.7', true],
    ['::ffff:203.0.113.7', true],
    ['203.0.113.8', false],
    ['10.200.3.4', true],
    ['11.0.0.1', false],
    ['192.168.1.255', true],
    ['192.168.2.1', false],
    ['2001:db8::1', true],
    ['2001:db8::2', false],
    [undefined, false],
    ['not-an-ip', false],
  ])('%s → %s', (ip, expected) => expect(ipAllowed(ip, list)).toBe(expected));

  it('0.0.0.0/0 allows any IPv4; broken entries allow nothing', () => {
    expect(ipAllowed('8.8.8.8', ['0.0.0.0/0'])).toBe(true);
    expect(ipAllowed('8.8.8.8', ['8.8.8.0/33', '8.8.8/24'])).toBe(false);
  });
});

describe('settings', () => {
  it('every default is within its own bounds', () => {
    for (const key of SETTING_KEYS) {
      const s = SETTINGS[key];
      expect(s.default).toBeGreaterThanOrEqual(s.min);
      expect(s.default).toBeLessThanOrEqual(s.max);
      expect(settingValue(key, undefined)).toBe(s.default);
    }
  });

  it('settingValue keeps valid stored values and falls back otherwise', () => {
    expect(settingValue('checkout.max_restaurants', 5)).toBe(5);
    expect(settingValue('checkout.max_restaurants', '4')).toBe(4);
    expect(settingValue('checkout.max_restaurants', 0)).toBe(
      SETTINGS['checkout.max_restaurants'].default,
    );
    expect(settingValue('checkout.max_restaurants', 11)).toBe(
      SETTINGS['checkout.max_restaurants'].default,
    );
    expect(settingValue('checkout.max_restaurants', 2.5)).toBe(
      SETTINGS['checkout.max_restaurants'].default,
    );
    expect(settingValue('checkout.max_restaurants', null)).toBe(
      SETTINGS['checkout.max_restaurants'].default,
    );
  });

  it('the defaults pass the cross-check; expiry must outlast escalation', () => {
    const defaults = Object.fromEntries(
      SETTING_KEYS.map((k) => [k, SETTINGS[k].default]),
    ) as Settings;
    expect(crossCheck(defaults)).toBeNull();
    expect(
      crossCheck({
        ...defaults,
        'orders.ack_escalation_minutes': 8,
        'orders.auto_expire_minutes': 8,
      }),
    ).toMatch(/expiry/);
  });
});

describe('support sessions', () => {
  it('allow profile, menu, zones and reading, never staff, money or order actions', () => {
    for (const p of SUPPORT_SESSION_PERMISSIONS) expect(MERCHANT_PERMISSIONS).toContain(p);
    for (const p of ['menu.write', 'zone.write', 'restaurant.pause', 'order.read'] as const) {
      expect(SUPPORT_SESSION_PERMISSIONS.has(p)).toBe(true);
    }
    for (const p of MERCHANT_PERMISSIONS) {
      if (/^(staff|payment|refund|pos|cash|report\.export)|order\.(accept|reject|cancel)/.test(p)) {
        expect(SUPPORT_SESSION_PERMISSIONS.has(p), p).toBe(false);
      }
    }
  });

  it('a start is routed to the owners by email and in-app', () => {
    expect(NOTIFICATION_EVENT_TYPES.has(SUPPORT_SESSION_STARTED)).toBe(true);
    expect(routeEvent(SUPPORT_SESSION_STARTED, {})).toEqual([
      {
        templateKey: 'merchant.support_session',
        audience: 'owners',
        channels: ['email', 'in_app'],
      },
    ]);
    const def = TEMPLATES['merchant.support_session'];
    expect(Object.keys(def.channels).sort()).toEqual(['email', 'in_app']);
  });
});

describe('admin validators', () => {
  it('write actions need a reason of 10–500 characters', () => {
    expect(av.adminReasonBody.safeParse({ reason }).success).toBe(true);
    expect(av.adminReasonBody.safeParse({ reason: 'too short' }).success).toBe(false);
    expect(av.adminReasonBody.safeParse({ reason: 'x'.repeat(501) }).success).toBe(false);
    expect(av.adminReasonBody.safeParse({}).success).toBe(false);
    expect(av.blockBody.parse({ reason })).toEqual({ reason, blockPhone: false });
  });

  it('search needs 2–100 characters', () => {
    expect(av.searchQuery.safeParse({ q: 'a' }).success).toBe(false);
    expect(av.searchQuery.safeParse({ q: ' ab ' }).data).toEqual({ q: 'ab' });
  });

  it('complaints', () => {
    expect(av.complaintListQuery.parse({ assignedTo: 'me' }).assignedTo).toBe('me');
    expect(av.complaintListQuery.safeParse({ assignedTo: 'bob' }).success).toBe(false);
    expect(
      av.createComplaintBody.safeParse({ category: 'late', subject: 'Order was 1 hour late' })
        .success,
    ).toBe(true);
    expect(av.createComplaintBody.safeParse({ category: 'cold', subject: 'Cold' }).success).toBe(
      false,
    );
    expect(av.updateComplaintBody.safeParse({ status: 'resolved' }).success).toBe(false);
    expect(av.complaintMessageBody.parse({ text: 'Called back' }).kind).toBe('support');
  });

  it('banners: https only, links may be app paths, end after start', () => {
    const base = {
      titleDa: 'Gratis levering',
      imageUrl: 'https://cdn.example.dk/b.jpg',
      startsAt: '2026-12-01T00:00:00Z',
    };
    expect(av.createBannerBody.safeParse(base).success).toBe(true);
    expect(
      av.createBannerBody.safeParse({ ...base, imageUrl: 'http://cdn.example.dk/b.jpg' }).success,
    ).toBe(false);
    expect(
      av.createBannerBody.safeParse({ ...base, imageUrl: 'javascript:alert(1)' }).success,
    ).toBe(false);
    expect(av.createBannerBody.safeParse({ ...base, linkUrl: '/restauranter/pizza' }).success).toBe(
      true,
    );
    expect(av.createBannerBody.safeParse({ ...base, linkUrl: '//evil.example' }).success).toBe(
      false,
    );
    expect(av.createBannerBody.safeParse({ ...base, endsAt: '2026-11-30T00:00:00Z' }).success).toBe(
      false,
    );
    expect(av.updateBannerBody.safeParse({}).success).toBe(false);
    // Exactly one image: an upload or an external url.
    const { imageUrl, ...noImage } = base;
    const imageMediaId = '0197f1d0-0000-7000-8000-000000000001';
    expect(av.createBannerBody.safeParse(noImage).success).toBe(false);
    expect(av.createBannerBody.safeParse({ ...noImage, imageMediaId }).success).toBe(true);
    expect(av.createBannerBody.safeParse({ ...base, imageMediaId }).success).toBe(false);
    expect(av.updateBannerBody.safeParse({ imageUrl, imageMediaId }).success).toBe(false);
  });

  it('service areas and cuisines', () => {
    expect(av.createAreaBody.safeParse({ name: 'Aarhus', postcodes: ['8000'] }).success).toBe(true);
    expect(av.createAreaBody.safeParse({ name: 'Aarhus', postcodes: ['800'] }).success).toBe(false);
    expect(av.createAreaBody.safeParse({ name: 'Aarhus', postcodes: [] }).success).toBe(false);
    expect(av.cuisineParams.safeParse({ code: 'thai' }).success).toBe(true);
    expect(av.cuisineParams.safeParse({ code: 'Thai Food' }).success).toBe(false);
    expect(av.serviceAreaCheckQuery.safeParse({ postcode: '8000' }).success).toBe(true);
  });

  it('settings, roles and support sessions', () => {
    expect(av.settingParams.safeParse({ key: 'checkout.max_restaurants' }).success).toBe(true);
    expect(av.settingParams.safeParse({ key: 'nope' }).success).toBe(false);
    expect(av.saveSettingBody.safeParse({ value: null, version: 0, reason }).success).toBe(true);
    expect(av.saveSettingBody.safeParse({ value: 2.5, version: 0, reason }).success).toBe(false);
    expect(av.setRoleBody.safeParse({ role: 'owner', reason }).success).toBe(false);
    expect(av.supportSessionListQuery.parse({})).toEqual({ all: false, active: true });
    expect(av.supportSessionListQuery.parse({ all: 'true', active: 'false' })).toMatchObject({
      all: true,
      active: false,
    });
  });
});
