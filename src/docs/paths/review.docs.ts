import { z } from 'zod';
import {
  FAVORITES_MAX,
  RATING_MIN_REVIEWS,
  REVIEW_EDIT_HOURS,
  REVIEW_WINDOW_DAYS,
} from '../../config/reviews.js';
import { REPORT_REASONS, REVIEW_FLAGS, REVIEW_STATUSES } from '../../models/reviews.js';
import { slugParams } from '../../validators/restaurant.validators.js';
import * as rv from '../../validators/review.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, route, tenantErrors } from './merchant.docs.js';
import { ImageSchema } from './restaurant.docs.js';

// ---------- Reviews & favourites (F23) ----------

const signedIn = { 401: problemResponse('UNAUTHORIZED') };
const notFound = { 404: problemResponse('NOT_FOUND') };

export const RatingSchema = registry.register(
  'Rating',
  z
    .object({ average: z.number(), count: z.number().int() })
    .nullable()
    .openapi({
      description: `Average of visible reviews from the last 12 months, one decimal. null below ${RATING_MIN_REVIEWS} reviews.`,
    }),
);

const ReplySchema = z.object({ text: z.string(), at: z.iso.datetime().nullable() }).nullable();

const PublicReviewSchema = registry.register(
  'Review',
  z.object({
    id: z.uuid(),
    rating: z.number().int().min(1).max(5),
    comment: z.string().nullable(),
    author: z.string().openapi({ description: 'First name and initial, or "Anonym kunde"' }),
    createdAt: z.iso.datetime(),
    edited: z.boolean(),
    reply: ReplySchema.openapi({ description: 'The restaurant’s public reply' }),
  }),
);

const MyReviewSchema = registry.register(
  'MyReview',
  z.object({
    id: z.uuid(),
    orderId: z.uuid(),
    restaurantId: z.uuid(),
    rating: z.number().int(),
    comment: z.string().nullable(),
    status: z.enum(REVIEW_STATUSES),
    flags: z.array(z.enum(REVIEW_FLAGS)),
    createdAt: z.iso.datetime(),
    editedAt: z.iso.datetime().nullable(),
    editableUntil: z.iso.datetime(),
    reply: ReplySchema,
  }),
);

const MerchantReviewSchema = registry.register(
  'MerchantReview',
  PublicReviewSchema.extend({ status: z.enum(REVIEW_STATUSES) }),
);

const AdminReviewSchema = registry.register(
  'AdminReview',
  PublicReviewSchema.extend({
    orderId: z.uuid(),
    restaurantId: z.uuid(),
    customerUserId: z.uuid(),
    status: z.enum(REVIEW_STATUSES),
    flags: z.array(z.enum(REVIEW_FLAGS)),
    moderation: z
      .object({ reason: z.string().nullable(), by: z.uuid().nullable(), at: z.iso.datetime() })
      .nullable(),
    reports: z
      .array(
        z.object({
          id: z.uuid(),
          reporterUserId: z.uuid(),
          reporterType: z.enum(['customer', 'staff', 'admin']),
          reason: z.enum(REPORT_REASONS),
          note: z.string().nullable(),
          resolvedAt: z.iso.datetime().nullable(),
          createdAt: z.iso.datetime(),
        }),
      )
      .optional()
      .openapi({ description: 'Only on GET /admin/reviews/{id} and after a decision' }),
  }),
);

const FavoritesSchema = registry.register(
  'Favorites',
  z.object({
    items: z.array(
      z.object({
        restaurantId: z.uuid(),
        slug: z.string(),
        name: z.string(),
        status: z.string(),
        rating: RatingSchema,
        logo: ImageSchema,
        cover: ImageSchema,
        addedAt: z.iso.datetime(),
      }),
    ),
  }),
);

const page = (item: z.ZodType) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

// ---------- public ----------

registry.registerPath({
  method: 'get',
  path: '/api/v1/restaurants/{slug}/reviews',
  tags: ['Public'],
  summary: 'Reviews of a restaurant',
  description:
    'Public and reported reviews, newest first, 20 per page by default. Every review is a verified purchase (one per completed order). Pass `nextCursor` back as `cursor` for the next page.',
  request: { params: slugParams, query: rv.reviewListQuery },
  responses: {
    200: {
      description: 'Reviews and the rating',
      ...json(page(PublicReviewSchema).extend({ rating: RatingSchema })),
    },
    ...notFound,
  },
});

// ---------- customer ----------

registry.registerPath({
  method: 'post',
  path: '/api/v1/orders/{orderId}/review',
  tags: ['Reviews'],
  summary: 'Review a completed order',
  description: `The order's customer only, once per order, within ${REVIEW_WINDOW_DAYS} days of completion. A comment with a phone number, email, link or profanity waits for an admin (\`status: pending\`); otherwise it is public at once.`,
  request: { params: rv.orderParams, body: json(rv.createReviewBody) },
  responses: {
    201: { description: 'Created', ...json(MyReviewSchema) },
    400: problemResponse('VALIDATION_FAILED'),
    ...signedIn,
    ...notFound,
    409: problemResponse('REVIEW_NOT_ALLOWED, REVIEW_WINDOW_CLOSED, REVIEW_EXISTS'),
  },
});

registry.registerPath({
  method: 'patch',
  path: '/api/v1/reviews/{id}',
  tags: ['Reviews'],
  summary: 'Edit my review',
  description: `Within ${REVIEW_EDIT_HOURS} hours of writing it. The new text is checked again. A review hidden by an admin cannot be edited.`,
  request: { params: rv.reviewParams, body: json(rv.updateReviewBody) },
  responses: {
    200: { description: 'Updated', ...json(MyReviewSchema) },
    400: problemResponse('VALIDATION_FAILED'),
    ...signedIn,
    ...notFound,
    409: problemResponse('REVIEW_EDIT_CLOSED, REVIEW_LOCKED'),
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/me/reviews',
  tags: ['Reviews'],
  summary: 'My reviews',
  responses: {
    200: { description: 'Newest first', ...json(z.object({ items: z.array(MyReviewSchema) })) },
    ...signedIn,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/reviews/{id}/report',
  tags: ['Reviews'],
  summary: 'Report a review',
  description:
    'Any signed-in user (customers and restaurant staff), once per review, 10 reports an hour. A reported review stays visible until an admin decides.',
  request: { params: rv.reviewParams, body: json(rv.reportBody) },
  responses: {
    204: { description: 'Reported' },
    400: problemResponse('VALIDATION_FAILED'),
    ...signedIn,
    ...notFound,
    409: problemResponse('ALREADY_REPORTED'),
    429: problemResponse('RATE_LIMITED'),
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/me/favorites',
  tags: ['Reviews'],
  summary: 'My favourite restaurants',
  responses: { 200: { description: 'Newest first', ...json(FavoritesSchema) }, ...signedIn },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/me/favorites',
  tags: ['Reviews'],
  summary: 'Add a favourite',
  description: `Idempotent: 201 when added, 200 when it was already a favourite. At most ${FAVORITES_MAX}.`,
  request: { body: json(rv.addFavoriteBody) },
  responses: {
    200: { description: 'Already a favourite', ...json(FavoritesSchema) },
    201: { description: 'Added', ...json(FavoritesSchema) },
    ...signedIn,
    ...notFound,
    409: problemResponse('LIMIT_REACHED'),
  },
});

registry.registerPath({
  method: 'delete',
  path: '/api/v1/me/favorites/{restaurantId}',
  tags: ['Reviews'],
  summary: 'Remove a favourite',
  request: { params: rv.favoriteParams },
  responses: { 204: { description: 'Removed (also when it was not a favourite)' }, ...signedIn },
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/orders/{orderId}/reorder',
  tags: ['Cart'],
  summary: 'Order again',
  description:
    'Copies the lines of one of your orders into your cart, with today’s prices and the normal cart checks. Lines that cannot be added (sold out, removed, changed options, limits) are listed in `reorder.skipped` with the error code; the rest are added.',
  request: { params: rv.orderParams },
  responses: {
    200: {
      description: 'The cart, with what was added and skipped',
      ...json(
        z
          .object({
            reorder: z.object({
              added: z.number().int(),
              skipped: z.array(
                z.object({
                  itemId: z.uuid(),
                  name: z.string(),
                  qty: z.number().int(),
                  code: z.string(),
                }),
              ),
            }),
          })
          .passthrough(),
      ),
    },
    ...signedIn,
    ...notFound,
  },
});

// ---------- merchant ----------

registry.registerPath({
  ...route('review.list'),
  summary: 'Reviews of the restaurant',
  description:
    'Public, reported and hidden reviews (not those waiting for the automatic check), newest first, with the count and average (always of the whole restaurant, not the filtered list). Filters: `rating=1,2` (stars), `unanswered=true|false`. The restaurant can only reply: no route changes, hides or deletes a review.',
  request: { params: z.object({ restaurantId: z.uuid() }), query: rv.merchantReviewListQuery },
  responses: {
    200: {
      description: 'Reviews',
      ...json(
        page(MerchantReviewSchema).extend({
          rating: RatingSchema,
          stats: z.object({
            count: z.number().int(),
            average: z.number().nullable(),
            shownFrom: z.number().int(),
          }),
        }),
      ),
    },
    ...tenantErrors,
  },
});

registry.registerPath({
  ...route('review.reply'),
  summary: 'Reply to a review',
  description:
    'One public reply per review; sending it again replaces it. Audited. Not possible on a hidden review.',
  request: { params: rv.merchantReviewParams, body: json(rv.replyBody) },
  responses: {
    200: { description: 'Replied', ...json(MerchantReviewSchema) },
    400: problemResponse('VALIDATION_FAILED'),
    ...tenantErrors,
    ...notFound,
    409: problemResponse('REVIEW_NOT_VISIBLE'),
  },
});

// ---------- admin ----------

const admin = (
  method: 'get' | 'post',
  url: string,
  summary: string,
  request: Record<string, unknown>,
  responses: Record<number, unknown>,
  description?: string,
) =>
  registry.registerPath({
    method,
    path: `/api/v1/admin${url}`,
    tags: ['Admin'],
    summary,
    ...(description ? { description } : {}),
    'x-permissions': ['admin.review.moderate'],
    request,
    responses: {
      ...responses,
      401: problemResponse('UNAUTHORIZED'),
      403: problemResponse('FORBIDDEN'),
    },
  });

admin(
  'get',
  '/reviews',
  'Reviews for moderation',
  { query: rv.adminReviewsQuery },
  { 200: { description: 'Newest first, 50 per page', ...json(page(AdminReviewSchema)) } },
  '`status=pending` (held by the automatic check) and `status=reported` are the queues.',
);
admin(
  'get',
  '/reviews/{id}',
  'One review with its reports',
  { params: rv.reviewParams },
  { 200: { description: 'Review', ...json(AdminReviewSchema) }, ...notFound },
);
admin(
  'post',
  '/reviews/{id}/hide',
  'Hide a review',
  { params: rv.reviewParams, body: json(rv.moderationBody) },
  { 200: { description: 'Hidden', ...json(AdminReviewSchema) }, ...notFound },
  'Removed from public view and from the rating; the author can no longer edit it. Reason 3–500 characters; audited.',
);
admin(
  'post',
  '/reviews/{id}/publish',
  'Publish a review',
  { params: rv.reviewParams, body: json(rv.moderationBody) },
  { 200: { description: 'Published', ...json(AdminReviewSchema) }, ...notFound },
  'Open reports are resolved. The rating is recounted. Reason 3–500 characters; audited.',
);
