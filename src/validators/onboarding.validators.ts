import { z } from 'zod';
import { POS_PROVIDER_NAMES } from '../config/onboarding.js';
import { APPLICATION_STATUSES } from '../models/onboarding.js';

const posClaim = z.object({
  provider: z.enum(POS_PROVIDER_NAMES).optional(),
  serialNo: z.string().trim().min(4).max(60),
  invoiceNo: z.string().trim().min(1).max(60),
});

export const cvrParams = z.object({ cvr: z.string().max(20) });

export const applyBody = z.object({
  cvr: z.string().max(20),
  /**
   * true = the applicant types the company details instead of using the CVR register. The company
   * is then unverified until an admin confirms it.
   */
  manual: z.boolean().optional(),
  /** Needed with `manual`, and when the CVR register is unavailable (CVR_DETAILS_REQUIRED). */
  legalName: z.string().trim().min(2).max(200).optional(),
  address: z
    .object({
      street: z.string().trim().min(2).max(200),
      postcode: z.string().regex(/^\d{4}$/),
      city: z.string().trim().min(2).max(100),
    })
    .optional(),
  companyPhone: z.string().min(6).max(24),
  contactEmail: z.email().max(254).optional(),
  pos: posClaim,
  termsVersion: z.string().max(40),
  /** DAC7: optional at MVP. Danish reg. no. (4 digits) + account no. (up to 10 digits). */
  bankAccount: z
    .object({ regNo: z.string().regex(/^\d{4}$/), accountNo: z.string().regex(/^\d{4,10}$/) })
    .optional(),
});

export const posClaimBody = posClaim;

export const createRestaurantBody = z.object({ name: z.string().trim().min(2).max(100) });

export const applicationListQuery = z.object({
  status: z.enum(APPLICATION_STATUSES).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const idParams = z.object({ id: z.uuid() });

export const approveBody = z.object({
  note: z.string().trim().max(2000).optional(),
  cvrVerifiedManually: z.boolean().optional(),
  rejectPosDeviceIds: z.array(z.uuid()).max(50).optional(),
});

export const reasonBody = z.object({ reason: z.string().trim().min(3).max(2000) });

export const importQuery = z.object({ dryRun: z.stringbool().default(true) });

export type ApplyBody = z.infer<typeof applyBody>;
export type PosClaimBody = z.infer<typeof posClaimBody>;
export type CreateRestaurantBody = z.infer<typeof createRestaurantBody>;
export type ApplicationListQuery = z.infer<typeof applicationListQuery>;
export type ApproveBody = z.infer<typeof approveBody>;
export type ReasonBody = z.infer<typeof reasonBody>;
