import { REVIEW_EDIT_HOURS } from '../config/reviews.js';
import type { Review, ReviewReport } from '../models/reviews.js';
import type { Restaurant } from '../models/merchants.js';
import type { Media } from '../models/media.js';
import { imageOf, type PublicUrl } from './media.view.js';
import type { ReviewWithAuthor } from '../services/review.service.js';

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

const replyOf = (r: Review) => (r.reply ? { text: r.reply, at: iso(r.repliedAt) } : null);

/** Public: first name and initial only, no order or customer id. */
export const publicReviewView = ({ review: r, author }: ReviewWithAuthor) => ({
  id: r.id,
  rating: r.rating,
  comment: r.comment,
  author,
  createdAt: iso(r.createdAt),
  edited: r.editedAt !== null,
  reply: replyOf(r),
});

/** The author's own view: status and how long it can still be edited. */
export const myReviewView = (r: Review) => ({
  id: r.id,
  orderId: r.restaurantOrderId,
  restaurantId: r.restaurantId,
  rating: r.rating,
  comment: r.comment,
  status: r.status,
  flags: r.flags,
  createdAt: iso(r.createdAt),
  editedAt: iso(r.editedAt),
  editableUntil: new Date(r.createdAt.getTime() + REVIEW_EDIT_HOURS * 3_600_000).toISOString(),
  reply: replyOf(r),
});

/** The restaurant's view: the public fields and the status (hidden ones say so, not why). */
export const merchantReviewView = (x: ReviewWithAuthor) => ({
  ...publicReviewView(x),
  status: x.review.status,
});

const reportView = (r: ReviewReport) => ({
  id: r.id,
  reporterUserId: r.reporterUserId,
  reporterType: r.reporterType,
  reason: r.reason,
  note: r.note,
  resolvedAt: iso(r.resolvedAt),
  createdAt: iso(r.createdAt),
});

export const adminReviewView = (x: ReviewWithAuthor & { reports?: ReviewReport[] }) => ({
  ...publicReviewView(x),
  orderId: x.review.restaurantOrderId,
  restaurantId: x.review.restaurantId,
  customerUserId: x.review.customerUserId,
  status: x.review.status,
  flags: x.review.flags,
  moderation: x.review.moderatedAt
    ? {
        reason: x.review.moderationReason,
        by: x.review.moderatedBy,
        at: iso(x.review.moderatedAt),
      }
    : null,
  ...(x.reports ? { reports: x.reports.map(reportView) } : {}),
});

export const favoriteView = (
  f: {
    restaurant: Restaurant;
    addedAt: Date;
    rating: { average: number; count: number } | null;
    logo?: Media | null;
    cover?: Media | null;
  },
  url: PublicUrl,
) => ({
  restaurantId: f.restaurant.id,
  slug: f.restaurant.slug,
  name: f.restaurant.name,
  status: f.restaurant.status,
  rating: f.rating,
  logo: imageOf(f.logo, url),
  cover: imageOf(f.cover, url),
  addedAt: iso(f.addedAt),
});
