import { describe, expect, test } from 'bun:test';
import { GEO_PUSH_MAX_WEEKS, geoIngestAuthorized, geoIngestEnabled, isoWeekOf, parseGeoPush } from './adminGeo';
import { geoWeekFixture } from './test/geoFixture';

describe('isoWeekOf', () => {
  test('names the ISO week a Monday starts, across year ends', () => {
    expect(isoWeekOf('2026-11-16')).toBe('2026-W47');
    expect(isoWeekOf('2026-12-28')).toBe('2026-W53');   // 2026 has 53 ISO weeks
    expect(isoWeekOf('2027-01-04')).toBe('2027-W01');
    expect(isoWeekOf('2024-12-30')).toBe('2025-W01');   // a Monday in December that belongs to next year's week 1
    expect(isoWeekOf('1999-01-04')).toBe('1999-W01');
  });
  test('a day that is not a Monday, or not a day, has no week', () => {
    expect(isoWeekOf('2026-11-17')).toBeNull();
    expect(isoWeekOf('2026-13-01')).toBeNull();
  });
});

describe('parseGeoPush', () => {
  test('a real-shaped push parses, needs_person defaults to empty', () => {
    const { needs_person: _drop, ...noNeeds } = geoWeekFixture('2026-W46', '2026-11-09');
    const r = parseGeoPush({ weeks: [noNeeds, geoWeekFixture()] });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.weeks.map((w) => w.week)).toEqual(['2026-W46', '2026-W47']);
      expect(r.weeks[0].needs_person).toEqual([]);
    }
  });
  test.each([
    ['no weeks', { weeks: [] }, 'weeks'],
    ['not an object', 'x', 'body'],
    ['a malformed week label', { weeks: [geoWeekFixture('2026-47')] }, 'weeks.0.week'],
    ['a week that does not start on its Monday', { weeks: [geoWeekFixture('2026-W47', '2026-11-09')] }, 'does not start on 2026-11-09'],
    ['more named answers than answers', { weeks: [geoWeekFixture('2026-W47', '2026-11-16', {
      ai: { ...geoWeekFixture().ai, engines: { anthropic: { answers: 2, named: 3, cited: 0 } } } })] }, 'named and cited are counts'],
    ['more indexed pages than live ones', { weeks: [geoWeekFixture('2026-W47', '2026-11-16', {
      pages: { ...geoWeekFixture().pages, indexed: 19 } })] }, 'indexed pages are live pages'],
    ['the same week twice', { weeks: [geoWeekFixture(), geoWeekFixture()] }, 'each week once'],
    ['a negative count', { weeks: [geoWeekFixture('2026-W47', '2026-11-16', {
      search: { ...geoWeekFixture().search, clicks: -1 } })] }, 'weeks.0.search.clicks'],
  ])('refuses %s', (_name, body, wanted) => {
    const r = parseGeoPush(body);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(wanted);
  });
  test(`at most ${GEO_PUSH_MAX_WEEKS} weeks and 200 queries a week`, () => {
    const many = Array.from({ length: GEO_PUSH_MAX_WEEKS + 1 }, (_, i) => {
      const monday = new Date(Date.UTC(2020, 0, 6) + i * 7 * 86_400_000).toISOString().slice(0, 10);
      return geoWeekFixture(isoWeekOf(monday)!, monday);
    });
    expect(parseGeoPush({ weeks: many }).ok).toBe(false);
    expect(parseGeoPush({ weeks: many.slice(0, GEO_PUSH_MAX_WEEKS) }).ok).toBe(true);
    const queries = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`q${i}`, 1]));
    expect(parseGeoPush({ weeks: [geoWeekFixture('2026-W47', '2026-11-16', { search: { ...geoWeekFixture().search, queries } })] }).ok).toBe(false);
  });
});

describe('the ingest token', () => {
  const token = 'a'.repeat(31) + 'Z';
  test('only the exact bearer opens the route', () => {
    expect(geoIngestAuthorized(`Bearer ${token}`, token)).toBe(true);
    expect(geoIngestAuthorized(`bearer ${token}`, token)).toBe(true);
    expect(geoIngestAuthorized(`Bearer ${token}x`, token)).toBe(false);
    expect(geoIngestAuthorized(`Bearer ${token.slice(1)}`, token)).toBe(false);
    expect(geoIngestAuthorized(token, token)).toBe(false);
    expect(geoIngestAuthorized(undefined, token)).toBe(false);
    expect(geoIngestAuthorized('Bearer ', token)).toBe(false);
  });
  test('an unset or short token turns the route off and matches nothing', () => {
    expect(geoIngestEnabled(undefined)).toBe(false);
    expect(geoIngestEnabled('short')).toBe(false);
    expect(geoIngestEnabled(token)).toBe(true);
    expect(geoIngestAuthorized('Bearer short', 'short')).toBe(false);
    expect(geoIngestAuthorized('Bearer ', '')).toBe(false);
  });
});

test('a shipped page links only to GitHub', () => {
  const bad = geoWeekFixture('2026-W47', '2026-11-16', {
    pages: { ...geoWeekFixture().pages, shipped: [{ slug: 'x', lever: null, status: null, pr: 'javascript:alert(1)' }] } });
  const r = parseGeoPush({ weeks: [bad] });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error).toContain('a GitHub URL');
});
