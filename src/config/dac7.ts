/*
 * DAC7 yearly export (F29). ⚖️ The legal mapping (who is a reportable seller, what counts as
 * consideration, which date puts an order in a quarter) is not decided: the open choices are
 * platform settings (below) and their current values are printed in the file's header block.
 */

/** The first calendar year the platform can report (no orders before it). */
export const DAC7_FIRST_YEAR = 2025;

/** Merchants read and aggregated per batch (keyset on id), so memory stays flat. */
export const DAC7_BATCH_SIZE = 200;

/** An override of the "year not over" rule needs a reason at least this long (audited). */
export const DAC7_OVERRIDE_REASON_MIN = 10;

export const DAC7_AUDIT = { exported: 'dac7.exported' } as const;

/** The file format version, printed in the header block. */
export const DAC7_FORMAT = 'restaurant-dk-dac7/1';

/*
 * The settings are whole numbers (like every app setting) that name an option. Changing one is a
 * super-admin settings change (audited, F21); the export prints the option names, not the numbers.
 */
export const DAC7_CONSIDERATION_SETTING = 'dac7.consideration_basis';
export const DAC7_PERIOD_SETTING = 'dac7.period_date';
export const DAC7_EXCLUSIONS_SETTING = 'dac7.exclusions';

/** 0 = every method counts (COD cash + COD terminal + online); 1 = only online payments. */
export const DAC7_CONSIDERATION_OPTIONS = ['all', 'online_only'] as const;
/** 0 = the order's completion time; 1 = its placement time (Copenhagen time either way). */
export const DAC7_PERIOD_OPTIONS = ['completed_at', 'placed_at'] as const;
/** 0 = nobody excluded; 1 = small sellers are flagged in `excludedReason` (still listed). */
export const DAC7_EXCLUSION_OPTIONS = ['none', 'flag_small_sellers'] as const;

export type Dac7ConsiderationBasis = (typeof DAC7_CONSIDERATION_OPTIONS)[number];
export type Dac7PeriodDate = (typeof DAC7_PERIOD_OPTIONS)[number];
export type Dac7Exclusions = (typeof DAC7_EXCLUSION_OPTIONS)[number];

/**
 * ⚖️ The de-minimis rule of Directive 2021/514 for sellers of goods: fewer than 30 relevant
 * activities and less than EUR 2,000 consideration in the year. The øre figure uses 7.46 DKK/EUR
 * (the ERM II central rate); legal review decides whether it applies to restaurants at all.
 */
export const DAC7_SMALL_SELLER = { maxActivities: 29, maxConsiderationOre: 1_492_000 } as const;

/** Payment buckets, as the CSV columns name them. */
export const DAC7_METHODS = ['cod_cash', 'cod_terminal', 'online'] as const;
export type Dac7Method = (typeof DAC7_METHODS)[number];
