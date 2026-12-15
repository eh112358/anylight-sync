// Calendar dates for meal sync.
//
// "Today" follows TIMEZONE, because a poll just after midnight in Chicago is
// still the previous day in UTC.
//
// AnyList meal events are date-only. The library turns "2026-03-15" into
// UTC midnight, and toISOString() keeps that calendar day. Converting that
// instant into America/Chicago would move it to March 14.

export function calendarDateInTimezone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;
  if (!year || !month || !day) {
    throw new Error(`Could not format a calendar date in timezone ${timeZone}`);
  }
  return `${year}-${month}-${day}`;
}

export function anylistEventDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addCalendarDays(dateStr: string, days: number): string {
  const date = new Date(`${dateStr}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
