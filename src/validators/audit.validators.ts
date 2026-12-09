import { z } from 'zod';

const isoDate = z.iso.datetime({ offset: true });

/** Shared paging/date filters. Range: max 92 days; default the last 7 days (F04 §6). */
const base = {
  from: isoDate.optional(),
  to: isoDate.optional(),
  action: z.string().max(100).optional(),
  entity: z.string().max(50).optional(),
  entityId: z.string().max(100).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
};

/** M19: `actor` = a staff member's user id (platform staff can never be filtered for). */
export const merchantActivityQuery = z.object({ ...base, actor: z.uuid().optional() });

export const adminAuditQuery = z.object({
  ...base,
  actor: z.uuid().optional(),
  merchantId: z.uuid().optional(),
  restaurantId: z.uuid().optional(),
});

export type MerchantActivityQuery = z.infer<typeof merchantActivityQuery>;
export type AdminAuditQuery = z.infer<typeof adminAuditQuery>;
