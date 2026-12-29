import { z } from 'zod';
import { GROUP_NAME_MAX } from '../config/group-orders.js';
import { GROUP_ORDER_STATUSES } from '../models/cart.js';

const name = z.string().trim().min(1).max(GROUP_NAME_MAX);
const token = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

export const startGroupBody = z.object({ hostName: name }).strict();
export const groupStatusBody = z.object({ status: z.enum(GROUP_ORDER_STATUSES) }).strict();
export const groupHostParticipantParams = z.object({
  restaurantId: z.uuid(),
  participantId: z.uuid(),
});
export const groupTokenParams = z.object({ token });
export const groupLineParams = z.object({ token, lineId: z.uuid() });
export const joinGroupBody = z.object({ name }).strict();
