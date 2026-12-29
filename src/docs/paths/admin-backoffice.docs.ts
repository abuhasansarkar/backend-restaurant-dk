import { z } from 'zod';
import { ADMIN_INVITE_TTL_HOURS, SUPPORT_SESSION_MINUTES } from '../../config/admin.js';
import { SETTING_KEYS } from '../../config/settings.js';
import { COMPLAINT_CATEGORIES, COMPLAINT_SOURCES, COMPLAINT_STATUSES } from '../../models/admin.js';
import * as av from '../../validators/admin.validators.js';
import { PLATFORM_IMAGE_SLOT_NAMES } from '../../config/media.js';
import { platformPresignBody } from '../../validators/media.validators.js';
import { problemResponse, registry } from '../registry.js';
import { MediaSchema, UploadSlotSchema } from './media.docs.js';
import { ImageSchema } from './restaurant.docs.js';

// ---------- Schemas (F21) ----------

const json = (schema: z.ZodType) => ({ content: { 'application/json': { schema } } });
const list = (schema: z.ZodType) => json(z.object({ items: z.array(schema) }));
const loose = (name: string, description: string) =>
  z.record(z.string(), z.unknown()).openapi(name, { description });

const MetricsSchema = registry.register(
  'AdminLiveMetrics',
  z.object({
    businessDate: z.iso.date(),
    generatedAt: z.iso.datetime(),
    ordersToday: z.number().int(),
    completedToday: z.number().int(),
    gmvTodayOre: z.number().int().openapi({ description: 'Informational: not lost orders' }),
    rejectedToday: z.number().int(),
    expiredToday: z.number().int(),
    rejectionRate: z.number().nullable(),
    averageAcceptanceSeconds: z.number().int().nullable(),
    unacceptedNow: z.number().int(),
    escalatedNow: z.number().int(),
    oldestUnacceptedAt: z.iso.datetime().nullable(),
    liveRestaurants: z.number().int(),
    pausedRestaurants: z.number().int(),
    failedDeliveriesToday: z.number().int(),
    openComplaints: z.number().int(),
    pendingApplications: z.number().int(),
    outbox: z
      .object({
        oldestPendingAgeS: z.number().int(),
        deadCount: z.number().int(),
        publishFailures1m: z.number().int(),
      })
      .openapi({
        description:
          'F30: the event pipeline. Alert when the oldest pending event is older than 60 s or any event is dead.',
      }),
  }),
);

const ComplaintSchema = registry.register(
  'Complaint',
  z.object({
    id: z.uuid(),
    category: z.enum(COMPLAINT_CATEGORIES),
    status: z.enum(COMPLAINT_STATUSES),
    source: z.enum(COMPLAINT_SOURCES).openapi({
      description: 'support: opened by support · customer: reported from the order page (C11)',
    }),
    subject: z.string(),
    restaurantOrderId: z.uuid().nullable(),
    checkoutId: z.uuid().nullable(),
    customerUserId: z.uuid().nullable(),
    restaurantId: z.uuid().nullable(),
    assignedTo: z.uuid().nullable(),
    messages: z.array(
      z.object({
        at: z.iso.datetime(),
        authorUserId: z.uuid().nullable(),
        kind: z.enum(['customer', 'support']),
        text: z.string(),
      }),
    ),
    photos: z.array(z.object({ id: z.uuid(), ready: z.boolean() })).openapi({
      description: "The customer's photos (F32); not ready = still processing or unusable",
    }),
    resolution: z.string().nullable(),
    resolvedAt: z.iso.datetime().nullable(),
    createdBy: z.uuid().nullable(),
    version: z.number().int(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  }),
);

const BannerSchema = registry.register(
  'Banner',
  z.object({
    id: z.uuid(),
    titleDa: z.string(),
    titleEn: z.string().nullable(),
    image: ImageSchema.openapi({ description: 'null for an external image' }),
    imageUrl: z.string().openapi({ description: 'The uploaded or external image, as one URL' }),
    linkUrl: z.string().nullable(),
    startsAt: z.iso.datetime(),
    endsAt: z.iso.datetime().nullable(),
    cities: z.array(z.string()),
    active: z.boolean(),
    sort: z.number().int(),
  }),
);

const ServiceAreaSchema = registry.register(
  'ServiceArea',
  z.object({
    id: z.uuid(),
    name: z.string(),
    postcodes: z.array(z.string()),
    active: z.boolean(),
    updatedAt: z.iso.datetime(),
  }),
);

const CuisineSchema = z.object({
  code: z.string(),
  nameDa: z.string(),
  nameEn: z.string(),
  sort: z.number().int(),
  restaurants: z.number().int().optional(),
  image: ImageSchema,
});

const PlatformImageSchema = registry.register(
  'PlatformImage',
  z.object({
    slot: z.enum(PLATFORM_IMAGE_SLOT_NAMES),
    image: ImageSchema.openapi({ description: 'null = the app shows its built-in look' }),
  }),
);

const SettingSchema = registry.register(
  'AppSetting',
  z.object({
    key: z.enum(SETTING_KEYS as [string, ...string[]]),
    value: z.number().int(),
    default: z.number().int(),
    min: z.number().int(),
    max: z.number().int(),
    unit: z.string(),
    description: z.string(),
    overridden: z.boolean(),
    version: z.number().int().openapi({ description: 'Send it back when saving; 0 = default' }),
    updatedAt: z.iso.datetime().nullable(),
    updatedBy: z.string().nullable(),
  }),
);

const AdminUserSchema = z.object({
  userId: z.uuid(),
  name: z.string().nullable(),
  email: z.string().nullable(),
  status: z.string(),
  role: z.enum(['super', 'support', 'sales']),
  lastLoginAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

const SupportSessionSchema = registry.register(
  'SupportSession',
  z.object({
    id: z.uuid(),
    adminUserId: z.uuid(),
    restaurantId: z.uuid(),
    merchantId: z.uuid(),
    reason: z.string(),
    startedAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    endedAt: z.iso.datetime().nullable(),
    active: z.boolean(),
    restaurantName: z.string().optional(),
    adminEmail: z.string().nullable().optional(),
    header: z.object({ name: z.literal('X-Support-Session'), value: z.uuid() }),
  }),
);

// ---------- Paths ----------

const errors = {
  400: problemResponse('VALIDATION_FAILED'),
  401: problemResponse('UNAUTHORIZED'),
  403: problemResponse('FORBIDDEN, ADMIN_IP_NOT_ALLOWED'),
};
const notFound = { 404: problemResponse('NOT_FOUND') };
const conflict = (codes: string) => ({ 409: problemResponse(codes) });
const idParam = av.adminIdParams;
const reasonNote = 'Reason 10–500 characters; audited.';

function path(
  method: 'get' | 'post' | 'put' | 'patch' | 'delete',
  url: string,
  permission: string,
  summary: string,
  request: Record<string, unknown>,
  responses: Record<number, unknown>,
  description?: string,
) {
  registry.registerPath({
    method,
    path: `/api/v1/admin${url}`,
    tags: ['Admin'],
    summary,
    ...(description ? { description } : {}),
    'x-permissions': [permission],
    request,
    responses: { ...responses, ...errors },
  } as Parameters<typeof registry.registerPath>[0]);
}
const body = (schema: z.ZodType) => ({ body: json(schema) });

path(
  'get',
  '/metrics/live',
  'admin.dashboard.read',
  'Live dashboard',
  {},
  { 200: { description: 'Metrics', ...json(MetricsSchema) } },
  'Today = the business day (04:00 cut-off, Copenhagen). Unaccepted = placed and released, right now.',
);
path(
  'get',
  '/search',
  'admin.dashboard.read',
  'Search orders, customers and restaurants',
  { query: av.searchQuery },
  {
    200: {
      description: 'Up to 10 per section; a section is null without the permission for it',
      ...json(
        z.object({
          q: z.string(),
          orders: z.array(z.record(z.string(), z.unknown())).nullable(),
          customers: z.array(z.record(z.string(), z.unknown())).nullable(),
          restaurants: z.array(z.record(z.string(), z.unknown())).nullable(),
        }),
      ),
    },
  },
  'Order number, phone (any Danish spelling: 61234567, +45 61 23 45 67), email, name, CVR, slug or an id. Orders and customers need `admin.order.read` / `admin.customer.read` (super, support); restaurants `admin.merchant.read`.',
);

path(
  'get',
  '/merchants',
  'admin.merchant.read',
  'Merchants',
  { query: av.merchantListQuery },
  {
    200: { description: 'Newest first, 50 per page', ...list(loose('AdminMerchant', 'Merchant')) },
  },
);
path(
  'get',
  '/merchants/{id}',
  'admin.merchant.read',
  'A merchant with restaurants, members (with roles) and terminals',
  { params: idParam },
  {
    200: { description: 'Merchant', ...json(loose('AdminMerchantDetail', 'Merchant')) },
    ...notFound,
  },
);
path(
  'get',
  '/restaurants',
  'admin.merchant.read',
  'Restaurants',
  { query: av.restaurantListQuery },
  {
    200: {
      description: 'Newest first, 50 per page',
      ...list(loose('AdminRestaurant', 'Restaurant')),
    },
  },
);
path(
  'get',
  '/restaurants/{id}',
  'admin.merchant.read',
  'A restaurant with order counts, menu and zones, complaints and running support sessions',
  { params: idParam },
  {
    200: { description: 'Restaurant', ...json(loose('AdminRestaurantDetail', 'Restaurant')) },
    ...notFound,
  },
);

path(
  'get',
  '/checkouts',
  'admin.order.read',
  'Checkouts (search by order number, phone, email or id; filter by state and Copenhagen date range)',
  { query: av.checkoutsQuery },
  { 200: { description: 'Newest first', ...list(loose('AdminCheckoutListItem', 'Checkout')) } },
);
path(
  'get',
  '/checkouts/{id}',
  'admin.order.read',
  'The whole checkout and its timeline',
  { params: idParam },
  {
    200: {
      description: 'Checkout',
      ...json(
        z.object({
          id: z.uuid(),
          createdAt: z.iso.datetime(),
          totalOre: z.number().int(),
          contact: z.object({ name: z.string(), phone: z.string() }),
          locale: z.string(),
          customer: z.record(z.string(), z.unknown()).nullable(),
          orders: z.array(z.record(z.string(), z.unknown())),
          timeline: z.array(
            z
              .object({
                at: z.iso.datetime(),
                kind: z.enum([
                  'order_status',
                  'delivery_status',
                  'payment',
                  'notification',
                  'audit',
                  'complaint',
                ]),
                orderId: z.uuid().nullable(),
              })
              .catchall(z.unknown()),
          ),
        }),
      ),
    },
    ...notFound,
  },
  'Orders with lines, payment, every delivery assignment, collections and refunds. The timeline merges status changes, deliveries, money, messages sent (with failures), audit entries and complaints, oldest first. Support cancels with `POST /admin/orders/{orderId}/cancel`.',
);

path(
  'get',
  '/customers',
  'admin.customer.read',
  'Customers (search by name, email, phone or id)',
  { query: av.pagedSearchQuery },
  { 200: { description: 'Newest first', ...list(loose('AdminCustomerListItem', 'Customer')) } },
);
path(
  'get',
  '/customers/{id}',
  'admin.customer.read',
  'A customer with order counts, recent checkouts and complaints',
  { params: idParam },
  { 200: { description: 'Customer', ...json(loose('AdminCustomer', 'Customer')) }, ...notFound },
);
path(
  'post',
  '/customers/{id}/block',
  'admin.customer.block',
  'Block a customer (login and ordering)',
  { params: idParam, ...body(av.blockBody) },
  {
    200: { description: 'The customer', ...json(loose('AdminCustomerBlocked', 'Customer')) },
    ...notFound,
    ...conflict('ALREADY_BLOCKED, NOT_A_CUSTOMER (admins and deleted accounts)'),
  },
  `Ends every session. \`blockPhone\` also refuses guest checkouts with the phone number. ${reasonNote}`,
);
path(
  'post',
  '/customers/{id}/unblock',
  'admin.customer.block',
  'Unblock a customer (and the phone number)',
  { params: idParam, ...body(av.adminReasonBody) },
  {
    200: { description: 'The customer', ...json(loose('AdminCustomerUnblocked', 'Customer')) },
    ...notFound,
    ...conflict('NOT_BLOCKED'),
  },
  reasonNote,
);

path(
  'get',
  '/complaints',
  'admin.complaint.manage',
  'Complaints',
  { query: av.complaintListQuery },
  { 200: { description: 'Newest first', ...list(ComplaintSchema) } },
);
path(
  'post',
  '/complaints',
  'admin.complaint.manage',
  'Open a complaint',
  { ...body(av.createComplaintBody) },
  {
    201: { description: 'Opened', ...json(ComplaintSchema) },
    ...notFound,
  },
  'Link at least one of order, checkout, customer, restaurant (`COMPLAINT_LINK_REQUIRED`); an order fills in the others. Assigned = `in_progress`. `ASSIGNEE_NOT_SUPPORT` for non-support admins.',
);
path(
  'get',
  '/complaints/{id}',
  'admin.complaint.manage',
  'One complaint',
  { params: idParam },
  { 200: { description: 'Complaint', ...json(ComplaintSchema) }, ...notFound },
);
path(
  'get',
  '/complaints/{id}/photos/{photoId}',
  'admin.complaint.manage',
  "One of the customer's photos (WebP)",
  { params: av.complaintPhotoParams, query: av.complaintPhotoQuery },
  {
    200: {
      description: 'The image',
      content: { 'image/webp': { schema: z.string().openapi({ format: 'binary' }) } },
    },
    ...notFound,
  },
);
path(
  'patch',
  '/complaints/{id}',
  'admin.complaint.manage',
  'Change status, category or assignee',
  { params: idParam, ...body(av.updateComplaintBody) },
  {
    200: { description: 'Updated', ...json(ComplaintSchema) },
    ...notFound,
    ...conflict('COMPLAINT_VERSION_CONFLICT'),
  },
  '`resolved` needs a `resolution` (`RESOLUTION_REQUIRED`); another status reopens it. Send the `version` you read. Audited.',
);
path(
  'post',
  '/complaints/{id}/messages',
  'admin.complaint.manage',
  'Add a note',
  { params: idParam, ...body(av.complaintMessageBody) },
  { 201: { description: 'The complaint', ...json(ComplaintSchema) }, ...notFound },
  '`customer`: what the customer said; `support`: an internal note. Notes are never edited.',
);

path(
  'get',
  '/cuisines',
  'admin.settings.write',
  'Cuisine tags (with usage)',
  {},
  {
    200: { description: 'Cuisines', ...list(CuisineSchema) },
  },
);
path(
  'post',
  '/cuisines',
  'admin.settings.write',
  'Add a cuisine tag',
  { ...body(av.createCuisineBody) },
  { 201: { description: 'Added', ...json(CuisineSchema) }, ...conflict('CUISINE_EXISTS') },
);
path(
  'patch',
  '/cuisines/{code}',
  'admin.settings.write',
  'Rename or re-sort a cuisine tag',
  { params: av.cuisineParams, ...body(av.updateCuisineBody) },
  { 200: { description: 'Updated', ...json(CuisineSchema) }, ...notFound },
);
path(
  'delete',
  '/cuisines/{code}',
  'admin.settings.write',
  'Delete an unused cuisine tag',
  { params: av.cuisineParams },
  { 204: { description: 'Deleted' }, ...notFound, ...conflict('CUISINE_IN_USE') },
);

path(
  'get',
  '/banners',
  'admin.settings.write',
  'Banners',
  {},
  {
    200: { description: 'Banners', ...list(BannerSchema) },
  },
);
path(
  'post',
  '/banners',
  'admin.settings.write',
  'Add a banner',
  { ...body(av.createBannerBody) },
  { 201: { description: 'Added', ...json(BannerSchema) } },
  'The image is a ready upload (`imageMediaId`, purpose `banner`) or an external https URL (`imageUrl`). ' +
    'Links are https or an app path. `cities` are service area names; empty = everywhere.',
);
path(
  'patch',
  '/banners/{id}',
  'admin.settings.write',
  'Change a banner',
  { params: idParam, ...body(av.updateBannerBody) },
  { 200: { description: 'Updated', ...json(BannerSchema) }, ...notFound },
);
path(
  'delete',
  '/banners/{id}',
  'admin.settings.write',
  'Delete a banner',
  { params: idParam },
  { 204: { description: 'Deleted' }, ...notFound },
);

// The platform's own images: restaurants manage theirs through the merchant routes.
const mediaIdParam = z.object({ mediaId: z.uuid() });
path(
  'post',
  '/uploads/presign',
  'admin.settings.write',
  'Start uploading a platform image',
  { ...body(platformPresignBody) },
  {
    201: { description: 'Upload slot', ...json(UploadSlotSchema) },
    400: problemResponse('VALIDATION_FAILED, FILE_TOO_LARGE'),
    429: problemResponse('RATE_LIMITED'),
    503: problemResponse('STORAGE_NOT_CONFIGURED'),
  },
  'Purposes `banner`, `cuisine` and `platform` (fixed places in the apps). Works like the restaurant upload.',
);
path(
  'post',
  '/uploads/{mediaId}/complete',
  'admin.settings.write',
  'The file is uploaded: start processing (idempotent)',
  { params: mediaIdParam },
  {
    202: { description: 'Processing', ...json(MediaSchema) },
    200: { description: 'Already processed (ready or failed)', ...json(MediaSchema) },
    ...notFound,
    ...conflict('UPLOAD_MISSING'),
  },
);
path(
  'get',
  '/uploads/{mediaId}',
  'admin.settings.write',
  'Upload status and variant URLs (poll until ready or failed)',
  { params: mediaIdParam },
  { 200: { description: 'Upload', ...json(MediaSchema) }, ...notFound },
);
path(
  'get',
  '/platform-images',
  'admin.settings.write',
  'Images of the fixed places in the apps',
  {},
  { 200: { description: 'Every slot', ...list(PlatformImageSchema) } },
);
path(
  'put',
  '/platform-images/{slot}',
  'admin.settings.write',
  'Choose the image of a place in the apps',
  { params: av.platformImageParams, ...body(av.platformImageBody) },
  { 200: { description: 'Every slot', ...list(PlatformImageSchema) } },
  'A ready upload with purpose `platform`; null goes back to the built-in look.',
);

path(
  'get',
  '/service-areas',
  'admin.settings.write',
  'Service areas',
  {},
  {
    200: { description: 'Areas', ...list(ServiceAreaSchema) },
  },
);
path(
  'post',
  '/service-areas',
  'admin.settings.write',
  'Open a city (postcodes)',
  { ...body(av.createAreaBody) },
  {
    201: { description: 'Added', ...json(ServiceAreaSchema) },
    ...conflict('SERVICE_AREA_EXISTS, POSTCODE_IN_OTHER_AREA'),
  },
  'Once any area is active, discovery with a `postcode` outside every active area returns no restaurants and `serviceArea.available: false` ("Not available in your area yet"). With none, everywhere is open.',
);
path(
  'patch',
  '/service-areas/{id}',
  'admin.settings.write',
  'Change an area',
  { params: idParam, ...body(av.updateAreaBody) },
  {
    200: { description: 'Updated', ...json(ServiceAreaSchema) },
    ...notFound,
    ...conflict('SERVICE_AREA_EXISTS, POSTCODE_IN_OTHER_AREA'),
  },
);
path(
  'delete',
  '/service-areas/{id}',
  'admin.settings.write',
  'Delete an area',
  { params: idParam },
  { 204: { description: 'Deleted' }, ...notFound },
);

path(
  'get',
  '/settings',
  'admin.settings.write',
  'Platform settings',
  {},
  {
    200: { description: 'Every setting with its bounds and default', ...list(SettingSchema) },
  },
);
path(
  'put',
  '/settings/{key}',
  'admin.settings.write',
  'Change a platform setting',
  { params: av.settingParams, ...body(av.saveSettingBody) },
  {
    200: { description: 'Saved', ...json(SettingSchema) },
    ...conflict('SETTINGS_VERSION_CONFLICT'),
  },
  `\`value: null\` = back to the default. Out of bounds or expiry ≤ escalation → 400. Applies within 15 s in every process. ${reasonNote}`,
);

path(
  'get',
  '/admin-users',
  'admin.user.manage',
  'Admin accounts',
  {},
  {
    200: { description: 'Admins', ...list(AdminUserSchema) },
  },
);
path(
  'patch',
  '/admin-users/{userId}',
  'admin.user.manage',
  "Change an admin's role",
  { params: av.adminUserParams, ...body(av.setRoleBody) },
  {
    200: { description: 'Admins', ...list(AdminUserSchema) },
    ...notFound,
    ...conflict('CANNOT_CHANGE_SELF, LAST_SUPER_ADMIN, ROLE_UNCHANGED'),
  },
  `Their sessions end; the new role applies at the next sign-in. New admins are invited (POST /admin-invites). ${reasonNote}`,
);
path(
  'post',
  '/admin-users/{userId}/revoke',
  'admin.user.manage',
  'Remove admin access',
  { params: av.adminUserParams, ...body(av.adminReasonBody) },
  {
    204: { description: 'Removed' },
    ...notFound,
    ...conflict('CANNOT_CHANGE_SELF, LAST_SUPER_ADMIN'),
  },
  `The account stays; its sessions end. ${reasonNote}`,
);

// ---------- admin invitations (SA02) ----------

const AdminInviteSchema = registry.register(
  'AdminInvite',
  z.object({
    id: z.uuid(),
    email: z.string(),
    role: z.enum(['super', 'support', 'sales']),
    name: z.string().nullable(),
    expiresAt: z.iso.datetime(),
    lastSentAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
  }),
);
path(
  'get',
  '/admin-invites',
  'admin.user.manage',
  'Pending admin invitations',
  {},
  { 200: { description: 'Newest first', ...list(AdminInviteSchema) } },
);
path(
  'post',
  '/admin-invites',
  'admin.user.manage',
  'Invite an admin by email',
  { ...body(av.inviteAdminBody) },
  {
    201: { description: 'Invited (the email is sent by the worker)', ...json(AdminInviteSchema) },
    ...conflict('ALREADY_ADMIN, INVITE_PENDING'),
  },
  `The link works for ${ADMIN_INVITE_TTL_HOURS} hours. The invitee sets up an authenticator app and a password themselves (POST /auth/admin-invite/enrol, then /accept), so the TOTP secret never reaches the inviting admin. An email that already has an account (e.g. a former admin) keeps its password. ${reasonNote}`,
);
path(
  'post',
  '/admin-invites/{id}/resend',
  'admin.user.manage',
  'Send the invitation again (the old link stops working)',
  { params: av.adminInviteParams },
  {
    200: { description: 'Invitation', ...json(AdminInviteSchema) },
    ...conflict('INVITE_NOT_PENDING'),
  },
);
path(
  'post',
  '/admin-invites/{id}/revoke',
  'admin.user.manage',
  'Withdraw an invitation',
  { params: av.adminInviteParams, ...body(av.adminReasonBody) },
  { 204: { description: 'Withdrawn' }, ...conflict('INVITE_NOT_PENDING') },
  reasonNote,
);

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/admin-invite/enrol',
  tags: ['Auth'],
  summary: 'Admin invitation: get a TOTP secret for the authenticator app',
  description:
    'Public with the emailed token. Returns a new secret each time (until accepted); render `otpauthUrl` as a QR code. `existingAccount: true` means: accept with the current password of that account. Same IP allow-list as /admin.',
  request: { body: json(av.adminInviteTokenBody) },
  responses: {
    200: {
      description: 'Secret for the invitee only',
      ...json(
        z.object({
          email: z.string(),
          role: z.enum(['super', 'support', 'sales']),
          firstName: z.string().nullable(),
          lastName: z.string().nullable(),
          existingAccount: z.boolean(),
          secret: z.string(),
          otpauthUrl: z.string(),
        }),
      ),
    },
    400: problemResponse('TOKEN_INVALID'),
    403: problemResponse('ADMIN_IP_NOT_ALLOWED'),
    429: problemResponse('RATE_LIMITED'),
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/admin-invite/accept',
  tags: ['Auth'],
  summary: 'Admin invitation: confirm a code, set the password, become an admin',
  description:
    'The 6-digit code from the authenticator app proves the enrolment. New accounts get `password` (same rules as registration); existing accounts must send their current password. Then sign in at /auth/login as usual (TOTP required).',
  request: { body: json(av.acceptAdminInviteBody) },
  responses: {
    201: {
      description: 'Admin created',
      ...json(z.object({ email: z.string(), role: z.enum(['super', 'support', 'sales']) })),
    },
    400: problemResponse('TOKEN_INVALID, TOTP_INVALID, WEAK_PASSWORD, VALIDATION_FAILED'),
    401: problemResponse('INVALID_CREDENTIALS (existing account, wrong password)'),
    403: problemResponse('ACCOUNT_BLOCKED, ADMIN_IP_NOT_ALLOWED'),
    409: problemResponse('TOTP_NOT_ENROLLED, ALREADY_ADMIN'),
    429: problemResponse('RATE_LIMITED'),
  },
});

path(
  'get',
  '/support-sessions',
  'admin.support.session',
  'Support sessions',
  { query: av.supportSessionListQuery },
  { 200: { description: 'Newest first', ...list(SupportSessionSchema) } },
  'Your own, running ones by default. `all=true` shows everyone’s (super admins).',
);
path(
  'post',
  '/support-sessions',
  'admin.support.session',
  'Act as support in a restaurant',
  { ...body(av.startSupportSessionBody) },
  { 201: { description: 'Started', ...json(SupportSessionSchema) }, ...notFound },
  `For ${SUPPORT_SESSION_MINUTES} minutes, send \`X-Support-Session: {id}\` on that restaurant's merchant routes (\`/api/v1/merchant/restaurants/{restaurantId}/…\`). Allowed there: profile, hours, pause, uploads, zones, menu and prices, reading orders and reports; not staff, money or order actions. Every change is tagged with the session in the audit log, and the owners get an email and an in-app message. After the end: 403 \`SUPPORT_SESSION_EXPIRED\`. ${reasonNote}`,
);
path(
  'delete',
  '/support-sessions/{id}',
  'admin.support.session',
  'End a support session',
  { params: idParam },
  { 200: { description: 'Ended', ...json(SupportSessionSchema) }, ...notFound },
  'Your own (super admins: anyone’s). Ending twice is fine.',
);

// ---------- Public ----------

registry.registerPath({
  method: 'get',
  path: '/api/v1/platform-images',
  tags: ['Public'],
  summary: 'Images super admins chose for fixed places in the apps',
  description: 'Every slot; `image` is null where the app shows its built-in look. Cached 60 s.',
  responses: { 200: { description: 'Platform images', ...list(PlatformImageSchema) } },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/banners',
  tags: ['Public'],
  summary: 'Banners to show now',
  description: 'Active, started and not ended; for a city also its own. Cached 60 s.',
  request: { query: av.bannersQuery },
  responses: {
    200: {
      description: 'Banners',
      ...list(
        z.object({
          id: z.uuid(),
          title: z.string(),
          titleEn: z.string().nullable(),
          image: ImageSchema,
          imageUrl: z.string(),
          linkUrl: z.string().nullable(),
        }),
      ),
    },
  },
});
registry.registerPath({
  method: 'get',
  path: '/api/v1/service-areas/check',
  tags: ['Public'],
  summary: 'Is the marketplace open at a postcode?',
  description: 'With no active service area at all, every postcode is open (`configured: false`).',
  request: { query: av.serviceAreaCheckQuery },
  responses: {
    200: {
      description: 'Answer',
      ...json(
        z.object({
          postcode: z.string(),
          available: z.boolean(),
          area: z.string().nullable(),
          configured: z.boolean(),
        }),
      ),
    },
    400: problemResponse('VALIDATION_FAILED'),
  },
});

// ---------- DAC7 (F29) ----------

path(
  'get',
  '/exports/dac7',
  'admin.export.dac7',
  'DAC7 yearly seller file (CSV, super)',
  {
    query: av.dac7ExportQuery,
    headers: z.object({
      'x-totp-code': z
        .string()
        .regex(/^\d{6}$/)
        .openapi({
          description:
            'A fresh authenticator code (step-up), accepted once: not the code used to sign in.',
        }),
    }),
  },
  {
    200: {
      description: 'CSV file, streamed (`dac7-YYYY.csv`)',
      content: { 'text/csv': { schema: z.string().openapi({ format: 'binary' }) } },
    },
    401: problemResponse('UNAUTHORIZED, TOTP_REQUIRED, TOTP_INVALID'),
    422: problemResponse('DAC7_PERIOD_INCOMPLETE'),
  },
  [
    '⚠️ **The file contains bank account numbers and CVRs.** Store it only where the DAC7 filing is prepared; never e-mail it, never attach it to a ticket. Responses are `no-store` and not logged; every download is audited (`dac7.exported`: year, seller count, override; no CVRs, bank numbers or amounts).',
    '',
    'One row per seller (merchant) with completed orders or refunds in the Copenhagen calendar year: identity (legal name, CVR as TIN and registration number, address, bank details, restaurants as `id:name`), gross, refunds, net, activities (completed orders) and fees (always 0: no commission) for the year and Q1–Q4, the split by `cod_cash`, `cod_terminal` and `online`, `missingFields` (identity gaps) and `excludedReason` (empty unless `dac7.exclusions` flags small sellers).',
    '',
    'The header block prints the open ⚖️ choices (`dac7.consideration_basis`, `dac7.period_date`, `dac7.exclusions`), which are app settings (`PUT /admin/settings/{key}`). The current year is refused (422) unless `override=true` with a `reason` (10+ characters, audited); a future year is always refused. Danish spreadsheet format: `;`, decimal comma, UTF-8 BOM.',
  ].join('\n'),
);

// ---------- Outbox (F30) ----------

const OutboxEventSchema = registry.register(
  'OutboxEvent',
  z.object({
    id: z.number().int(),
    aggregate: z.string(),
    aggregateId: z.string(),
    eventType: z.string(),
    status: z.enum(['pending', 'published', 'dead']),
    attempts: z.number().int(),
    lastError: z.string().nullable(),
    payload: z.record(z.string(), z.unknown()),
    createdAt: z.iso.datetime(),
    nextAttemptAt: z.iso.datetime(),
    lastFailedAt: z.iso.datetime().nullable(),
    publishedAt: z.iso.datetime().nullable(),
    deadAt: z.iso.datetime().nullable(),
  }),
);

path(
  'get',
  '/outbox',
  'admin.outbox.replay',
  'Outbox events by status (super)',
  { query: av.outboxListQuery },
  {
    200: {
      description: 'Newest first',
      ...json(
        z.object({ items: z.array(OutboxEventSchema), nextBefore: z.number().int().nullable() }),
      ),
    },
  },
  'Domain events are published at least once, in order per aggregate. A failed publish waits (2^attempts s, at most 15 min, ± 20 %); after 10 attempts the event is `dead` and the later events of its aggregate wait behind it. `status=pending` shows the backlog.',
);
path(
  'post',
  '/outbox/{id}/replay',
  'admin.outbox.replay',
  'Replay a dead outbox event (super)',
  { params: av.outboxParams, ...body(av.adminReasonBody) },
  {
    200: { description: 'Pending again, attempts 0', ...json(OutboxEventSchema) },
    ...notFound,
    ...conflict('OUTBOX_NOT_DEAD'),
  },
  `Fix the cause first (the event's \`lastError\`). Consumers are idempotent by outbox id, so a replay is safe. ${reasonNote}`,
);

// ---------- platform-wide lists (AD12, SA08, SA09) ----------

const pagedList = (schema: z.ZodType, extra: Record<string, z.ZodType> = {}) =>
  json(
    z.object({
      items: z.array(schema),
      total: z.number().int(),
      pageSize: z.number().int(),
      ...extra,
    }),
  );
const ref = z.object({ id: z.uuid(), name: z.string() });
const merchantRef = z.object({ id: z.uuid(), legalName: z.string(), cvr: z.string() });

const AdminPosDeviceSchema = registry.register(
  'AdminPosDevice',
  z.object({
    id: z.uuid(),
    provider: z.string(),
    serialNo: z.string(),
    invoiceNo: z.string(),
    terminalId: z.string().nullable(),
    status: z.string(),
    matchResult: z.string(),
    statusReason: z.string().nullable(),
    verifiedAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    merchant: merchantRef,
    restaurant: ref.nullable(),
    lastTransactionAt: z.iso.datetime().nullable(),
  }),
);
path(
  'get',
  '/pos-devices',
  'admin.merchant.read',
  'Terminals of every merchant (AD12)',
  { query: av.adminPosDevicesQuery },
  { 200: { description: 'Newest first', ...pagedList(AdminPosDeviceSchema) } },
  '`q`: serial, vendor terminal id or invoice (partial), company name or restaurant (partial), or the exact CVR. Deactivate/reactivate with POST /pos-devices/{id}/deactivate|reactivate.',
);

const AdminPaymentSessionSchema = registry.register(
  'AdminPaymentSession',
  z.object({
    id: z.uuid(),
    checkoutId: z.uuid(),
    provider: z.string(),
    method: z.string(),
    status: z.string(),
    totalOre: z.number().int(),
    orderNumbers: z.string(),
    restaurants: z.string(),
    expiresAt: z.iso.datetime(),
    confirmedAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
  }),
);
path(
  'get',
  '/payments/sessions',
  'admin.payment.read',
  'Online payment sessions (SA08)',
  { query: av.adminPaymentSessionsQuery },
  {
    200: {
      description: 'Newest first',
      ...pagedList(AdminPaymentSessionSchema, {
        last24h: z.record(z.string(), z.number().int()).openapi({
          description: 'Sessions of the last 24 hours by status (provider health at a glance)',
        }),
      }),
    },
  },
  'Ids and amounts only: card data never reaches the platform. Refund an order with POST /orders/{orderId}/refunds.',
);

const AdminPaymentAccountSchema = registry.register(
  'AdminPaymentAccount',
  z.object({
    id: z.uuid(),
    provider: z.string(),
    accountId: z.string(),
    status: z.string(),
    chargesEnabled: z.boolean(),
    payoutsEnabled: z.boolean(),
    restaurant: ref,
    merchant: z.object({ id: z.uuid(), legalName: z.string() }),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  }),
);
path(
  'get',
  '/payments/accounts',
  'admin.payment.read',
  "Restaurants' connected payment accounts (SA08)",
  { query: av.adminPaymentAccountsQuery },
  { 200: { description: 'Recently changed first', ...pagedList(AdminPaymentAccountSchema) } },
);

const AdminStatementSchema = registry.register(
  'AdminStatement',
  z.object({
    id: z.uuid(),
    period: z.string(),
    restaurant: ref,
    merchant: merchantRef,
    orders: z.number().int(),
    completedOrders: z.number().int(),
    grossOre: z.number().int(),
    refundsOre: z.number().int(),
    processingFeesOre: z.number().int(),
    commissionOre: z.number().int().openapi({ description: 'Always 0 (zero commission)' }),
    netOre: z.number().int(),
    generatedAt: z.iso.datetime(),
  }),
);
path(
  'get',
  '/statements',
  'admin.statement.read',
  'Monthly statements of every restaurant (SA09)',
  { query: av.adminStatementsQuery },
  {
    200: {
      description: 'Newest month first',
      ...pagedList(AdminStatementSchema, {
        totals: z.object({
          grossOre: z.number().int(),
          refundsOre: z.number().int(),
          netOre: z.number().int(),
          commissionOre: z.number().int(),
          completedOrders: z.number().int(),
        }),
      }),
    },
  },
  'Closed months only (generated by the hourly housekeeping, then frozen). `totals` covers the whole filtered set, not just the page.',
);
