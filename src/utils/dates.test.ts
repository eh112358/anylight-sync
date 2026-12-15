import assert from 'node:assert/strict';
import test from 'node:test';
import { addCalendarDays, anylistEventDate, calendarDateInTimezone } from './dates.js';

test('calendarDateInTimezone uses the local day, not UTC', () => {
  // 02:30 UTC on 16 Jul 2026 is 21:30 the previous evening in Chicago (CDT).
  const instant = new Date('2026-07-16T02:30:00.000Z');
  assert.equal(calendarDateInTimezone(instant, 'America/Chicago'), '2026-07-15');
  assert.equal(calendarDateInTimezone(instant, 'UTC'), '2026-07-16');
});

test('anylistEventDate keeps a date-only UTC midnight on that calendar day', () => {
  assert.equal(anylistEventDate(new Date('2026-03-15T00:00:00.000Z')), '2026-03-15');
});

test('addCalendarDays stays on the calendar and does not drift across months', () => {
  assert.equal(addCalendarDays('2026-01-31', 1), '2026-02-01');
  assert.equal(addCalendarDays('2026-03-01', -1), '2026-02-28');
});
