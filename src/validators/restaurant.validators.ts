import { z } from 'zod';
import { MAX_CUISINES, PAUSE_MINUTES, PREP_MINUTES } from '../config/restaurant.js';
import { HOURS_SERVICES } from '../models/hours.js';
import { DENMARK_BOUNDS } from '../utils/geo.js';

/** HH:mm, 00:00–23:59, plus 24:00 as a closing time. */
const hm = z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'must be HH:mm');
const isoDate = z.iso.date();

const nullableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => (v === '' ? null : v));

export const updateRestaurantBody = z
  .object({
    name: z.string().trim().min(2).max(100),
    descriptionDa: nullableText(1000),
    descriptionEn: nullableText(1000),
    phone: z.string().min(6).max(24).nullable(),
    address: z
      .object({
        street: z.string().trim().min(2).max(200),
        postcode: z.string().regex(/^\d{4}$/),
        city: z.string().trim().min(2).max(100),
      })
      .nullable(),
    location: z
      .object({
        lat: z.number().min(DENMARK_BOUNDS.minLat).max(DENMARK_BOUNDS.maxLat),
        lng: z.number().min(DENMARK_BOUNDS.minLng).max(DENMARK_BOUNDS.maxLng),
      })
      .nullable(),
    deliveryEnabled: z.boolean(),
    pickupEnabled: z.boolean(),
    lastOrderMinutes: z.number().int().min(0).max(60),
    acceptScheduledWhenPaused: z.boolean(),
    /** A ready upload of this restaurant (purpose logo / cover); null removes it. */
    logoMediaId: z.uuid().nullable(),
    coverMediaId: z.uuid().nullable(),
    cuisines: z
      .array(z.string().min(1).max(40))
      .max(MAX_CUISINES)
      .refine((a) => new Set(a).size === a.length, 'duplicate cuisine'),
  })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');

const weeklyInterval = z.object({
  weekday: z.number().int().min(1).max(7),
  service: z.enum(HOURS_SERVICES).default('all'),
  opensAt: hm,
  closesAt: hm,
});

export const openingHoursBody = z.object({ intervals: z.array(weeklyInterval).max(70) });

export const specialHoursBody = z
  .object({
    date: isoDate,
    service: z.enum(HOURS_SERVICES).default('all'),
    closed: z.boolean().default(false),
    opensAt: hm.optional(),
    closesAt: hm.optional(),
    note: z.string().trim().max(200).optional(),
  })
  .refine((b) => (b.closed ? !b.opensAt && !b.closesAt : !!b.opensAt && !!b.closesAt), {
    message: 'give opensAt and closesAt, or closed: true without times',
  });

export const specialHoursParams = z.object({ specialHoursId: z.uuid() });

export const pauseBody = z
  .object({
    minutes: z.number().int().min(PAUSE_MINUTES.min).max(PAUSE_MINUTES.max).optional(),
    until: z.iso.datetime({ offset: true }).optional(),
    reason: z.string().trim().max(200).optional(),
  })
  .refine((b) => (b.minutes === undefined) !== (b.until === undefined), {
    message: 'give either minutes or until',
  });

export const prepTimeBody = z.object({
  minutes: z.number().int().min(PREP_MINUTES.min).max(PREP_MINUTES.max),
});

export const slugParams = z.object({ slug: z.string().max(120) });

export type UpdateRestaurantBody = z.infer<typeof updateRestaurantBody>;
export type OpeningHoursBody = z.infer<typeof openingHoursBody>;
export type SpecialHoursBody = z.infer<typeof specialHoursBody>;
export type PauseBody = z.infer<typeof pauseBody>;
