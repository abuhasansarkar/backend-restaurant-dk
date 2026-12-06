import { z } from 'zod';
import {
  COLLECTION_METHODS,
  FAIL_REASONS,
  MAX_COLLECTED_ORE,
  TERMINAL_REF_MAX,
} from '../config/delivery.js';

/** Optional on driver steps: an offline-queued action sends the version it last saw. */
const version = z.number().int().min(1).optional();

export const taskParams = z.object({ taskId: z.uuid() });
export const shiftParams = z.object({ shiftId: z.uuid() });
export const startShiftBody = z.object({ restaurantId: z.uuid() });

export const taskListQuery = z.object({
  status: z.enum(['active', 'history']).default('active'),
  /** History paging: `nextBefore` from the previous page. */
  before: z.coerce.date().optional(),
});

export const taskStepBody = z.object({ version }).default({});

export const completeTaskBody = z
  .object({
    method: z.enum(COLLECTION_METHODS),
    /** What the driver actually received (a difference from the amount due is flagged). */
    collectedAmountOre: z.number().int().min(0).max(MAX_COLLECTED_ORE),
    terminalRef: z.string().trim().min(1).max(TERMINAL_REF_MAX).optional(),
    version,
  })
  .refine((b) => b.method !== 'prepaid' || b.collectedAmountOre === 0, {
    message: 'Prepaid orders collect nothing at the door',
    path: ['collectedAmountOre'],
  });

export const failTaskBody = z
  .object({
    reason: z.enum(FAIL_REASONS),
    note: z.string().trim().max(300).optional(),
    version,
  })
  .refine((b) => b.reason !== 'other' || !!b.note, {
    message: 'Describe what happened',
    path: ['note'],
  });

export const restaurantDriversParams = z.object({ restaurantId: z.uuid() });
export const driversQuery = z.object({
  onShift: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});
export const assignBody = z.object({ driverUserId: z.uuid() });
export const resolveBody = z.object({ version: z.number().int().min(1).optional() }).default({});

export type TaskListQuery = z.infer<typeof taskListQuery>;
export type TaskStepBody = z.infer<typeof taskStepBody>;
export type CompleteTaskBody = z.infer<typeof completeTaskBody>;
export type FailTaskBody = z.infer<typeof failTaskBody>;
export type AssignBody = z.infer<typeof assignBody>;
export type ResolveBody = z.infer<typeof resolveBody>;
export type DriversQuery = z.infer<typeof driversQuery>;
