import { z } from 'zod';
import { decodeTxCursor } from '../services/terminal.service.js';

/** POS terminal integration (F24). */

export const webhookParams = z.object({ provider: z.string().regex(/^[a-z0-9_-]{1,40}$/) });
export const posDeviceParams = z.object({ posDeviceId: z.uuid() });
export const terminalTxParams = z.object({ restaurantId: z.uuid(), txId: z.uuid() });

export const connectBody = z
  .object({
    /** The vendor's id of this terminal (shown in the vendor portal or on the terminal). */
    terminalId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._:-]{1,100}$/),
    /** The restaurant it is used in (required unless the terminal already has one). */
    restaurantId: z.uuid().optional(),
    /** Vendor access (e.g. `{ "apiKey": "…" }`); stored encrypted, never shown again. */
    credentials: z
      .record(z.string().regex(/^[A-Za-z0-9_]{1,40}$/), z.string().min(1).max(2000))
      .refine((c) => Object.keys(c).length >= 1 && Object.keys(c).length <= 10, '1–10 fields')
      .optional(),
  })
  .strict();

export const terminalTxQuery = z
  .object({
    matched: z.stringbool().optional(),
    /** When the payment happened at the terminal: `from` inclusive, `to` exclusive. */
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    cursor: z
      .string()
      .max(200)
      .refine((c) => decodeTxCursor(c) !== null, 'invalid cursor')
      .optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'from must be before to' });

export const matchBody = z
  .object({ paymentId: z.uuid().optional(), orderId: z.uuid().optional() })
  .strict()
  .refine((b) => !!b.paymentId !== !!b.orderId, 'Send either `paymentId` or `orderId`');

export type ConnectBody = z.infer<typeof connectBody>;
export type TerminalTxQuery = z.infer<typeof terminalTxQuery>;
export type MatchBody = z.infer<typeof matchBody>;
