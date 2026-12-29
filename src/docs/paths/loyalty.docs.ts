import { z } from 'zod';
import { COUPON_TYPES } from '../../config/coupons.js';
import type { MerchantRouteId } from '../../routes/merchant/merchant-route-table.js';
import { loyaltyProgramBody } from '../../validators/loyalty.validators.js';
import { problemResponse, registry } from '../registry.js';
import { json, restaurantParams, route, tenantErrors } from './merchant.docs.js';

// ---------- F40: the stamp card ----------

const rewardFields = {
  type: z.enum(COUPON_TYPES),
  amountOre: z.number().int().nullable(),
  percent: z.number().int().nullable(),
  maxDiscountOre: z.number().int().nullable(),
};
const Reward = z.object({ ...rewardFields, validDays: z.number().int() });
export const PublicLoyaltySchema = registry.register(
  'LoyaltyCardOffer',
  z.object({
    ordersRequired: z.number().int(),
    minOrderOre: z
      .number()
      .int()
      .openapi({ description: 'Food subtotal after discounts that an order needs to count' }),
    reward: Reward,
  }),
);
const MerchantLoyaltySchema = registry.register(
  'LoyaltyProgram',
  z.object({
    program: z
      .object({
        active: z.boolean(),
        ordersRequired: z.number().int(),
        minOrderOre: z.number().int(),
        rewardType: z.enum(COUPON_TYPES),
        rewardAmountOre: z.number().int().nullable(),
        rewardPercent: z.number().int().nullable(),
        rewardMaxOre: z.number().int().nullable(),
        rewardValidDays: z.number().int(),
        version: z.number().int().openapi({ description: 'Send it back with PUT; 0 = none yet' }),
        updatedAt: z.iso.datetime(),
      })
      .nullable(),
    stats: z.object({
      customers: z.number().int(),
      rewardsEarned: z.number().int(),
      rewardsUsed: z.number().int(),
    }),
  }),
);
const restaurant = z.object({ id: z.uuid(), slug: z.string(), name: z.string() });

const about =
  'F40: every completed order of a signed-in customer (above `minOrderOre`) is one stamp. A full card becomes a personal single-use coupon that the restaurant pays for; the card starts again. Owners and managers.';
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
    request: { params: restaurantParams, ...request },
    responses: { ...responses, 404: problemResponse('NOT_FOUND'), ...tenantErrors },
  } as Parameters<typeof registry.registerPath>[0]);
const ok = { 200: { description: 'The stamp card', ...json(MerchantLoyaltySchema) } };
doc('loyalty.get', 'The restaurant’s stamp card and how it is used', {}, ok);
doc(
  'loyalty.save',
  'Create or change the stamp card',
  { body: json(loyaltyProgramBody) },
  { ...ok, 409: problemResponse('VERSION_CONFLICT') },
);

registry.registerPath({
  method: 'get',
  path: '/api/v1/me/rewards',
  tags: ['Me'],
  summary: 'My stamp cards, and rewards I can still use',
  description:
    'Use a reward as `couponCode` of that restaurant’s group at checkout. It works for this account only, once.',
  responses: {
    200: {
      description: 'Rewards',
      ...json(
        z.object({
          cards: z.array(
            z.object({
              restaurant,
              stamps: z.number().int(),
              ordersRequired: z.number().int(),
              minOrderOre: z.number().int(),
              reward: Reward,
              rewardsEarned: z.number().int(),
            }),
          ),
          rewards: z.array(
            z.object({
              id: z.uuid(),
              code: z.string().openapi({ example: 'KORT-7F3K9QPA' }),
              ...rewardFields,
              validUntil: z.iso.datetime().nullable(),
              restaurant,
            }),
          ),
        }),
      ),
    },
    401: problemResponse('UNAUTHORIZED'),
  },
});
