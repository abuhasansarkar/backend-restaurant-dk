import { DAC7_FORMAT, DAC7_METHODS } from '../config/dac7.js';
import type { Dac7Figures, Dac7Plan, Dac7Seller } from '../services/dac7.service.js';
import { csvLine, oreToKrCell, type CsvCell } from '../utils/csv.js';

/*
 * The DAC7 working file (F29): a header block with the period and the open legal choices, a blank
 * line, then one row per seller. Amounts are kroner with a decimal comma (Danish spreadsheets);
 * every cell goes through csvCell (quoting and formula neutralising).
 */

const FIGURES = ['gross', 'refunds', 'net', 'activities', 'fees'] as const;

export const DAC7_COLUMNS: readonly string[] = [
  'merchantId',
  'legalName',
  'tin',
  'tinCountry',
  'businessRegistrationNumber',
  'vatNumber',
  'addressStreet',
  'addressPostcode',
  'addressCity',
  'addressCountry',
  'bankRegNo',
  'bankAccountNo',
  'merchantStatus',
  'restaurants',
  ...FIGURES.map((f) => `year_${f}`),
  ...[1, 2, 3, 4].flatMap((q) => FIGURES.map((f) => `q${q}_${f}`)),
  ...DAC7_METHODS.flatMap((m) => [`${m}_gross`, `${m}_refunds`]),
  'missingFields',
  'excludedReason',
];

function figures(f: Dac7Figures): CsvCell[] {
  return [
    oreToKrCell(f.grossOre),
    oreToKrCell(f.refundsOre),
    oreToKrCell(f.netOre),
    f.activities,
    oreToKrCell(f.feesOre),
  ];
}

export function dac7Header(plan: Dac7Plan): string {
  const block: CsvCell[][] = [
    ['format', DAC7_FORMAT],
    ['reportingYear', plan.year],
    ['periodStartUtc', plan.start.toISOString()],
    ['periodEndUtc', plan.end.toISOString()],
    ['generatedAt', plan.generatedAt.toISOString()],
    ['sellers', plan.sellerCount],
    ['dac7.consideration_basis', plan.options.considerationBasis],
    ['dac7.period_date', plan.options.periodDate],
    ['dac7.exclusions', plan.options.exclusions],
    ['override', plan.override ? `yes: ${plan.reason ?? ''}` : 'no'],
    ['amounts', 'DKK incl. VAT; refunds in the quarter they were recorded; fees = commission (0)'],
    ['warning', 'Working file for the DAC7 filing; contains bank details. Do not e-mail or share.'],
  ];
  return block.map((r) => csvLine(r)).join('') + '\r\n' + csvLine(DAC7_COLUMNS);
}

export function dac7Line(s: Dac7Seller): string {
  return csvLine([
    s.merchantId,
    s.legalName,
    s.cvr,
    'DK',
    s.cvr,
    null, // ⚖️ no VAT number is stored; the reviewer adds it where it differs from the CVR
    s.address.street,
    s.address.postcode,
    s.address.city,
    'DK',
    s.bank?.regNo,
    s.bank?.accountNo,
    s.status,
    s.restaurants.map((r) => `${r.id}:${r.name}`).join(' | '),
    ...figures(s.year),
    ...s.quarters.flatMap(figures),
    ...DAC7_METHODS.flatMap((m) => [
      oreToKrCell(s.byMethod[m].grossOre),
      oreToKrCell(s.byMethod[m].refundsOre),
    ]),
    s.missingFields.join(','),
    s.excludedReason,
  ]);
}
