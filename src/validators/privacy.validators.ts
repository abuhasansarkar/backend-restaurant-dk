import { z } from 'zod';
import { CONSENT_TYPES } from '../models/privacy.js';

/** Re-authentication for export and deletion (F22 §6): the password, or an SMS code (purpose `reauth`). */
export const reauthBody = z
  .object({
    password: z.string().min(1).max(200).optional(),
    otp: z
      .string()
      .regex(/^\d{6}$/)
      .optional(),
  })
  .strict()
  .refine((b) => !!b.password !== !!b.otp, 'Send either `password` or `otp`');

export const saveConsentsBody = z
  .object({
    analytics: z.boolean().optional(),
    marketing: z.boolean().optional(),
    /** The consent text's version (e.g. the cookie banner's). */
    version: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(/^[\w.-]+$/),
  })
  .strict()
  .refine((b) => CONSENT_TYPES.some((t) => b[t] !== undefined), 'Nothing to change');

export const exportParams = z.object({ id: z.uuid() });

export type ReauthBodyInput = z.infer<typeof reauthBody>;
export type SaveConsentsBody = z.infer<typeof saveConsentsBody>;
