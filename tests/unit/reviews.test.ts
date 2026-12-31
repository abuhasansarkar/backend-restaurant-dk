import { describe, expect, it } from 'vitest';
import { REVIEW_EVENTS } from '../../src/config/reviews.js';
import { buildOpenApiDocument } from '../../src/docs/openapi.js';
import {
  NOTIFICATION_EVENT_TYPES,
  routeEvent,
} from '../../src/jobs/handlers/notification-events.handler.js';
import { MERCHANT_ROUTES } from '../../src/routes/merchant/merchant-route-table.js';
import {
  authorName,
  autoFlags,
  decodeReviewCursor,
  encodeReviewCursor,
  ratingView,
} from '../../src/services/review.service.js';
import {
  adminReviewsQuery,
  createReviewBody,
  moderationBody,
  replyBody,
  reportBody,
  reviewListQuery,
  updateReviewBody,
} from '../../src/validators/review.validators.js';

const ID = '0190a8b2-7c1d-7e3f-8a4b-123456789abc';

describe('autoFlags', () => {
  it('passes ordinary comments', () => {
    expect(autoFlags('Rigtig god pizza, varm og hurtig levering. 10/10')).toEqual([]);
    expect(autoFlags('Ordre 1234 kom kl. 19.30')).toEqual([]);
    expect(autoFlags(null)).toEqual([]);
    expect(autoFlags('')).toEqual([]);
  });

  it('holds phone numbers, emails and links', () => {
    expect(autoFlags('Ring til mig på 12 34 56 78')).toEqual(['phone']);
    expect(autoFlags('+4512345678 hvis noget')).toEqual(['phone']);
    expect(autoFlags('skriv til anna@example.dk')).toEqual(['email', 'link']);
    expect(autoFlags('se https://example.com')).toEqual(['link']);
    expect(autoFlags('bedre pizza på pizzaland.dk')).toEqual(['link']);
  });

  it('holds profanity as whole words only, in any case', () => {
    expect(autoFlags('Det var LORT')).toEqual(['profanity']);
    expect(autoFlags('Kokken er en idiot!')).toEqual(['profanity']);
    // Not inside other words.
    expect(autoFlags('Pistacie-isen var god')).toEqual([]);
    expect(autoFlags('Lortelort')).toEqual([]);
  });
});

describe('authorName', () => {
  it('shows first name and initial', () => {
    expect(authorName({ firstName: 'Anna', lastName: 'jensen', status: 'active' })).toBe('Anna J.');
    expect(authorName({ firstName: 'Anna', lastName: null, status: 'active' })).toBe('Anna');
  });

  it('is anonymous for deleted accounts and missing names', () => {
    expect(authorName({ firstName: 'Slettet bruger', lastName: null, status: 'deleted' })).toBe(
      'Anonym kunde',
    );
    expect(authorName({ firstName: null, lastName: 'X', status: 'active' })).toBe('Anonym kunde');
  });
});

describe('ratingView', () => {
  it('is null below 5 reviews', () => {
    expect(ratingView(null)).toBeNull();
    expect(ratingView({ reviewCount: 4, ratingSum: 20 })).toBeNull();
  });

  it('averages to one decimal from 5 reviews', () => {
    expect(ratingView({ reviewCount: 5, ratingSum: 21 })).toEqual({ average: 4.2, count: 5 });
    expect(ratingView({ reviewCount: 6, ratingSum: 25 })).toEqual({ average: 4.2, count: 6 });
    expect(ratingView({ reviewCount: 7, ratingSum: 35 })).toEqual({ average: 5, count: 7 });
  });
});

describe('review cursor', () => {
  it('round-trips', () => {
    const at = new Date('2026-12-01T12:00:00.000Z');
    const decoded = decodeReviewCursor(encodeReviewCursor({ createdAt: at, id: ID }));
    expect(decoded).toEqual({ at, id: ID });
  });

  it('refuses garbage (no SQL with a bad uuid)', () => {
    expect(decodeReviewCursor('nope')).toBeNull();
    expect(decodeReviewCursor(Buffer.from('2026-12-01|x').toString('base64url'))).toBeNull();
    expect(decodeReviewCursor(Buffer.from(`notadate|${ID}`).toString('base64url'))).toBeNull();
  });
});

describe('review validators', () => {
  it('rating 1–5, comment up to 1000 characters', () => {
    expect(createReviewBody.safeParse({ rating: 5 }).success).toBe(true);
    expect(createReviewBody.safeParse({ rating: 0 }).success).toBe(false);
    expect(createReviewBody.safeParse({ rating: 6 }).success).toBe(false);
    expect(createReviewBody.safeParse({ rating: 4.5 }).success).toBe(false);
    expect(createReviewBody.safeParse({ rating: 3, comment: 'x'.repeat(1001) }).success).toBe(
      false,
    );
    expect(createReviewBody.safeParse({ rating: 3, status: 'published' }).success).toBe(false);
  });

  it('an edit changes something', () => {
    expect(updateReviewBody.safeParse({}).success).toBe(false);
    expect(updateReviewBody.safeParse({ comment: null }).success).toBe(true);
    expect(updateReviewBody.safeParse({ rating: 2 }).success).toBe(true);
  });

  it('reports, replies, moderation and lists', () => {
    expect(reportBody.safeParse({ reason: 'spam' }).success).toBe(true);
    expect(reportBody.safeParse({ reason: 'boring' }).success).toBe(false);
    expect(replyBody.safeParse({ reply: '   ' }).success).toBe(false);
    expect(replyBody.safeParse({ reply: 'Tak!' }).success).toBe(true);
    expect(moderationBody.safeParse({ reason: 'ok' }).success).toBe(false);
    expect(moderationBody.safeParse({ reason: 'Telefonnummer' }).success).toBe(true);
    expect(reviewListQuery.parse({})).toEqual({ limit: 20 });
    expect(reviewListQuery.safeParse({ cursor: 'garbage' }).success).toBe(false);
    expect(adminReviewsQuery.safeParse({ status: 'pending' }).success).toBe(true);
    expect(adminReviewsQuery.safeParse({ status: 'deleted' }).success).toBe(false);
  });
});

describe('merchants cannot change or remove reviews (F23 acceptance)', () => {
  it('the route table has only list and reply for reviews', () => {
    const rows = MERCHANT_ROUTES.filter((r) => r.path.includes('/reviews'));
    expect(rows.map((r) => [r.id, r.method])).toEqual([
      ['review.list', 'get'],
      ['review.reply', 'post'],
    ]);
  });

  it('no merchant path in the API description writes a review other than the reply', () => {
    const doc = buildOpenApiDocument();
    const writes = Object.entries(doc.paths ?? {})
      .filter(([path]) => path.startsWith('/api/v1/merchant') && path.includes('/reviews'))
      .flatMap(([path, ops]) =>
        Object.keys(ops as object)
          .filter((m) => m !== 'get')
          .map((m) => `${m} ${path}`),
      );
    expect(writes).toEqual([
      'post /api/v1/merchant/restaurants/{restaurantId}/reviews/{reviewId}/reply',
    ]);
  });
});

describe('review notifications', () => {
  it('a published review tells owners and managers in the app', () => {
    expect(NOTIFICATION_EVENT_TYPES.has(REVIEW_EVENTS.published)).toBe(true);
    expect(routeEvent(REVIEW_EVENTS.published, {})).toEqual([
      { templateKey: 'merchant.review_received', audience: 'managers', channels: ['in_app'] },
    ]);
  });
});
