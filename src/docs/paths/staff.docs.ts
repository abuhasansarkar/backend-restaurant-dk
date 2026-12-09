import { z } from 'zod';
import { STAFF_ROLES } from '../../models/merchants.js';
import * as sv from '../../validators/staff.validators.js';
import { problemResponse, registry } from '../registry.js';
import { SessionSchema } from './auth.docs.js';
import { json, route, tenantErrors } from './merchant.docs.js';

// ---------- Schemas (F15) ----------

const RoleGrantSchema = z.object({ restaurantId: z.uuid(), role: z.enum(STAFF_ROLES) });

const InviteSchema = registry.register(
  'StaffInvite',
  z.object({
    id: z.uuid(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    firstName: z.string().nullable(),
    locale: z.enum(['da', 'en']),
    roles: z.array(RoleGrantSchema),
    expiresAt: z.iso.datetime(),
    lastSentAt: z.iso
      .datetime()
      .nullable()
      .openapi({ description: 'Null until the worker sent it' }),
    createdAt: z.iso.datetime(),
  }),
);

const StaffListSchema = registry.register(
  'RestaurantStaff',
  z.object({
    members: z.array(
      z.object({
        membershipId: z.uuid(),
        userId: z.uuid(),
        firstName: z.string().nullable(),
        lastName: z.string().nullable(),
        email: z.string().nullable(),
        phone: z.string().nullable(),
        lastLoginAt: z.iso.datetime().nullable(),
        isOwner: z.boolean(),
        status: z.enum(['active', 'deactivated']),
        rolesHere: z.array(z.enum(STAFF_ROLES)),
        roles: z.array(RoleGrantSchema).openapi({
          description: 'All roles in restaurants the viewer can see (PATCH …/roles replaces them)',
        }),
        manageable: z.boolean().openapi({
          description: 'May the viewer change roles / deactivate this person?',
        }),
      }),
    ),
    invites: z.array(InviteSchema),
    devices: z.array(
      z.object({
        id: z.uuid(),
        name: z.string(),
        paired: z.boolean(),
        pairedAt: z.iso.datetime().nullable(),
        pairingPending: z.boolean(),
        lastLoginAt: z.iso.datetime().nullable(),
        createdAt: z.iso.datetime(),
      }),
    ),
  }),
);

const PairingCodeSchema = z.object({
  pairingCode: z.string().openapi({ example: 'K7MX4P2Q', description: 'Shown once; 10 minutes' }),
  expiresAt: z.iso.datetime(),
});

const staffErrors = {
  ...tenantErrors,
  403: problemResponse('FORBIDDEN, MERCHANT_SUSPENDED, OWNER_PROTECTED, MANAGER_PROTECTED'),
  404: problemResponse('NOT_FOUND'),
};
const noContent = { 204: { description: 'Done' } };

const path = (
  id: Parameters<typeof route>[0],
  summary: string,
  request: Record<string, unknown>,
  ok: Record<number, unknown>,
  extra: Record<number, unknown> = {},
  description?: string,
) =>
  registry.registerPath({
    ...route(id),
    summary,
    ...(description ? { description } : {}),
    request,
    responses: { ...ok, ...staffErrors, ...extra },
  } as Parameters<typeof registry.registerPath>[0]);

path(
  'staff.list',
  'Staff of the restaurant: members (incl. deactivated), pending invites, kitchen screens',
  { params: sv.restaurantStaffParams },
  { 200: { description: 'Staff', ...json(StaffListSchema) } },
);
path(
  'staff.invite',
  'Invite someone by email and/or phone',
  { body: json(sv.inviteBody) },
  {
    201: {
      description: 'Invitation created; the link is sent by the worker',
      ...json(InviteSchema),
    },
  },
  {
    400: problemResponse('VALIDATION_FAILED, RESTAURANT_NOT_IN_MERCHANT'),
    409: problemResponse('ALREADY_STAFF, MEMBER_OF_OTHER_MERCHANT'),
    429: problemResponse('20 invites per merchant per hour'),
  },
  'Managers invite only into restaurants they manage and never as manager. The link works for 72 hours; an older pending invite to the same person is withdrawn. The person accepts with POST /auth/staff/accept-invite.',
);
path(
  'staff.inviteResend',
  'Send the link again (the old link stops working, 72 hours start again)',
  { params: sv.inviteParams },
  { 200: { description: 'Invitation', ...json(InviteSchema) } },
  { 409: problemResponse('INVITE_NOT_PENDING'), 429: problemResponse('Rate limited') },
);
path('staff.inviteRevoke', 'Withdraw an invitation', { params: sv.inviteParams }, noContent, {
  409: problemResponse('INVITE_NOT_PENDING'),
});
path(
  'staff.roles',
  "Replace a member's restaurant roles",
  { params: sv.membershipParams, body: json(sv.rolesBody) },
  noContent,
  {
    400: problemResponse('VALIDATION_FAILED, RESTAURANT_NOT_IN_MERCHANT'),
    409: problemResponse('DEVICE_ROLES_FIXED'),
  },
  'Takes effect on the next request; open sockets are closed so they rejoin with the new rights.',
);
path(
  'staff.deactivate',
  'Deactivate a member: access stops at once',
  { params: sv.membershipParams },
  noContent,
  { 409: problemResponse('CANNOT_CHANGE_SELF, LAST_OWNER') },
  'Every session is revoked, the next request is refused and open sockets are closed. Roles are kept for a reactivation. (Open delivery tasks are returned with F16.)',
);
path(
  'staff.reactivate',
  'Reactivate a member with their previous roles',
  { params: sv.membershipParams },
  noContent,
  { 409: problemResponse('MEMBER_OF_OTHER_MERCHANT') },
);
path(
  'device.create',
  'Create a kitchen screen login (role kitchen in this restaurant)',
  { body: json(sv.createDeviceBody) },
  {
    201: {
      description: 'Device and its one-time pairing code',
      ...json(PairingCodeSchema.extend({ device: z.object({ id: z.uuid(), name: z.string() }) })),
    },
  },
  {},
  'Type the code on the tablet (POST /auth/device/pair). The device then stays signed in (90 days after its last use) until removed.',
);
path(
  'device.pairingCode',
  'New pairing code (new or replaced tablet; the current one is signed out)',
  { params: sv.deviceParams },
  { 200: { description: 'Code', ...json(PairingCodeSchema) } },
);
path(
  'device.rename',
  'Rename a kitchen screen (it stays paired and signed in)',
  { params: sv.deviceParams, body: json(sv.createDeviceBody) },
  { 200: { description: 'Renamed', ...json(z.object({ id: z.uuid(), name: z.string() })) } },
);
path(
  'device.revoke',
  'Remove a kitchen screen: its login stops at once',
  { params: sv.deviceParams },
  noContent,
);

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/staff/accept-invite',
  tags: ['Auth'],
  summary: 'Accept a staff invitation (link from SMS or email)',
  description:
    'If the invited email/phone already has an account, sign in first (409 SIGN_IN_REQUIRED) and send the token again. Signed in without such an account: the signed-in account joins. Otherwise a new account is created and signed in: firstName, password, and email for phone invites (400 ACCOUNT_DETAILS_REQUIRED lists what is missing).',
  request: { body: json(sv.acceptInviteBody) },
  responses: {
    200: { description: 'Joined (session cookies set for new accounts)', ...json(SessionSchema) },
    400: problemResponse('TOKEN_INVALID, ACCOUNT_DETAILS_REQUIRED, WEAK_PASSWORD'),
    403: problemResponse('ACCOUNT_BLOCKED'),
    409: problemResponse(
      'SIGN_IN_REQUIRED, WRONG_ACCOUNT, ALREADY_STAFF, MEMBER_OF_OTHER_MERCHANT',
    ),
    429: problemResponse('Rate limited'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/device/pair',
  tags: ['Auth'],
  summary: 'Pair a kitchen screen with its one-time code',
  request: { body: json(sv.pairDeviceBody) },
  responses: {
    200: { description: 'Device session (cookies set)', ...json(SessionSchema) },
    400: problemResponse('PAIRING_CODE_INVALID'),
    429: problemResponse('10 attempts per 15 minutes'),
  },
});
