import { z } from 'zod';
import { KITCHEN_STATUS_TARGETS } from '../config/kitchen.js';

const version = z.number().int().min(1);

export const kitchenOrderParams = z.object({ restaurantId: z.uuid(), orderId: z.uuid() });
export const kitchenItemParams = kitchenOrderParams.extend({ itemId: z.uuid() });

/** The kitchen moves an order on to preparing or ready; handover and cancelling are the counter's. */
export const kitchenStatusBody = z.object({ to: z.enum(KITCHEN_STATUS_TARGETS), version }).strict();

export type KitchenStatusBody = z.infer<typeof kitchenStatusBody>;
