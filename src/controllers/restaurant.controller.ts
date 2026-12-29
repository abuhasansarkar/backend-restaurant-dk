import type { RequestHandler } from 'express';
import { PUBLIC_PROFILE_MAX_AGE_S } from '../config/restaurant.js';
import { restaurantTenant } from '../middlewares/tenant.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { RestaurantProfileService } from '../services/restaurant-profile.service.js';
import { Errors } from '../utils/errors.js';
import type {
  OpeningHoursBody,
  PauseBody,
  SpecialHoursBody,
  UpdateRestaurantBody,
} from '../validators/restaurant.validators.js';
import {
  merchantRestaurantView,
  publicRestaurantView,
  restaurantStateView,
  specialHoursView,
  weeklyHoursView,
} from '../views/restaurant.view.js';
import type { LoyaltyService } from '../services/loyalty.service.js';
import { publicLoyaltyView } from '../views/loyalty.view.js';
import type { DiscoveryService } from '../services/discovery.service.js';
import type { RestaurantDetailQuery } from '../validators/discovery.validators.js';
import { eligibilityView } from '../views/discovery.view.js';
import { imageOf } from '../views/media.view.js';

export function createRestaurantController({
  profile,
  discovery,
  loyalty,
  publicUrl,
}: {
  profile: RestaurantProfileService;
  /** F11: `?lat&lng` on the public page adds delivery/pickup eligibility for that point. */
  discovery?: DiscoveryService;
  /** F40: the stamp card on the public page. */
  loyalty: Pick<LoyaltyService, 'publicProgram'>;
  publicUrl: (key: string) => string;
}) {
  const sendProfile = async (
    req: Parameters<RequestHandler>[0],
    res: Parameters<RequestHandler>[1],
  ) => {
    const tenant = restaurantTenant(req);
    const access = tenant.access.restaurants.find((r) => r.id === tenant.restaurantId);
    if (!access) throw Errors.notFound('Restaurant');
    res.json(merchantRestaurantView(await profile.getProfile(tenant), access, publicUrl));
  };

  const get: RequestHandler = (req, res) => sendProfile(req, res);

  const update: RequestHandler = async (req, res) => {
    await profile.update(
      restaurantTenant(req),
      req.valid.body as UpdateRestaurantBody,
      auditContextFromRequest(req),
    );
    await sendProfile(req, res);
  };

  const getHours: RequestHandler = async (req, res) => {
    res.json({ intervals: weeklyHoursView(await profile.getHours(restaurantTenant(req))) });
  };

  const putHours: RequestHandler = async (req, res) => {
    const rows = await profile.putHours(
      restaurantTenant(req),
      req.valid.body as OpeningHoursBody,
      auditContextFromRequest(req),
    );
    res.json({ intervals: weeklyHoursView(rows) });
  };

  const listSpecial: RequestHandler = async (req, res) => {
    const rows = await profile.listSpecial(restaurantTenant(req));
    res.json({ items: rows.map(specialHoursView) });
  };

  const createSpecial: RequestHandler = async (req, res) => {
    const row = await profile.createSpecial(
      restaurantTenant(req),
      req.valid.body as SpecialHoursBody,
      auditContextFromRequest(req),
    );
    res.status(201).json(specialHoursView(row));
  };

  const deleteSpecial: RequestHandler = async (req, res) => {
    const { specialHoursId } = req.valid.params as { specialHoursId: string };
    await profile.deleteSpecial(
      restaurantTenant(req),
      specialHoursId,
      auditContextFromRequest(req),
    );
    res.status(204).end();
  };

  const pause: RequestHandler = async (req, res) => {
    const r = await profile.pause(
      restaurantTenant(req),
      req.valid.body as PauseBody,
      auditContextFromRequest(req),
    );
    res.json(restaurantStateView(r));
  };

  const resume: RequestHandler = async (req, res) => {
    res.json(
      restaurantStateView(
        await profile.resume(restaurantTenant(req), auditContextFromRequest(req)),
      ),
    );
  };

  const prepTime: RequestHandler = async (req, res) => {
    const { minutes } = req.valid.body as { minutes: number };
    const r = await profile.setPrepTime(
      restaurantTenant(req),
      minutes,
      auditContextFromRequest(req),
    );
    res.json(restaurantStateView(r));
  };

  // --- Public ---
  const publicBySlug: RequestHandler = async (req, res) => {
    const { slug } = req.valid.params as { slug: string };
    const result = await profile.publicBySlug(slug);
    if (!result) throw Errors.notFound('Restaurant');
    const body = {
      ...publicRestaurantView(result, publicUrl),
      loyalty: publicLoyaltyView(await loyalty.publicProgram(result.restaurant.id)),
    };
    // Short shared cache: a pause shows publicly within seconds (F06 §11).
    const point = (req.valid.query ?? {}) as RestaurantDetailQuery;
    if (discovery && point.lat !== undefined && point.lng !== undefined) {
      const eligibility = await discovery.eligibility(result.restaurant, {
        lat: point.lat,
        lng: point.lng,
      });
      // Per customer position: not for shared caches.
      res.set('Cache-Control', 'private, no-store');
      res.json({
        ...body,
        eligibility: eligibilityView(eligibility),
      });
      return;
    }
    res.set('Cache-Control', `public, max-age=${PUBLIC_PROFILE_MAX_AGE_S}`);
    res.json(body);
  };

  const listCuisines: RequestHandler = async (_req, res) => {
    // Short: super admins change names and images, and expect to see it.
    res.set('Cache-Control', 'public, max-age=60');
    const items = await profile.listCuisines();
    res.json({ items: items.map((c) => ({ ...c, image: imageOf(c.image, publicUrl) })) });
  };

  return {
    get,
    update,
    getHours,
    putHours,
    listSpecial,
    createSpecial,
    deleteSpecial,
    pause,
    resume,
    prepTime,
    publicBySlug,
    listCuisines,
  };
}

export type RestaurantController = ReturnType<typeof createRestaurantController>;
