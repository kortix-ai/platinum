// Which orgs wait on their own runner cap, and since when: each org's stretch
// at cap carries its own start and last sighting, so alert-cron can leave out
// only the waits the cap explains.

import { beforeEach, expect, test } from 'bun:test';
import { CAP_FRESH_MS, CAP_REJOIN_MS, CAP_SPAN_KEEP_MS, CAP_SPANS_MAX, capState, endCap, noteCap, resetCapState, seedCapState } from './capWatch';

const T = Date.parse('2026-12-04T10:00:00.000Z');
const at = (ms: number) => new Date(T + ms).toISOString();
beforeEach(() => resetCapState());

test('each org carries its own sighting: an org no pass revisits keeps its old seen_at', () => {
  noteCap('org_a', 3, 3, 2, T);
  noteCap('org_b', 5, 5, 1, T);
  // Later passes see only org_b (org_a's pass failed, or it was not visited).
  noteCap('org_b', 5, 5, 4, T + 60_000);
  noteCap('org_b', 5, 5, 4, T + 120_000);
  const s = capState(T + 120_000);
  expect(s.capped.org_a).toEqual({ live: 3, cap: 3, waiting: 2, since: at(0), seen_at: at(0) });
  expect(s.capped.org_b).toEqual({ live: 5, cap: 5, waiting: 4, since: at(0), seen_at: at(120_000) });
  expect(s.cap_spans).toContainEqual({ org: 'org_a', since: at(0), until: at(0), open: true });
});

test('a sighting after a gap with no pass of the org starts a new stretch; the old one ended at its last sighting', () => {
  noteCap('org_a', 3, 3, 2, T);
  noteCap('org_a', 3, 3, 2, T + 10_000);
  // The org's passes fail for an hour (no noteCap), then one sees it at cap again.
  const back = T + 3600_000;
  noteCap('org_a', 3, 3, 2, back);
  const s = capState(back);
  expect(s.capped.org_a).toEqual({ live: 3, cap: 3, waiting: 2, since: new Date(back).toISOString(), seen_at: new Date(back).toISOString() });
  expect(s.cap_spans).toEqual([
    { org: 'org_a', since: new Date(back).toISOString(), until: new Date(back).toISOString(), open: true },
    { org: 'org_a', since: at(0), until: at(10_000) },
  ]);
  // Passes every 10 s keep one stretch going.
  noteCap('org_a', 3, 3, 2, back + 10_000);
  expect(capState(back + 10_000).capped.org_a!.since).toBe(new Date(back).toISOString());
});

test('below the cap, or nothing waiting, ends the stretch at that pass', () => {
  noteCap('org_a', 3, 3, 2, T);
  noteCap('org_a', 3, 3, 0, T + 30_000);           // everything served
  noteCap('org_b', 3, 3, 2, T);
  noteCap('org_b', 2, 3, 2, T + 30_000);           // a slot free and not refilled
  const s = capState(T + 30_000);
  expect(s.capped).toEqual({});
  expect(s.cap_spans).toEqual([
    { org: 'org_a', since: at(0), until: at(30_000) },
    { org: 'org_b', since: at(0), until: at(30_000) },
  ]);
});

test('a suspension ends the stretch', () => {
  noteCap('org_a', 3, 3, 2, T);
  endCap('org_a', T + 10_000);
  expect(capState(T + 10_000)).toEqual({ capped: {}, cap_spans: [{ org: 'org_a', since: at(0), until: at(10_000) }] });
  endCap('org_a', T + 20_000);                      // nothing to end
  expect(capState(T + 20_000).cap_spans).toHaveLength(1);
});

test('back at cap right after a stretch ended continues it; later, a new one starts', () => {
  noteCap('org_a', 3, 3, 2, T);
  noteCap('org_a', 2, 3, 2, T + 10_000);
  noteCap('org_a', 3, 3, 2, T + 20_000);
  expect(capState(T + 20_000)).toEqual({
    capped: { org_a: { live: 3, cap: 3, waiting: 2, since: at(0), seen_at: at(20_000) } },
    cap_spans: [{ org: 'org_a', since: at(0), until: at(20_000), open: true }],
  });
  noteCap('org_a', 0, 3, 0, T + 30_000);
  const back = T + 30_000 + CAP_REJOIN_MS + 1;
  noteCap('org_a', 3, 3, 1, back);
  expect(capState(back).cap_spans).toEqual([
    { org: 'org_a', since: new Date(back).toISOString(), until: new Date(back).toISOString(), open: true },
    { org: 'org_a', since: at(0), until: at(30_000) },
  ]);
});

test('ended stretches are kept a day and bounded, current ones always published', () => {
  noteCap('org_old', 1, 1, 1, T);
  endCap('org_old', T + 1);
  for (let i = 0; i < CAP_SPANS_MAX + 10; i++) { noteCap(`org_${i}`, 1, 1, 1, T + 1000 + i); endCap(`org_${i}`, T + 2000 + i); }
  noteCap('org_now', 1, 1, 1, T + 5000);
  const s = capState(T + 5000);
  expect(s.cap_spans).toHaveLength(CAP_SPANS_MAX);
  expect(s.cap_spans[0]).toMatchObject({ org: 'org_now', open: true });
  expect(s.cap_spans.some((x) => x.org === 'org_old')).toBe(false);
  expect(capState(T + 2000 + CAP_SPAN_KEEP_MS + 10_000).cap_spans).toEqual([]);
});

test('a new leader continues the published stretches; a stale sighting ended when it was last seen', () => {
  const published = {
    passed_at: at(0),
    capped: {
      org_fresh: { live: 3, cap: 3, waiting: 2, since: at(-600_000), seen_at: at(-10_000) },
      org_stale: { live: 3, cap: 3, waiting: 2, since: at(-900_000), seen_at: at(-CAP_FRESH_MS - 1) },
      org_bad: { live: 3, cap: 3, since: 'x' },
    },
    cap_spans: [{ org: 'org_x', since: at(-3600_000), until: at(-1800_000) }, { org: 'org_fresh', since: at(-600_000), until: at(-10_000), open: true }, 'junk'],
  };
  seedCapState(published, T);
  noteCap('org_fresh', 3, 3, 1, T + 5_000);
  const s = capState(T + 5_000);
  expect(Object.keys(s.capped)).toEqual(['org_fresh']);
  expect(s.capped.org_fresh!.since).toBe(at(-600_000));
  expect(s.cap_spans).toEqual([
    { org: 'org_fresh', since: at(-600_000), until: at(5_000), open: true },
    { org: 'org_x', since: at(-3600_000), until: at(-1800_000) },
    { org: 'org_stale', since: at(-900_000), until: at(-CAP_FRESH_MS - 1) },
  ]);
  seedCapState(null, T);
  expect(capState(T)).toEqual({ capped: {}, cap_spans: [] });
});
