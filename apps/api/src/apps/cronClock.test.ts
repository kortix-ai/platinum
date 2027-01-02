import { describe, expect, test } from 'bun:test';
import { leastGap, nextCronTime } from './cronClock';

/** The next `n` times, in UTC to the minute. */
function times(schedule: string, zone: string, after: string, n: number): string[] {
  const out: string[] = [];
  let at = new Date(after);
  for (let i = 0; i < n; i++) {
    const next = nextCronTime(schedule, zone, at);
    if (!next) break;
    out.push(next.toISOString().slice(0, 16));
    at = next;
  }
  return out;
}

test('leastGap: within an hour, over the hour, over midnight, and of one time a day', () => {
  for (const [schedule, minutes] of [['* * * * *', 1], ['*/15 * * * *', 15], ['0,50 * * * *', 10], ['55 23 * * *', 1440], ['0,55 0,23 * * *', 5], ['@hourly', 60]] as const) expect([schedule, leastGap(schedule)]).toEqual([schedule, minutes * 60_000]);
});

describe('nextCronTime', () => {
  test('UTC, and a zone whose clock never jumps', () => {
    expect(times('0 9 * * *', 'UTC', '2026-12-28T08:59:59Z', 2)).toEqual(['2026-12-28T09:00', '2026-12-29T09:00']);
    expect(times('0 9 * * 1-5', 'Asia/Kolkata', '2026-12-31T03:30:00Z', 2)).toEqual(['2027-01-01T03:30', '2027-01-04T03:30']);
    // A quarter of an hour off, and a day ahead.
    expect(times('0 0 1 * *', 'Pacific/Chatham', '2027-05-15T00:00:00Z', 1)).toEqual(['2027-05-31T11:15']);
  });
  test('nine in the morning stays nine as summer comes and goes', () => {
    expect(times('0 9 * * *', 'Europe/Berlin', '2027-03-26T12:00:00Z', 3)).toEqual(['2027-03-27T08:00', '2027-03-28T07:00', '2027-03-29T07:00']);
    expect(times('0 9 * * *', 'Europe/Berlin', '2027-10-30T12:00:00Z', 2)).toEqual(['2027-10-31T08:00', '2027-11-01T08:00']);
  });
  // Berlin, 28 March 2027: 02:00 becomes 03:00 at 01:00 UTC.
  test('a time that the clock leaves out is due right after the jump, once', () => {
    expect(times('30 2 * * *', 'Europe/Berlin', '2027-03-27T12:00:00Z', 2)).toEqual(['2027-03-28T01:00', '2027-03-29T00:30']);
    expect(times('*/10 2 * * *', 'Europe/Berlin', '2027-03-27T12:00:00Z', 2)).toEqual(['2027-03-28T01:00', '2027-03-29T00:00']);
    expect(times('0 2,3 * * *', 'Europe/Berlin', '2027-03-27T12:00:00Z', 2)).toEqual(['2027-03-28T01:00', '2027-03-29T00:00']);
  });
  // Berlin, 31 October 2027: 03:00 becomes 02:00 at 01:00 UTC.
  test('a time that comes twice is due the first time only', () => {
    expect(times('30 2 * * *', 'Europe/Berlin', '2027-10-30T12:00:00Z', 2)).toEqual(['2027-10-31T00:30', '2027-11-01T01:30']);
    expect(times('0,30 2,3 * * *', 'Europe/Berlin', '2027-10-31T00:00:00Z', 3)).toEqual(['2027-10-31T00:30', '2027-10-31T02:00', '2027-10-31T02:30']);
    // Asked in the second of the two hours, on the way there and after it.
    expect(times('30 2 * * *', 'Europe/Berlin', '2027-10-31T01:10:00Z', 1)).toEqual(['2027-11-01T01:30']);
  });
  test('a job of every hour goes by hours that pass', () => {
    expect(times('30 * * * *', 'Europe/Berlin', '2027-03-28T00:00:00Z', 3)).toEqual(['2027-03-28T00:30', '2027-03-28T01:30', '2027-03-28T02:30']);
    expect(times('30 * * * *', 'Europe/Berlin', '2027-10-31T00:00:00Z', 3)).toEqual(['2027-10-31T00:30', '2027-10-31T01:30', '2027-10-31T02:30']);
    expect(times('0 * * * *', 'Europe/Berlin', '2027-10-31T00:00:00Z', 2)).toEqual(['2027-10-31T01:00', '2027-10-31T02:00']);
    expect(times('* * * * *', 'Europe/Berlin', '2027-10-31T00:58:30Z', 3)).toEqual(['2027-10-31T00:59', '2027-10-31T01:00', '2027-10-31T01:01']);
    // A clock that jumps by half an hour: 02:00 becomes 01:30 at 15:00 UTC.
    expect(times('0 * * * *', 'Australia/Lord_Howe', '2027-04-03T14:00:00Z', 2)).toEqual(['2027-04-03T15:30', '2027-04-03T16:30']);
  });
  test('it never stands still, and never goes back', () => {
    for (const zone of ['America/New_York', 'America/St_Johns', 'Africa/Casablanca', 'Pacific/Apia', 'Asia/Tehran']) {
      for (const schedule of ['*/20 * * * *', '15 0-3 * * *', '0 0 * * 0']) {
        let at = new Date('2026-12-28T00:00:00Z');
        for (let i = 0; i < 1500 && at.getTime() < Date.parse('2027-12-28T00:00:00Z'); i++) {
          const next: Date = nextCronTime(schedule, zone, at)!;
          expect(next.getTime()).toBeGreaterThan(at.getTime());
          at = next;
        }
      }
    }
  });
  test('what cannot be read is refused in words', () => {
    expect(() => nextCronTime('0 9 * * *', 'Berlin', new Date())).toThrow("'Berlin' is not a time zone");
    expect(() => nextCronTime('0 25 * * *', 'UTC', new Date())).toThrow('hour: 25 is outside 0-23');
  });
});
