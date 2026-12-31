import { z } from 'zod';
import { MAX_PRICE_ORE } from '../config/menu.js';
import {
  OFFER_KINDS,
  OFFER_MAX_DAYS,
  OFFER_MAX_ITEMS,
  OFFER_MAX_WINDOWS,
  OFFER_PERCENT_MAX,
} from '../config/offers.js';
import { intervalMinutes } from '../services/hours.js';
import { addDays } from '../utils/time.js';

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:mm');
const endTime = z.string().regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'HH:mm, up to 24:00');
const price = z.number().int().min(1).max(MAX_PRICE_ORE);

/** Hours of the same offer may not overlap, also not across midnight into the next day. */
function windowsClash(windows: { from: string; until: string }[]): boolean {
  const day = 1440;
  const parts = windows
    .flatMap((w) => {
      const [s, e] = intervalMinutes(w.from, w.until);
      return e > day
        ? [
            [s, day],
            [0, e - day],
          ]
        : [[s, e]];
    })
    .sort((a, b) => a[0]! - b[0]!);
  return parts.some((p, i) => i > 0 && p[0]! < parts[i - 1]![1]!);
}

const windows = z
  .array(
    z
      .object({ from: time, until: endTime })
      .strict()
      .refine((w) => w.from !== w.until, { path: ['until'], message: 'must differ from `from`' }),
  )
  .max(OFFER_MAX_WINDOWS)
  .refine((w) => !windowsClash(w), 'the hours overlap');

const weekdays = z
  .array(z.number().int().min(1).max(7))
  .min(1)
  // Every day is the same as no choice.
  .transform((d) => [...new Set(d)].sort((a, b) => a - b))
  .transform((d) => (d.length === 7 ? null : d))
  .nullable();

const items = z
  .array(
    z
      .object({
        itemId: z.uuid(),
        /** New-price offers on an item with sizes: one row per size. */
        variantId: z.uuid().nullable().optional(),
        /** New-price offers only. */
        priceOre: price.nullable().optional(),
      })
      .strict(),
  )
  .min(1)
  .max(OFFER_MAX_ITEMS)
  .refine(
    (rows) => new Set(rows.map((r) => `${r.itemId}:${r.variantId ?? ''}`)).size === rows.length,
    'an item or size is listed twice',
  );

const fields = {
  nameDa: z.string().trim().min(1).max(80),
  nameEn: z.string().trim().min(1).max(80).nullable(),
  kind: z.enum(OFFER_KINDS),
  percent: z.number().int().min(1).max(OFFER_PERCENT_MAX),
  amountOre: price,
  items,
  startsOn: z.iso.date(),
  endsOn: z.iso.date(),
  weekdays,
  windows,
  combineWithCoupons: z.boolean(),
};

interface Terms {
  kind: (typeof OFFER_KINDS)[number];
  percent?: number | null | undefined;
  amountOre?: number | null | undefined;
  items: { variantId?: string | null | undefined; priceOre?: number | null | undefined }[];
  startsOn: string;
  endsOn: string;
}

/** Rules between fields; also used when a PATCH is merged into the stored offer. */
export function offerIssues(v: Terms): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  const need = (path: 'percent' | 'amountOre', kind: Terms['kind']) => {
    const given = v[path] !== undefined && v[path] !== null;
    if (v.kind === kind && !given) out.push({ path, message: `required for a ${kind} offer` });
    if (v.kind !== kind && given) out.push({ path, message: `only for a ${kind} offer` });
  };
  need('percent', 'percent');
  need('amountOre', 'amount');
  if (v.kind === 'price') {
    if (v.items.some((i) => i.priceOre == null)) {
      out.push({ path: 'items', message: 'a new-price offer needs `priceOre` on every row' });
    }
  } else if (v.items.some((i) => i.priceOre != null || i.variantId != null)) {
    out.push({
      path: 'items',
      message: '`priceOre` and `variantId` are only for new-price offers',
    });
  }
  if (v.endsOn < v.startsOn) {
    out.push({ path: 'endsOn', message: 'must not be before startsOn' });
  } else if (v.endsOn >= addDays(v.startsOn, OFFER_MAX_DAYS)) {
    out.push({ path: 'endsOn', message: `an offer lasts at most ${OFFER_MAX_DAYS} days` });
  }
  return out;
}

const terms = {
  kind: fields.kind,
  percent: fields.percent.nullable().optional(),
  amountOre: fields.amountOre.nullable().optional(),
  items: fields.items,
  startsOn: fields.startsOn,
  endsOn: fields.endsOn,
  weekdays: fields.weekdays.optional(),
  windows: fields.windows.optional(),
};

const checked = (v: Terms, ctx: { addIssue: (i: object) => void }) => {
  for (const i of offerIssues(v)) {
    ctx.addIssue({ code: 'custom', path: [i.path], message: i.message });
  }
};

export const createOfferBody = z
  .object({
    nameDa: fields.nameDa,
    nameEn: fields.nameEn.optional(),
    ...terms,
    combineWithCoupons: fields.combineWithCoupons.optional(),
  })
  .strict()
  .superRefine((v, ctx) => checked(v, ctx as never));
export type CreateOfferBody = z.infer<typeof createOfferBody>;

/** What an offer would do, without saving it. `offerId`: while editing that offer. */
export const previewOfferBody = z
  .object({ ...terms, offerId: z.uuid().optional() })
  .strict()
  .superRefine((v, ctx) => checked(v, ctx as never));
export type PreviewOfferBody = z.infer<typeof previewOfferBody>;

/** Partial; `version` (from the last read) guards against overwriting someone else's change. */
export const updateOfferBody = z
  .object({
    version: z.number().int().min(1),
    nameDa: fields.nameDa.optional(),
    nameEn: fields.nameEn.optional(),
    kind: fields.kind.optional(),
    percent: terms.percent,
    amountOre: terms.amountOre,
    items: fields.items.optional(),
    startsOn: fields.startsOn.optional(),
    endsOn: fields.endsOn.optional(),
    weekdays: terms.weekdays,
    windows: terms.windows,
    combineWithCoupons: fields.combineWithCoupons.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 1, 'nothing to update');
export type UpdateOfferBody = z.infer<typeof updateOfferBody>;

export const offerParams = z.object({ offerId: z.uuid() });
