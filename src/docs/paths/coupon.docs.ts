import { z } from 'zod';
import { COUPON_FULFILMENTS, COUPON_TYPES } from '../../config/coupons.js';
import type { MerchantRouteId } from '../../routes/merchant/merchant-route-table.js';
import * as cv from '../../validators/coupon.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, restaurantParams, route, tenantErrors } from './merchant.docs.js';

// ---------- Schemas (F27) ----------

const CouponSchema = registry.register(
  'Coupon',
  z.object({
    id: z.uuid(),
    code: z.string().openapi({ example: 'SOMMER-10' }),
    type: z.enum(COUPON_TYPES),
    amountOre: z.number().int().nullable().openapi({ description: 'Fixed coupons: øre off' }),
    percent: z.number().int().nullable().openapi({ description: 'Percent coupons: 1–100' }),
    maxDiscountOre: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'Percent coupons: the most they take off' }),
    minSubtotalOre: z
      .number()
      .int()
      .openapi({ description: 'Food subtotal (items and options) needed' }),
    validFrom: z.iso.datetime().nullable(),
    validUntil: z.iso.datetime().nullable(),
    usageLimit: z.number().int().nullable(),
    perCustomerLimit: z.number().int().nullable(),
    firstOrderOnly: z.boolean(),
    fulfilment: z.enum(COUPON_FULFILMENTS),
    active: z.boolean(),
    status: z.enum(['inactive', 'scheduled', 'expired', 'used_up', 'live']),
    usedCount: z.number().int().openapi({
      description:
        'Uses that still count. Rejected, expired, cancelled or unpaid orders give theirs back.',
    }),
    version: z.number().int().openapi({ description: 'Send it back with PATCH' }),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  }),
);

const couponParams = restaurantParams.extend({ couponId: z.uuid() });
const about =
  'Restaurant-funded discount codes (F27): they apply only to this restaurant’s part of a checkout, ' +
  'to the food subtotal (never the delivery fee), and are re-checked with the coupon locked when an ' +
  'order is placed. Changes are audited. Owners and managers.';

const doc = (
  id: MerchantRouteId,
  summary: string,
  request: Record<string, unknown>,
  responses: Record<number, unknown>,
) =>
  registry.registerPath({
    ...route(id),
    summary,
    description: about,
    request,
    responses: { ...responses, ...tenantErrors, 404: problemResponse('NOT_FOUND') },
  } as Parameters<typeof registry.registerPath>[0]);

doc(
  'coupon.list',
  'The restaurant’s coupons',
  { params: restaurantParams },
  { 200: { description: 'Coupons', ...json(z.object({ items: z.array(CouponSchema) })) } },
);
doc(
  'coupon.create',
  'Create a coupon (code unique per restaurant, any case)',
  { params: restaurantParams, body: json(cv.createCouponBody) },
  {
    201: { description: 'Created', ...json(CouponSchema) },
    400: problemResponse('VALIDATION_FAILED'),
    409: problemResponse('COUPON_CODE_TAKEN, COUPON_LIMIT'),
  },
);
doc(
  'coupon.get',
  'A coupon, with how often it was used',
  { params: couponParams },
  {
    200: {
      description: 'Coupon',
      ...json(
        CouponSchema.extend({
          timesUsed: z
            .number()
            .int()
            .openapi({ description: 'Every order that used it, given back or not' }),
        }),
      ),
    },
  },
);
doc(
  'coupon.update',
  'Change a coupon (code and kind are locked once it has been used)',
  { params: couponParams, body: json(cv.updateCouponBody) },
  {
    200: { description: 'Updated', ...json(CouponSchema) },
    400: problemResponse('VALIDATION_FAILED'),
    409: problemResponse('VERSION_CONFLICT, COUPON_LOCKED, COUPON_CODE_TAKEN'),
  },
);
doc(
  'coupon.activate',
  'Switch a coupon on',
  { params: couponParams },
  { 200: { description: 'Coupon', ...json(CouponSchema) } },
);
doc(
  'coupon.deactivate',
  'Switch a coupon off (checkouts refuse it with COUPON_INACTIVE)',
  { params: couponParams },
  { 200: { description: 'Coupon', ...json(CouponSchema) } },
);
doc(
  'coupon.delete',
  'Delete a coupon (placed orders keep their coupon; the code can be used again)',
  { params: couponParams },
  { 204: { description: 'Deleted' } },
);
