import type { RequestHandler } from 'express';
import type { Db } from '../config/db.js';
import { merchantTenant, restaurantTenant } from '../middlewares/tenant.js';
import { auditContextFromRequest } from '../services/audit.service.js';
import type { OnboardingService } from '../services/onboarding.service.js';
import type { RestaurantSetupService } from '../services/restaurant-setup.service.js';
import { Errors } from '../utils/errors.js';
import type {
  ApplyBody,
  CreateRestaurantBody,
  PosClaimBody,
} from '../validators/onboarding.validators.js';
import {
  createdRestaurantView,
  cvrCompanyView,
  goLiveCheckView,
  myApplicationView,
  posDeviceView,
} from '../views/onboarding.view.js';

export function createOnboardingController({
  onboarding,
  restaurantSetup,
}: {
  db: Db;
  onboarding: OnboardingService;
  restaurantSetup: RestaurantSetupService;
}) {
  const cvrLookup: RequestHandler = async (req, res) => {
    const { cvr } = req.valid.params as { cvr: string };
    res.json(cvrCompanyView(await onboarding.lookupCvr(cvr)));
  };

  const apply: RequestHandler = async (req, res) => {
    const result = await onboarding.apply(
      req.auth!.userId,
      req.valid.body as ApplyBody,
      auditContextFromRequest(req),
    );
    res.status(result.created ? 201 : 200).json(myApplicationView(result, result.warnings));
  };

  const myApplication: RequestHandler = async (req, res) => {
    const result = await onboarding.myApplication(req.auth!.userId);
    if (!result) throw Errors.notFound('Application');
    res.json(myApplicationView(result));
  };

  const listPos: RequestHandler = async (req, res) => {
    const devices = await onboarding.listPos(merchantTenant(req).merchantId);
    res.json({ items: devices.map(posDeviceView) });
  };

  const claimPos: RequestHandler = async (req, res) => {
    const result = await onboarding.claimPos(
      merchantTenant(req).merchantId,
      req.valid.body as PosClaimBody,
      auditContextFromRequest(req),
    );
    res.status(201).json({ ...posDeviceView(result.device), warnings: result.warnings });
  };

  const createRestaurant: RequestHandler = async (req, res) => {
    const restaurant = await restaurantSetup.create(
      merchantTenant(req),
      req.valid.body as CreateRestaurantBody,
      auditContextFromRequest(req),
    );
    res.status(201).json(createdRestaurantView(restaurant));
  };

  const goLiveCheck: RequestHandler = async (req, res) => {
    res.json(goLiveCheckView(await restaurantSetup.goLiveCheck(restaurantTenant(req))));
  };

  const goLive: RequestHandler = async (req, res) => {
    const restaurant = await restaurantSetup.goLive(
      restaurantTenant(req),
      auditContextFromRequest(req),
    );
    res.json(createdRestaurantView(restaurant));
  };

  return {
    cvrLookup,
    apply,
    myApplication,
    listPos,
    claimPos,
    createRestaurant,
    goLiveCheck,
    goLive,
  };
}
