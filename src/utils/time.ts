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
