const TIME_ZONE = 'Europe/Copenhagen';
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Today's date as YYYY-MM-DD in Danish time, which is what the API's dates mean. */
export function todayInDenmark(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(now);
}

function parse(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

function addDays(date: string, days: number): string {
  const d = parse(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function weekday(date: string): string {
  return WEEKDAYS[parse(date).getUTCDay()]!;
}

/**
 * Last day of the current Danish film week. Cinemas programme Thursday to Wednesday and
 * publish the next week's showtimes a few days ahead, so later dates are often partial.
 */
export function filmWeekEnd(today: string): string {
  const WEDNESDAY = 3;
  return addDays(today, (WEDNESDAY - parse(today).getUTCDay() + 7) % 7);
}

export function possiblyIncomplete(date: string, today: string): boolean {
  return date > filmWeekEnd(today);
}
