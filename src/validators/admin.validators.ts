import { z } from 'zod';
import { PLATFORM_IMAGE_SLOT_NAMES } from '../config/media.js';
import { ADMIN_REASON, COMPLAINT_MESSAGE_MAX, COMPLAINT_SUBJECT_MAX } from '../config/admin.js';
import { DAC7_FIRST_YEAR, DAC7_OVERRIDE_REASON_MIN } from '../config/dac7.js';
import { SETTING_KEYS } from '../config/settings.js';
import { COMPLAINT_CATEGORIES, COMPLAINT_SOURCES, COMPLAINT_STATUSES } from '../models/admin.js';
import { OUTBOX_STATUSES } from '../models/platform.js';
import { MERCHANT_STATUSES, RESTAURANT_STATUSES } from '../models/merchants.js';
import { ADMIN_ROLES, LOCALES } from '../models/users.js';
import { POS_DEVICE_STATUSES } from '../models/onboarding.js';
import { PAYMENT_SESSION_STATUSES } from '../models/online-payments.js';
import { ONLINE_PAYMENT_METHODS } from '../models/orders.js';
import { PAYMENT_ACCOUNT_STATUSES } from '../integrations/payments/payment-provider.js';
import { PASSWORD_MAX_LENGTH } from '../utils/password-policy.js';

/** Admin write actions need a reason (F21 §6). */
export const adminReason = z.string().trim().min(ADMIN_REASON.min).max(ADMIN_REASON.max);
export const adminReasonBody = z.object({ reason: adminReason }).strict();

export const adminIdParams = z.object({ id: z.uuid() });
const pageNo = z.coerce.number().int().min(1).max(1000).default(1);
const q = z.string().trim().min(2).max(100);

export const searchQuery = z.object({ q });
export const merchantListQuery = z.object({
  q: q.optional(),
  status: z.enum(MERCHANT_STATUSES).optional(),
  page: pageNo,
});
export const restaurantListQuery = z.object({
  q: q.optional(),
  status: z.enum(RESTAURANT_STATUSES).optional(),
  page: pageNo,
});
export const pagedSearchQuery = z.object({ q: q.optional(), page: pageNo });

/** AD06 filters: open = any order still in progress, done = delivered/completed, cancelled = none went through. */
export const CHECKOUT_STATES = ['open', 'done', 'cancelled'] as const;
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const checkoutsQuery = pagedSearchQuery.extend({
  state: z.enum(CHECKOUT_STATES).optional(),
  /** Copenhagen calendar days, inclusive. */
  from: isoDay.optional(),
  to: isoDay.optional(),
});

export const blockBody = z
  .object({
    reason: adminReason,
    /** Also refuse guest checkouts with the account's phone number. */
    blockPhone: z.boolean().default(false),
  })
  .strict();

// ---------- complaints ----------

export const complaintListQuery = z.object({
  status: z.enum(COMPLAINT_STATUSES).optional(),
  source: z.enum(COMPLAINT_SOURCES).optional(),
  /** An admin's user id, or `me`. */
  assignedTo: z.union([z.literal('me'), z.uuid()]).optional(),
  restaurantId: z.uuid().optional(),
  customerUserId: z.uuid().optional(),
  page: pageNo,
});

export const createComplaintBody = z
  .object({
    category: z.enum(COMPLAINT_CATEGORIES),
    subject: z.string().trim().min(3).max(COMPLAINT_SUBJECT_MAX),
    /** What the customer said (stored as the first message). */
    message: z.string().trim().min(1).max(COMPLAINT_MESSAGE_MAX).optional(),
    restaurantOrderId: z.uuid().optional(),
    checkoutId: z.uuid().optional(),
    customerUserId: z.uuid().optional(),
    restaurantId: z.uuid().optional(),
    assignedTo: z.uuid().optional(),
  })
  .strict();

export const updateComplaintBody = z
  .object({
    version: z.number().int().min(1),
    status: z.enum(COMPLAINT_STATUSES).optional(),
    category: z.enum(COMPLAINT_CATEGORIES).optional(),
    assignedTo: z.uuid().nullable().optional(),
    resolution: z.string().trim().min(3).max(COMPLAINT_MESSAGE_MAX).optional(),
  })
  .strict();

export const complaintMessageBody = z
  .object({
    kind: z.enum(['customer', 'support']).default('support'),
    text: z.string().trim().min(1).max(COMPLAINT_MESSAGE_MAX),
  })
  .strict();

// ---------- catalog ----------

export const cuisineParams = z.object({ code: z.string().regex(/^[a-z0-9_-]{1,40}$/) });
const cuisineFields = {
  nameDa: z.string().trim().min(1).max(60),
  nameEn: z.string().trim().min(1).max(60),
  sort: z.number().int().min(0).max(10_000).optional(),
  /** A ready platform upload with purpose `cuisine`; null removes the image. */
  imageMediaId: z.uuid().nullable().optional(),
};
export const createCuisineBody = z
  .object({ code: z.string().regex(/^[a-z0-9_-]{1,40}$/), ...cuisineFields })
  .strict();
export const updateCuisineBody = z
  .object(cuisineFields)
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');

const httpsUrl = z
  .url({ protocol: /^https$/ })
  .max(1000)
  .refine((u) => u.startsWith('https://'), 'Must be an https:// URL');
const city = z.string().trim().min(1).max(60);
const bannerFields = {
  titleDa: z.string().trim().min(1).max(120),
  titleEn: z.string().trim().min(1).max(120).nullable().optional(),
  /** A ready platform upload with purpose `banner`. Send this or `imageUrl`. */
  imageMediaId: z.uuid().optional(),
  /** An image hosted elsewhere; replaces an uploaded one. */
  imageUrl: httpsUrl.optional(),
  /** An https URL, or an app path such as /restauranter/pizza (never `//host`). */
  linkUrl: z
    .union([httpsUrl, z.string().regex(/^\/(?!\/)[A-Za-z0-9/_\-?=&.%]{0,300}$/)])
    .nullable()
    .optional(),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  cities: z.array(city).max(50).optional(),
  active: z.boolean().optional(),
  sort: z.number().int().min(0).max(10_000).optional(),
};
const oneImage = (b: { imageMediaId?: string | undefined; imageUrl?: string | undefined }) =>
  !(b.imageMediaId && b.imageUrl);
const ONE_IMAGE = { message: 'Send imageMediaId or imageUrl, not both', path: ['imageMediaId'] };
export const createBannerBody = z
  .object(bannerFields)
  .strict()
  .refine((b) => b.imageMediaId || b.imageUrl, {
    message: 'An image is required',
    path: ['imageMediaId'],
  })
  .refine(oneImage, ONE_IMAGE)
  .refine((b) => !b.endsAt || new Date(b.endsAt) > new Date(b.startsAt), {
    message: 'Must be after startsAt',
    path: ['endsAt'],
  });
export const updateBannerBody = z
  .object(bannerFields)
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change')
  .refine(oneImage, ONE_IMAGE);

export const platformImageParams = z.object({ slot: z.enum(PLATFORM_IMAGE_SLOT_NAMES) });
/** A ready platform upload with purpose `platform`; null goes back to the built-in look. */
export const platformImageBody = z.object({ imageMediaId: z.uuid().nullable() }).strict();

const postcode = z.string().regex(/^\d{4}$/, 'A 4-digit postcode');
const areaFields = {
  name: z.string().trim().min(2).max(60),
  postcodes: z.array(postcode).min(1).max(2000),
  active: z.boolean().optional(),
};
export const createAreaBody = z.object(areaFields).strict();
export const updateAreaBody = z
  .object(areaFields)
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Nothing to change');

/** Public. */
export const bannersQuery = z.object({ city: city.optional() });
export const serviceAreaCheckQuery = z.object({ postcode });

// ---------- settings, admins, support sessions ----------

export const settingParams = z.object({ key: z.enum(SETTING_KEYS as [string, ...string[]]) });
export const saveSettingBody = z
  .object({
    /** null = back to the default. */
    value: z.number().int().nullable(),
    /** The version from the list (0 while the default applies). */
    version: z.number().int().min(0),
    reason: adminReason,
  })
  .strict();

export const adminUserParams = z.object({ userId: z.uuid() });
export const setRoleBody = z.object({ role: z.enum(ADMIN_ROLES), reason: adminReason }).strict();

// ---------- admin invitations (SA02) ----------

const personName = z.string().trim().min(1).max(100);
export const inviteAdminBody = z
  .object({
    email: z.email().max(254),
    role: z.enum(ADMIN_ROLES),
    firstName: personName.optional(),
    lastName: personName.optional(),
    locale: z.enum(LOCALES).optional(),
    reason: adminReason,
  })
  .strict();
export const adminInviteParams = z.object({ id: z.uuid() });
export const adminInviteTokenBody = z.object({ token: z.string().min(10).max(200) }).strict();
export const acceptAdminInviteBody = z
  .object({
    token: z.string().min(10).max(200),
    code: z.string().regex(/^\d{6}$/),
    password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    firstName: personName.optional(),
    lastName: personName.optional(),
  })
  .strict();

export const startSupportSessionBody = z
  .object({ restaurantId: z.uuid(), reason: adminReason })
  .strict();
export const supportSessionListQuery = z.object({
  /** Everyone's sessions (super admins); otherwise your own. */
  all: z.stringbool().default(false),
  /** Only sessions still running (default). */
  active: z.stringbool().default(true),
  restaurantId: z.uuid().optional(),
});

export type CreateComplaintBody = z.infer<typeof createComplaintBody>;
export type UpdateComplaintBody = z.infer<typeof updateComplaintBody>;

/** F29: GET /admin/exports/dac7. The current year needs override=true and a reason (audited). */
export const dac7ExportQuery = z
  .object({
    year: z.coerce.number().int().min(DAC7_FIRST_YEAR).max(9999),
    override: z.stringbool().default(false),
    reason: z.string().trim().min(DAC7_OVERRIDE_REASON_MIN).max(500).optional(),
  })
  .strict()
  .refine((q) => !q.override || q.reason !== undefined, {
    path: ['reason'],
    message: `An override needs a reason of at least ${DAC7_OVERRIDE_REASON_MIN} characters`,
  });
export type Dac7ExportQuery = z.infer<typeof dac7ExportQuery>;

/** F30 A: GET /admin/outbox. Newest first; `before` = the previous page's `nextBefore`. */
export const outboxListQuery = z
  .object({
    status: z.enum(OUTBOX_STATUSES).default('dead'),
    before: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type OutboxListQuery = z.infer<typeof outboxListQuery>;

export const outboxParams = z.object({ id: z.coerce.number().int().positive() });

// ---------- platform-wide lists (AD12, SA08, SA09) ----------

export const adminPosDevicesQuery = z.object({
  q: z.string().trim().min(2).max(100).optional(),
  status: z.enum(POS_DEVICE_STATUSES).optional(),
  provider: z.string().trim().min(1).max(50).optional(),
  page: pageNo,
});
export const adminPaymentSessionsQuery = z.object({
  status: z.enum(PAYMENT_SESSION_STATUSES).optional(),
  method: z.enum(ONLINE_PAYMENT_METHODS).optional(),
  page: pageNo,
});
export const adminPaymentAccountsQuery = z.object({
  status: z.enum(PAYMENT_ACCOUNT_STATUSES).optional(),
  page: pageNo,
});
export const adminStatementsQuery = z.object({
  /** YYYY-MM */
  period: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
  merchantId: z.uuid().optional(),
  page: pageNo,
});

/** F32: a photo of a customer's report. */
export const complaintPhotoParams = z.object({ id: z.uuid(), photoId: z.uuid() });
export const complaintPhotoQuery = z.object({
  size: z.enum(['thumb', 'card', 'full']).default('full'),
});
