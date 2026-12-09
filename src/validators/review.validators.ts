import { z } from 'zod';
import { REVIEW_COMMENT_MAX, REVIEW_PAGE_SIZE, REVIEW_REPLY_MAX } from '../config/reviews.js';
import { REPORT_REASONS, REVIEW_STATUSES } from '../models/reviews.js';
import { decodeReviewCursor } from '../services/review.service.js';

/** Reviews, reports, replies, moderation and favourites (F23). */

const rating = z.number().int().min(1).max(5);
const comment = z.string().max(REVIEW_COMMENT_MAX);
const cursor = z
  .string()
  .max(200)
  .refine((c) => decodeReviewCursor(c) !== null, 'invalid cursor');

export const orderParams = z.object({ orderId: z.uuid() });
export const reviewParams = z.object({ id: z.uuid() });
export const merchantReviewParams = z.object({ restaurantId: z.uuid(), reviewId: z.uuid() });
export const favoriteParams = z.object({ restaurantId: z.uuid() });

export const createReviewBody = z.object({ rating, comment: comment.optional() }).strict();

export const updateReviewBody = z
  .object({ rating: rating.optional(), comment: comment.nullable().optional() })
  .strict()
  .refine((b) => b.rating !== undefined || b.comment !== undefined, 'Nothing to change');

export const reportBody = z
  .object({ reason: z.enum(REPORT_REASONS), note: z.string().max(500).optional() })
  .strict();

export const replyBody = z
  .object({ reply: z.string().trim().min(1).max(REVIEW_REPLY_MAX) })
  .strict();

export const reviewListQuery = z.object({
  cursor: cursor.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(REVIEW_PAGE_SIZE),
});

/** M15: the merchant's list adds star and "not answered yet" filters. */
export const merchantReviewListQuery = reviewListQuery.extend({
  /** Comma-separated star ratings, e.g. `1,2`. */
  rating: z
    .string()
    .max(20)
    .optional()
    .transform((v, ctx) => {
      if (!v) return undefined;
      const list = [...new Set(v.split(',').map((s) => Number(s.trim())))];
      if (!list.length || list.some((n) => !Number.isInteger(n) || n < 1 || n > 5)) {
        ctx.addIssue({ code: 'custom', message: 'rating must be 1–5, comma-separated' });
        return z.NEVER;
      }
      return list;
    }),
  /** true: only reviews without a reply. */
  unanswered: z.stringbool().optional(),
});

export const adminReviewsQuery = z.object({
  status: z.enum(REVIEW_STATUSES).optional(),
  restaurantId: z.uuid().optional(),
  cursor: cursor.optional(),
});

/** An admin decision always carries a reason (it is audited and shown to support). */
export const moderationBody = z.object({ reason: z.string().trim().min(3).max(500) }).strict();

export const addFavoriteBody = z.object({ restaurantId: z.uuid() }).strict();

export type CreateReviewBody = z.infer<typeof createReviewBody>;
export type UpdateReviewBody = z.infer<typeof updateReviewBody>;
export type ReportBody = z.infer<typeof reportBody>;
export type ReplyBody = z.infer<typeof replyBody>;
export type ReviewListQuery = z.infer<typeof reviewListQuery>;
export type MerchantReviewListQuery = z.infer<typeof merchantReviewListQuery>;
export type AdminReviewsQuery = z.infer<typeof adminReviewsQuery>;
