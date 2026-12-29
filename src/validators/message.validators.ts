import { z } from 'zod';
import { ORDER_MESSAGE_MAX } from '../config/messages.js';

export const orderMessageBody = z
  .object({ text: z.string().trim().min(1).max(ORDER_MESSAGE_MAX) })
  .strict();
export type OrderMessageBody = z.infer<typeof orderMessageBody>;
