import { z } from 'zod';
import { COLLECTION_KINDS, MAX_COLLECTION_PARTS } from '../config/payments.js';
import type { Collection } from '../services/payment-collect.js';
import {
  COLLECTION_METHODS,
  FAIL_REASONS,
  HANDOVER_REASONS,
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

const terminalRef = z.string().trim().min(1).max(TERMINAL_REF_MAX).optional();

/** One part of a split payment (F17: part cash, part card). */
export const collectionPart = z.object({
  method: z.enum(COLLECTION_KINDS),
  amountOre: z.number().int().min(1).max(MAX_COLLECTED_ORE),
  terminalRef,
});
export const collectionParts = z.array(collectionPart).min(2).max(MAX_COLLECTION_PARTS);

/** F33/F37: proof of handover at the door. */
const handover = {
  /** The 4-digit code the customer shows. */
  pin: z
    .string()
    .regex(/^\d{4}$/)
    .optional(),
  /** Why there is no code (then `pin` is left out). */
  handover: z.enum(HANDOVER_REASONS).optional(),
  /** The receiver showed valid ID (orders with an age limit). */
  idChecked: z.boolean().optional(),
};

const singleCollection = z
  .object({
    ...handover,
    method: z.enum(COLLECTION_METHODS),
    /** What the driver actually received (a difference from the amount due is flagged). */
    collectedAmountOre: z.number().int().min(0).max(MAX_COLLECTED_ORE),
    terminalRef,
    version,
  })
  .refine((b) => b.method !== 'prepaid' || b.collectedAmountOre === 0, {
    message: 'Prepaid orders collect nothing at the door',
    path: ['collectedAmountOre'],
  });

/** One method with the amount received, or `collections` for a split payment. */
export const completeTaskBody = z.union([
  singleCollection,
  z.object({ ...handover, collections: collectionParts, version }),
]);

/** The parts of what the customer paid, or `prepaid` when nothing was collected. */
export function collectionsOf(body: CompleteTaskBody): Collection[] | 'prepaid' {
  if ('collections' in body) return body.collections;
  if (body.method === 'prepaid') return 'prepaid';
  return [
    { method: body.method, amountOre: body.collectedAmountOre, terminalRef: body.terminalRef },
  ];
}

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
