import { z } from 'zod';
import { PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH } from '../config/staff.js';
import { STAFF_ROLES } from '../models/merchants.js';
import { LOCALES } from '../models/users.js';
import { normalizePhone } from '../utils/phone.js';

const MAX_GRANTS = 50;

const roleGrant = z.object({ restaurantId: z.uuid(), role: z.enum(STAFF_ROLES) });

/** At least one role, no duplicates (F15 §6). */
const roles = z
  .array(roleGrant)
  .min(1)
  .max(MAX_GRANTS)
  .refine((list) => new Set(list.map((g) => `${g.restaurantId}:${g.role}`)).size === list.length, {
    message: 'Duplicate role',
  });

const email = z
  .email()
  .max(254)
  .transform((v) => v.trim().toLowerCase());

const phone = z
  .string()
  .max(24)
  .transform((v, ctx) => {
    const e164 = normalizePhone(v);
    if (!e164) {
      ctx.addIssue({ code: 'custom', message: 'Not a valid mobile number' });
      return z.NEVER;
    }
    return e164;
  });

const name = z.string().trim().min(1).max(80);

export const inviteBody = z
  .object({
    email: email.optional(),
    phone: phone.optional(),
    firstName: name.optional(),
    locale: z.enum(LOCALES).default('da'),
    roles,
  })
  .refine((b) => !!b.email || !!b.phone, {
    message: 'Give an email or a phone number',
    path: ['email'],
  });

export const inviteParams = z.object({ inviteId: z.uuid() });
export const membershipParams = z.object({ membershipId: z.uuid() });
export const rolesBody = z.object({ roles });
export const restaurantStaffParams = z.object({ restaurantId: z.uuid() });

export const createDeviceBody = z.object({ name: z.string().trim().min(1).max(60) });
export const deviceParams = z.object({ restaurantId: z.uuid(), deviceId: z.uuid() });

export const acceptInviteBody = z.object({
  token: z.string().min(20).max(200),
  /** New accounts only. */
  firstName: name.optional(),
  lastName: z.string().trim().max(80).optional(),
  /** New accounts from a phone invite: the email they will sign in with. */
  email: email.optional(),
  password: z.string().min(1).max(200).optional(),
});

/** "abcd-2345", "ABCD 2345" → "ABCD2345". */
export const pairDeviceBody = z.object({
  code: z
    .string()
    .max(20)
    .transform((v) => v.toUpperCase().replace(/[\s-]/g, ''))
    .pipe(
      z
        .string()
        .length(PAIRING_CODE_LENGTH)
        .regex(new RegExp(`^[${PAIRING_CODE_ALPHABET}]+$`), 'Invalid code'),
    ),
});

export type InviteBody = z.infer<typeof inviteBody>;
export type RolesBody = z.infer<typeof rolesBody>;
export type CreateDeviceBody = z.infer<typeof createDeviceBody>;
export type AcceptInviteBody = z.infer<typeof acceptInviteBody>;
export type PairDeviceBody = z.infer<typeof pairDeviceBody>;
