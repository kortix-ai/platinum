// browsers/list.ts and browsers/cursor.ts without a database: what GET /v1/browsers accepts,
// what a cursor binds, every way a cursor is refused, and how several regions' pages merge.
import { test, expect } from 'bun:test';
import { CURSOR_TTL_S, mintCursor, readCursor } from './cursor';
import {
  ENDED_STATUSES, LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX, LIVE_STATUSES, filterHash, mergePages, parseListQuery,
  type ListFilter, type ListQuery, type PageRow,
} from './list';

const ORG = 'org_a';
const qs = (s: string): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const [k, v] of new URLSearchParams(s)) (out[k] ??= []).push(v);
  return out;
};
const parse = (s: string, org = ORG, now?: number) => parseListQuery(qs(s), org, now);
const ok = (s: string, org = ORG): ListQuery => {
  const q = parse(s, org);
  if ('error' in q) throw new Error(`refused ${s}: ${q.error}`);
  return q;
};
const refused = (s: string) => {
  const q = parse(s);
  return 'error' in q ? q : null;
};

test('no parameters: 50 live browsers, newest first, with their total', () => {
  const q = ok('');
  expect(q.limit).toBe(LIST_LIMIT_DEFAULT);
  expect(q.offset).toBeNull();
  expect(q.after).toBeNull();
  expect(q.filter.statuses).toEqual([...LIVE_STATUSES]);
  expect(q.total).toBe(true);
});

test('limit is 1-100: larger is served at 100, anything else is a 400', () => {
  expect(ok('limit=1').limit).toBe(1);
  expect(ok('limit=100').limit).toBe(100);
  expect(ok('limit=200').limit).toBe(LIST_LIMIT_MAX);
  for (const bad of ['limit=0', 'limit=-1', 'limit=abc', 'limit=1.5', 'limit=', 'limit=5&limit=6']) {
    expect([bad, refused(bad)?.code]).toEqual([bad, 'bad_request']);
  }
});

test('status takes live statuses, failed, deleted and the groups, comma separated or repeated', () => {
  expect(ok('status=running,paused').filter.statuses).toEqual(['running', 'paused']);
  expect(ok('status=paused&status=running').filter.statuses).toEqual(['running', 'paused']);
  expect(ok('status=ended').filter.statuses).toEqual([...ENDED_STATUSES]);
  expect(ok('status=all').filter.statuses).toEqual([...LIVE_STATUSES, ...ENDED_STATUSES]);
  expect(ok('status=active').filter.statuses).toEqual([...LIVE_STATUSES]);
  expect(ok('status=RUNNING, failed').filter.statuses).toEqual(['running', 'failed']);
  expect(refused('status=bogus')?.error).toContain('bogus');
  // A list never asks Chromium, so the status only a get reports is refused rather than always empty.
  expect(refused('status=unresponsive')?.error).toContain('GET /v1/browsers/:id');
});

test('a total is counted for live lists and the legacy offset, otherwise only when asked', () => {
  expect(ok('status=running').total).toBe(true);
  expect(ok('status=all').total).toBe(false);
  expect(ok('status=ended').total).toBe(false);
  expect(ok('status=all&include=total').total).toBe(true);
  expect(ok('status=all&offset=0').total).toBe(true);
  expect(refused('include=everything')?.code).toBe('bad_request');
});

test('profile_id, created_after and created_before are typed; metadata keeps its own rules', () => {
  const q = ok('profile_id=bpf_1&created_after=2026-12-01&created_before=2026-12-02T10:00:00%2B02:00&metadata[owner]=u1');
  expect(q.filter).toEqual({
    statuses: [...LIVE_STATUSES], profileId: 'bpf_1', createdAfter: '2026-12-01T00:00:00.000Z',
    createdBefore: '2026-12-02T08:00:00.000Z', metadata: { owner: 'u1' },
  } satisfies ListFilter);
  for (const bad of ['created_after=yesterday', 'created_before=2026-13-45', 'created_after=1733000000', `profile_id=${'p'.repeat(65)}`,
    'profile_id=a&profile_id=b', 'metadata=u1', 'metadata[a b]=x']) {
    expect([bad, refused(bad)?.code]).toEqual([bad, 'bad_request']);
  }
});

test('offset still works, and a cursor with it is refused', () => {
  expect(ok('offset=40&limit=10')).toMatchObject({ offset: 40, limit: 10, after: null });
  expect(refused('offset=-1')?.code).toBe('bad_request');
  const c = mintCursor({ t: '2026-12-01T00:00:00.000Z', i: 'brw_X' }, ok('').hash);
  expect(refused(`offset=0&cursor=${encodeURIComponent(c)}`)?.error).toContain('give one');
});

test('a cursor names the row a page ended on, for the same org and filters', () => {
  const q = ok('status=paused&metadata[owner]=u1');
  const c = mintCursor({ t: '2026-12-01T10:20:30.456Z', i: 'brw_01ABC' }, q.hash);
  expect(c.startsWith('c1.')).toBe(true);
  expect(c).not.toContain('brw_01ABC');      // opaque: base64url, and nothing a caller should edit
  const next = ok(`status=paused&metadata[owner]=u1&cursor=${encodeURIComponent(c)}&limit=10`);
  expect(next.after).toEqual({ t: '2026-12-01T10:20:30.456Z', i: 'brw_01ABC' });
  // The status list is a set: its order is not part of the binding.
  expect(ok('status=paused,running').hash).toBe(ok('status=running,paused').hash);
});

test('a tampered, foreign or expired cursor is a 400 invalid_cursor, never a page', () => {
  const q = ok('');
  const c = mintCursor({ t: '2026-12-01T10:20:30.456Z', i: 'brw_01ABC' }, q.hash);
  const [, body, sig] = c.split('.');
  const decoded = JSON.parse(Buffer.from(body, 'base64url').toString());
  const forged = Buffer.from(JSON.stringify({ ...decoded, t: '2030-01-01T00:00:00.000Z' })).toString('base64url');
  const flip = (s: string) => s.slice(0, -1) + (s.endsWith('A') ? 'B' : 'A');
  const cases: Record<string, string> = {
    'an edited position, old signature': `c1.${forged}.${sig}`,
    'a flipped signature': `c1.${body}.${flip(sig)}`,
    'no signature': `c1.${body}`,
    'a bare base64 position': forged,
    'another version prefix': `c2.${body}.${sig}`,
    'garbage': 'not-a-cursor',
    'empty': '',
  };
  for (const [what, raw] of Object.entries(cases)) {
    const r = parse(`cursor=${encodeURIComponent(raw)}`);
    expect([what, 'error' in r ? r.code : 'accepted']).toEqual([what, 'invalid_cursor']);
  }
  // Signed, but for other filters or another organization.
  expect((parse(`status=all&cursor=${encodeURIComponent(c)}`) as any).error).toContain('other filters');
  expect((parse(`cursor=${encodeURIComponent(c)}`, 'org_b') as any).code).toBe('invalid_cursor');
  // Expired.
  const old = mintCursor({ t: '2026-12-01T10:20:30.456Z', i: 'brw_01ABC' }, q.hash, Date.now() - (CURSOR_TTL_S + 60) * 1000);
  expect((parse(`cursor=${encodeURIComponent(old)}`) as any).error).toContain('expired');
});

test('readCursor refuses a position that is not a row key, even when signed', () => {
  const h = filterHash(ORG, ok('').filter);
  for (const pos of [{ t: '2026-12-01T10:20:30Z', i: 'brw_1' }, { t: '2026-12-01T10:20:30.456Z', i: "brw_1') OR 1=1--" }, { t: 'x', i: 'sbx_1' }]) {
    expect('error' in readCursor(mintCursor(pos, h), h)).toBe(true);
  }
});

// ── merging regions ─────────────────────────────────────────────────────────

const row = (id: string, t: string): PageRow => ({ id, created_at: `2026-12-01T00:00:${t}.000Z` });

test('pages merge newest first, a created_at tie broken by id, and the cut is the global top n', () => {
  const eu = { rows: [row('brw_e9', '09'), row('brw_e5', '05'), row('brw_tie_a', '03')], has_more: true };
  const us = { rows: [row('brw_u8', '08'), row('brw_tie_b', '03'), row('brw_u1', '01')], has_more: false };
  const m = mergePages([eu, us], 3);
  expect(m.rows.map((r) => r.id)).toEqual(['brw_e9', 'brw_u8', 'brw_e5']);
  expect(m.has_more).toBe(true);
  expect(mergePages([eu, us], 6).rows.map((r) => r.id)).toEqual(['brw_e9', 'brw_u8', 'brw_e5', 'brw_tie_b', 'brw_tie_a', 'brw_u1']);
});

test('has_more: a row left over, or a region with more whose rows were all used; an id is never emitted twice', () => {
  // Every row used and nobody has more: the end.
  expect(mergePages([{ rows: [row('brw_a', '02')], has_more: false }, { rows: [row('brw_b', '01')], has_more: false }], 5).has_more).toBe(false);
  // Every row used, but one region said it had more than it sent.
  expect(mergePages([{ rows: [row('brw_a', '02')], has_more: true }, { rows: [], has_more: false }], 1).has_more).toBe(true);
  const dup = mergePages([{ rows: [row('brw_a', '02')], has_more: false }, { rows: [row('brw_a', '02')], has_more: false }], 5);
  expect(dup.rows.map((r) => r.id)).toEqual(['brw_a']);
});
