import type { Request, RequestHandler, Response } from 'express';
import type { RestaurantTenantContext } from '../middlewares/tenant.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { CartService } from '../services/cart.service.js';
import type { ReviewService } from '../services/review.service.js';
import type {
  AdminReviewsQuery,
  CreateReviewBody,
  ReplyBody,
  ReportBody,
  MerchantReviewListQuery,
  ReviewListQuery,
  UpdateReviewBody,
} from '../validators/review.validators.js';
import { cartView } from '../views/cart.view.js';
import type { PublicUrl } from '../views/media.view.js';
import {
  adminReviewView,
  favoriteView,
  merchantReviewView,
  myReviewView,
  publicReviewView,
} from '../views/review.view.js';

/** Reviews, favourites and re-order (F23). */
export function createReviewController({
  reviews,
  carts,
  publicUrl,
}: {
  reviews: ReviewService;
  carts: CartService;
  publicUrl: PublicUrl;
}) {
  const user = (req: Request) => req.auth!.userId;
  const params = <T>(req: Request) => req.valid.params as T;
  const send = (res: Response, value: unknown, status = 200) => {
    res.set('Cache-Control', 'private, no-store');
    res.status(status).json(value);
  };
  const h = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler => fn;
  const restaurantOf = (req: Request) => (req.tenant as RestaurantTenantContext).restaurantId;

  return {
    // ---------- customer ----------
    create: h(async (req, res) => {
      const review = await reviews.create(
        user(req),
        params<{ orderId: string }>(req).orderId,
        req.valid.body as CreateReviewBody,
      );
      send(res, myReviewView(review), 201);
    }),
    update: h(async (req, res) => {
      const review = await reviews.update(
        user(req),
        params<{ id: string }>(req).id,
        req.valid.body as UpdateReviewBody,
      );
      send(res, myReviewView(review));
    }),
    mine: h(async (req, res) =>
      send(res, { items: (await reviews.mine(user(req))).map(myReviewView) }),
    ),
    report: h(async (req, res) => {
      await reviews.report(user(req), params<{ id: string }>(req).id, req.valid.body as ReportBody);
      res.status(204).end();
    }),

    // ---------- public ----------
    publicList: h(async (req, res) => {
      const result = await reviews.publicList(
        params<{ slug: string }>(req).slug,
        req.valid.query as ReviewListQuery,
      );
      res.set('Cache-Control', 'public, max-age=30');
      res.json({
        rating: result.rating,
        items: result.items.map(publicReviewView),
        nextCursor: result.nextCursor,
      });
    }),

    // ---------- merchant ----------
    merchantList: h(async (req, res) => {
      const result = await reviews.merchantList(
        restaurantOf(req),
        req.valid.query as MerchantReviewListQuery,
      );
      send(res, {
        rating: result.rating,
        stats: result.stats,
        items: result.items.map(merchantReviewView),
        nextCursor: result.nextCursor,
      });
    }),
    reply: h(async (req, res) => {
      const result = await reviews.reply(
        restaurantOf(req),
        params<{ reviewId: string }>(req).reviewId,
        (req.valid.body as ReplyBody).reply,
        auditContextFromRequest(req),
      );
      send(res, merchantReviewView(result));
    }),

    // ---------- admin ----------
    adminList: h(async (req, res) => {
      const result = await reviews.adminList(req.valid.query as AdminReviewsQuery);
      send(res, {
        items: result.items.map((x) => adminReviewView(x)),
        nextCursor: result.nextCursor,
      });
    }),
    adminGet: h(async (req, res) =>
      send(res, adminReviewView(await reviews.adminGet(params<{ id: string }>(req).id))),
    ),
    publish: h(async (req, res) => {
      const { id } = params<{ id: string }>(req);
      await reviews.moderate(
        id,
        'publish',
        (req.valid.body as { reason: string }).reason,
        auditContextFromRequest(req),
      );
      send(res, adminReviewView(await reviews.adminGet(id)));
    }),
    hide: h(async (req, res) => {
      const { id } = params<{ id: string }>(req);
      await reviews.moderate(
        id,
        'hide',
        (req.valid.body as { reason: string }).reason,
        auditContextFromRequest(req),
      );
      send(res, adminReviewView(await reviews.adminGet(id)));
    }),

    // ---------- favourites ----------
    favorites: h(async (req, res) =>
      send(res, {
        items: (await reviews.favorites(user(req))).map((f) => favoriteView(f, publicUrl)),
      }),
    ),
    addFavorite: h(async (req, res) => {
      const created = await reviews.addFavorite(
        user(req),
        (req.valid.body as { restaurantId: string }).restaurantId,
      );
      send(
        res,
        { items: (await reviews.favorites(user(req))).map((f) => favoriteView(f, publicUrl)) },
        created ? 201 : 200,
      );
    }),
    removeFavorite: h(async (req, res) => {
      await reviews.removeFavorite(user(req), params<{ restaurantId: string }>(req).restaurantId);
      res.status(204).end();
    }),

    // ---------- re-order ----------
    /** Copies the order's lines into the cart; what can no longer be ordered is listed. */
    reorder: h(async (req, res) => {
      const userId = user(req);
      const lines = await reviews.reorderLines(userId, params<{ orderId: string }>(req).orderId);
      const result = await carts.addLines({ kind: 'customer', userId }, lines);
      send(res, { ...cartView(result, publicUrl), reorder: result.reorder });
    }),
  };
}

export type ReviewController = ReturnType<typeof createReviewController>;
