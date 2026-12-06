/** Business time zone. Store timestamps in UTC; compute opening hours etc. in Copenhagen time. */
export const DK_TIME_ZONE = 'Europe/Copenhagen';

export interface LocalDateTimeParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
  /** ISO weekday: 1 = Monday … 7 = Sunday */
  isoWeekday: number;
  /** YYYY-MM-DD in local time */
  date: string;
  /** HH:mm in local time */
  time: string;
}

const partsFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: DK_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hourCycle: 'h23',
});

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** Wall-clock parts of an instant in Europe/Copenhagen (DST-aware). */
export function toCopenhagenParts(instant: Date): LocalDateTimeParts {
  const parts = Object.fromEntries(
    partsFormatter.formatToParts(instant).map((p) => [p.type, p.value]),
  ) as Record<string, string>;

  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const isoWeekday = WEEKDAYS[parts.weekday ?? ''];
  if (isoWeekday === undefined) throw new Error(`Unexpected weekday "${parts.weekday}"`);

  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    year,
    month,
    day,
    hour,
    minute,
    isoWeekday,
    date: `${year}-${pad(month)}-${pad(day)}`,
    time: `${pad(hour)}:${pad(minute)}`,
  };
}

/** Offset of Copenhagen from UTC at an instant, in ms (+1 h in winter, +2 h in summer). */
function copenhagenOffsetMs(instantMs: number): number {
  const p = toCopenhagenParts(new Date(instantMs));
  const seconds =
    new Date(instantMs).getUTCSeconds() * 1000 + new Date(instantMs).getUTCMilliseconds();
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) + seconds - instantMs;
}

/**
 * The UTC instant of a Copenhagen wall-clock time. `minutes` is minutes after local midnight of
 * `date` (YYYY-MM-DD) and may be ≥ 1440 (e.g. 24:00 or the next day's early hours).
 * DST: a time that does not exist (02:30 on the spring-forward day) moves forward one hour
 * (→ 03:30); a time that occurs twice (02:30 on the fall-back day) resolves to the later one.
 */
export function copenhagenToUtc(date: string, minutes: number): Date {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const naive = Date.UTC(y, m - 1, d, 0, minutes);
  let instant = naive - copenhagenOffsetMs(naive);
  instant = naive - copenhagenOffsetMs(instant);
  return new Date(instant);
}

/** YYYY-MM-DD plus n days (calendar arithmetic, no time zone involved). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** ISO weekday (1 = Monday … 7 = Sunday) of a calendar date. */
export function isoWeekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7;
}

/** "HH:mm" (00:00–24:00) → minutes after midnight. */
export function parseHm(value: string): number {
  const [h, m] = value.split(':').map(Number) as [number, number];
  return h * 60 + m;
}

export function formatHm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}
