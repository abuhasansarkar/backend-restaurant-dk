import { describe, expect, it } from 'vitest';
import { PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH } from '../../src/config/staff.js';
import { handleStaffEvent } from '../../src/jobs/handlers/staff-events.handler.js';
import type { RealtimeEmitter } from '../../src/realtime/emitter.js';
import { generatePairingCode } from '../../src/services/staff.service.js';
import {
  acceptInviteBody,
  inviteBody,
  pairDeviceBody,
  rolesBody,
} from '../../src/validators/staff.validators.js';
import { staffMessages } from '../../src/views/emails/staff.messages.js';

const R = '0193a3b4-0000-7000-8000-000000000001';

describe('pairing codes', () => {
  it('8 characters from the unambiguous alphabet, different every time', () => {
    const codes = new Set(Array.from({ length: 200 }, generatePairingCode));
    expect(codes.size).toBe(200);
    for (const c of codes) {
      expect(c).toHaveLength(PAIRING_CODE_LENGTH);
      for (const ch of c) expect(PAIRING_CODE_ALPHABET).toContain(ch);
      expect(c).not.toMatch(/[01OIL]/);
    }
  });

  it('typed codes are normalised; wrong ones refused before any lookup', () => {
    expect(pairDeviceBody.parse({ code: 'k7mx-4p2q' }).code).toBe('K7MX4P2Q');
    expect(pairDeviceBody.parse({ code: ' K7MX 4P2Q ' }).code).toBe('K7MX4P2Q');
    expect(pairDeviceBody.safeParse({ code: 'K7MX4P2' }).success).toBe(false);
    expect(pairDeviceBody.safeParse({ code: 'K7MX4P2O' }).success).toBe(false); // O
  });
});

describe('invite validation', () => {
  const roles = [{ restaurantId: R, role: 'driver' }];
  it('needs an email or a phone, and at least one role', () => {
    expect(inviteBody.safeParse({ roles }).success).toBe(false);
    expect(inviteBody.safeParse({ email: 'a@b.dk', roles: [] }).success).toBe(false);
    expect(inviteBody.safeParse({ email: 'a@b.dk', roles }).success).toBe(true);
  });
  it('normalises Danish mobile numbers and email case', () => {
    const parsed = inviteBody.parse({ phone: '20 20 20 20', email: 'Ali@Example.DK', roles });
    expect(parsed).toMatchObject({ phone: '+4520202020', email: 'ali@example.dk', locale: 'da' });
    expect(inviteBody.safeParse({ phone: '12', roles }).success).toBe(false);
  });
  it('no owner role, no duplicates', () => {
    expect(rolesBody.safeParse({ roles: [{ restaurantId: R, role: 'owner' }] }).success).toBe(
      false,
    );
    expect(rolesBody.safeParse({ roles: [roles[0], roles[0]] }).success).toBe(false);
    expect(
      rolesBody.safeParse({
        roles: [
          { restaurantId: R, role: 'driver' },
          { restaurantId: R, role: 'kitchen' },
        ],
      }).success,
    ).toBe(true);
  });
  it('accept: token required, details optional (the service says which are missing)', () => {
    expect(acceptInviteBody.safeParse({}).success).toBe(false);
    expect(acceptInviteBody.safeParse({ token: 'x'.repeat(43) }).success).toBe(true);
  });
});

describe('invite texts', () => {
  it('Danish and English, with the link and the 72 hours', () => {
    const da = staffMessages.inviteSms('da', 'Demo Pizzeria', 'https://x/staff/invite?token=t');
    expect(da).toContain('Demo Pizzeria har inviteret dig');
    expect(da).toContain('72 timer');
    expect(da).toContain('token=t');
    const en = staffMessages.inviteEmail('en', 'Demo Pizzeria', 'Ali', 'L');
    expect(en.subject).toBe('Invitation from Demo Pizzeria');
    expect(en.text).toContain('Hi Ali');
    expect(en.text).toContain('72 hours');
  });
});

describe('membership.changed → sockets', () => {
  const run = async (change: string) => {
    const kicked: string[] = [];
    const realtime: RealtimeEmitter = { emit: () => undefined, disconnect: (r) => kicked.push(r) };
    await handleStaffEvent(
      {
        outboxId: 1,
        aggregate: 'merchant',
        aggregateId: 'm',
        eventType: 'membership.changed',
        payload: { merchantId: 'm', userId: 'u1', change },
        occurredAt: new Date().toISOString(),
      },
      // The socket branch touches nothing else.
      { db: null as never, mailer: null as never, sms: null as never, appPublicUrl: '', realtime },
    );
    return kicked;
  };
  it('kicks on deactivation, removal and role changes; not when someone is added', async () => {
    expect(await run('deactivated')).toEqual(['user:u1']);
    expect(await run('removed')).toEqual(['user:u1']);
    expect(await run('roles_changed')).toEqual(['user:u1']);
    expect(await run('added')).toEqual([]);
    expect(await run('reactivated')).toEqual([]);
  });
});
