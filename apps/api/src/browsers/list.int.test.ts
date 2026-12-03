// GET /v1/browsers v2 against a REAL Postgres: the keyset cursor, typed filters, the stored end
// and the retention purge (browsers/list.ts, browsers/cursor.ts, browsers/service.ts).
//
// Rows are written straight into browsers and sandboxes, as the sandbox layer and a create
// would leave them; the list, the route, the sweeps and the purge are the real ones. No module
// is mocked, so this file runs in the plain group of scripts/test-isolated.sh.
//
// Run: `bun test src/browsers/list.int.test.ts`
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import {
  ENDED_RETENTION_MS, ORPHAN_REASON, deleteBrowser, getBrowser, listBrowsers, purgeEndedBrowsers, recordUnrecordedEnds,
} from './service';
import { parseListQuery, type ListQuery } from './list';

const pg = intPg(2);
let orgId = '';
let templateId = '';
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const DAY = 86_400_000;

type Sandbox = 'none' | 'missing' | 'running' | 'stopping' | 'archiving' | 'stopped' | 'archived' | 'failed-start'
  | 'provisioning' | 'deleted-row' | 'deleted-state';
type Opts = {
  sandbox?: Sandbox; ready?: boolean; failed?: boolean; deleted?: boolean; createdAt?: Date; tag?: string;
  profileId?: string | null; end?: { at: Date; reason: 'deleted' | 'failed' | 'orphaned' }; lastError?: string;
  /** A live sandbox that carries this browser's id but is not recorded on the row. */
  taggedSandbox?: boolean;
};

async function sandbox(kind: Sandbox, browserId: string): Promise<string | null> {
  if (kind === 'none') return null;
  if (kind === 'missing') return uniq('sbx_gone');
  const state = kind === 'deleted-row' || kind === 'deleted-state' ? 'deleted' : kind;
  const id = await makeSandbox(pg, { orgId, templateId }, { state });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ browser_id: browserId })},
             deleted_at = ${kind === 'deleted-row' ? new Date(Date.now() - 40 * DAY) : null} WHERE id = ${id}`;
  return id;
}

async function browser(o: Opts = {}): Promise<string> {
  const id = uniq('brw_list');
  const sandboxId = await sandbox(o.sandbox ?? 'running', id);
  if (o.taggedSandbox) await sandbox('running', id);
  const created = o.createdAt ?? new Date(Date.now() - 3_600_000);
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, failed_at, deleted_at, last_error, metadata, profile_id,
                                 ended_at, end_reason, created_at, updated_at)
           VALUES (${id}, ${orgId}, ${sandboxId},
                   ${o.ready === false ? null : new Date(created.getTime() + 1000)},
                   ${o.failed ? o.end?.at ?? new Date(created.getTime() + 2000) : null},
                   ${o.deleted ? o.end?.at ?? new Date(created.getTime() + 3000) : null},
                   ${o.lastError ?? (o.failed ? 'chromium did not answer' : null)},
                   ${pg.json({ run: o.tag ?? 'none' })}, ${o.profileId ?? null},
                   ${o.end?.at ?? null}, ${o.end?.reason ?? null}, ${created}, ${created})`;
  return id;
}
const row = async (id: string) => (await pg`SELECT * FROM browsers WHERE id = ${id}`)[0];
const auth = () => ({ orgId, role: 'member', apiKeyId: null } as any);
const qsOf = (s: string): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const [k, v] of new URLSearchParams(s)) (out[k] ??= []).push(v);
  return out;
};
const query = (s: string) => {
  const q = parseListQuery(qsOf(s), orgId);
  if ('error' in q) throw new Error(q.error);
  return q as ListQuery;
};
const ids = async (s: string) => (await listBrowsers(auth(), query(s))).rows.map((b: any) => b.id);

// The real route, for what a caller sees end to end (the cursor it is handed, the 400s).
let app: Hono<{ Variables: { auth: any } }>;
const get = async (path: string) => {
  const res = await app.request(path);
  return { status: res.status, body: await res.json() as any };
};

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  const { browsersRoute } = await import('../api/browsers');
  app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
  app.route('/v1/browsers', browsersRoute);
});
afterAll(async () => {
  if (DB_READY && orgId) {
    await pg`DELETE FROM browsers WHERE org_id = ${orgId}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
    await pg`DELETE FROM templates WHERE id = ${templateId}`;
  }
  await pg.end();
});

describe('the status a list filters on is the status its rows show', () => {
  dbTest('statusSql agrees with deriveStatus on every branch', async () => {
    const tag = uniq('parity');
    const recent = new Date(Date.now() - 60_000);
    const cases: [string, Opts][] = [
      ['deleted', { deleted: true, end: { at: recent, reason: 'deleted' } }],
      ['failed', { failed: true, end: { at: recent, reason: 'failed' } }],
      ['starting', { ready: false, createdAt: recent, sandbox: 'none' }],
      ['failed', { ready: false, sandbox: 'none' }],                      // a create interrupted long ago
      ['deleted', { sandbox: 'none' }],
      ['deleted', { sandbox: 'missing' }],
      ['deleted', { sandbox: 'deleted-row' }],
      ['deleted', { sandbox: 'deleted-state' }],
      ['running', { sandbox: 'running' }],
      ['pausing', { sandbox: 'stopping' }],
      ['pausing', { sandbox: 'archiving' }],
      ['paused', { sandbox: 'stopped' }],
      ['paused', { sandbox: 'archived' }],
      ['failed', { sandbox: 'failed-start' }],
      ['resuming', { sandbox: 'provisioning' }],
    ];
    const made: [string, string][] = [];
    for (const [want, o] of cases) made.push([want, await browser({ ...o, tag })]);
    const all = await listBrowsers(auth(), query(`status=all&limit=100&metadata[run]=${tag}`));
    const shown = new Map(all.rows.map((b: any) => [b.id, b.status]));
    for (const [want, id] of made) expect([id, shown.get(id)]).toEqual([id, want]);
    for (const s of ['starting', 'running', 'pausing', 'paused', 'resuming', 'failed', 'deleted']) {
      const filtered = (await ids(`status=${s}&limit=100&metadata[run]=${tag}`)).sort();
      expect([s, filtered]).toEqual([s, made.filter(([w]) => w === s).map(([, id]) => id).sort()]);
    }
  });
});

describe('lists show live browsers unless asked for the ended ones', () => {
  dbTest('the default is live only with its total; ended and all show the rest, each with its end', async () => {
    const tag = uniq('active');
    const running = await browser({ tag, sandbox: 'running' });
    const paused = await browser({ tag, sandbox: 'stopped' });
    const starting = await browser({ tag, sandbox: 'none', ready: false, createdAt: new Date(Date.now() - 30_000) });
    const deleted = await browser({ tag, deleted: true, end: { at: new Date(Date.now() - DAY), reason: 'deleted' } });
    const failed = await browser({ tag, failed: true, end: { at: new Date(Date.now() - 2 * DAY), reason: 'failed' } });
    const orphan = await browser({ tag, sandbox: 'deleted-row' });       // not swept yet: ends read from the sandbox

    const live = await listBrowsers(auth(), query(`metadata[run]=${tag}`));
    expect(live.rows.map((b: any) => b.id).sort()).toEqual([running, paused, starting].sort());
    expect(live.total).toBe(3);
    expect(live.rows.every((b: any) => b.ended_at === null && b.end_reason === null)).toBe(true);

    const ended = await listBrowsers(auth(), query(`status=ended&metadata[run]=${tag}`));
    expect(ended.total).toBeUndefined();               // history is counted only when asked
    const byId = new Map(ended.rows.map((b: any) => [b.id, b]));
    expect([...byId.keys()].sort()).toEqual([deleted, failed, orphan].sort());
    expect(byId.get(deleted)).toMatchObject({ status: 'deleted', end_reason: 'deleted' });
    expect(byId.get(failed)).toMatchObject({ status: 'failed', end_reason: 'failed', last_error: 'chromium did not answer' });
    expect(byId.get(orphan)).toMatchObject({ status: 'deleted', end_reason: 'orphaned' });
    expect(new Date(byId.get(failed).ended_at).getTime()).toBeLessThan(Date.now() - DAY);

    const all = await listBrowsers(auth(), query(`status=all&include=total&metadata[run]=${tag}`));
    expect(all.total).toBe(6);

    // A get of an ended browser returns it, with how and when it ended.
    expect(await getBrowser(auth(), deleted)).toMatchObject({ id: deleted, status: 'deleted', end_reason: 'deleted' });
    expect(await getBrowser(auth(), failed)).toMatchObject({ id: failed, status: 'failed', end_reason: 'failed' });

    // The route answers the same, and refuses what it cannot serve.
    const r = await get(`/v1/browsers?metadata[run]=${tag}`);
    expect(r.status).toBe(200);
    expect(r.body.rows.map((b: any) => b.id).sort()).toEqual([running, paused, starting].sort());
    expect(r.body).toMatchObject({ total: 3, has_more: false, next_cursor: null });
    expect((await get('/v1/browsers?status=unresponsive')).status).toBe(400);
  });

  dbTest('profile_id, created_after (inclusive), created_before (exclusive) and metadata narrow the query', async () => {
    const tag = uniq('filters');
    const t0 = new Date('2026-11-20T10:00:00.000Z');
    const a = await browser({ tag, createdAt: t0, profileId: 'bpf_one' });
    const b = await browser({ tag, createdAt: new Date(t0.getTime() + 1), profileId: 'bpf_two' });
    const c = await browser({ tag, createdAt: new Date(t0.getTime() + 2), profileId: 'bpf_one' });
    expect((await ids(`metadata[run]=${tag}&profile_id=bpf_one`)).sort()).toEqual([a, c].sort());
    expect(await ids(`metadata[run]=${tag}&created_after=${t0.toISOString()}&created_before=2026-11-20T10:00:00.002Z`)).toEqual([b, a]);
    expect(await ids(`metadata[run]=${tag}&created_after=2026-11-20T10:00:00.001Z`)).toEqual([c, b]);
    expect(await ids(`metadata[run]=${tag}&profile_id=bpf_none`)).toEqual([]);
  });
});

describe('the cursor pages a list that is changing', () => {
  dbTest('browsers created while a caller pages never repeat or push a row out, across created_at ties', async () => {
    const tag = uniq('paging');
    const base = Date.now() - 2 * 3_600_000;
    const initial: string[] = [];
    // 30 live browsers, one a second, except a run of 5 that share one millisecond and so are
    // ordered by id alone. Newest first they hold places 12-16, so with limit=7 the boundary
    // between pages 2 and 3 (after place 13) cuts through them.
    for (let i = 0; i < 30; i++) {
      const t = i >= 13 && i < 18 ? base + 17_000 : base + i * 1000;
      initial.push(await browser({ tag, createdAt: new Date(t) }));
    }
    const want = (await pg`SELECT id FROM browsers WHERE metadata->>'run' = ${tag} ORDER BY created_at DESC, id DESC`).map((r: any) => r.id);
    expect(want.sort()).toEqual([...initial].sort());
    const order = (await pg`SELECT id FROM browsers WHERE metadata->>'run' = ${tag} ORDER BY created_at DESC, id DESC`).map((r: any) => r.id);

    const seen: string[] = [];
    const added: string[] = [];
    let path = `/v1/browsers?limit=7&metadata[run]=${tag}`;
    for (let page = 0; page < 20; page++) {
      const r = await get(path);
      expect(r.status).toBe(200);
      expect(r.body.rows.length).toBeLessThanOrEqual(7);
      seen.push(...r.body.rows.map((b: any) => b.id));
      // Between pages, three browsers are created: newer than everything listed so far, which
      // would shift an offset by three and show the last three rows of this page again.
      for (let k = 0; k < 3; k++) added.push(await browser({ tag, createdAt: new Date() }));
      if (!r.body.has_more) { expect(r.body.next_cursor).toBeNull(); break; }
      expect(typeof r.body.next_cursor).toBe('string');
      path = `/v1/browsers?limit=7&metadata[run]=${tag}&cursor=${encodeURIComponent(r.body.next_cursor)}`;
    }
    const dupes = seen.filter((id, i) => seen.indexOf(id) !== i);
    expect(dupes).toEqual([]);
    expect(seen).toEqual(order);                                     // every row once, none skipped, in order
    expect(seen.filter((id) => added.includes(id))).toEqual([]);     // nothing created after the first page
    // A fresh first page starts with what was created since.
    expect((await get(`/v1/browsers?limit=3&metadata[run]=${tag}`)).body.rows.map((b: any) => b.id)).toEqual(added.slice(-3).reverse());
  });

  dbTest('the route refuses a tampered cursor, a cursor under other filters, and a cursor with an offset', async () => {
    const tag = uniq('tamper');
    for (let i = 0; i < 3; i++) await browser({ tag, createdAt: new Date(Date.now() - (10 - i) * 1000) });
    const first = await get(`/v1/browsers?limit=1&metadata[run]=${tag}`);
    const c: string = first.body.next_cursor;
    const [, body, sig] = c.split('.');
    const moved = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), t: '2099-01-01T00:00:00.000Z' }))
      .toString('base64url');
    for (const [what, path] of [
      ['an edited position', `/v1/browsers?limit=1&metadata[run]=${tag}&cursor=${encodeURIComponent(`c1.${moved}.${sig}`)}`],
      ['other filters', `/v1/browsers?limit=1&metadata[run]=${tag}&status=all&cursor=${encodeURIComponent(c)}`],
    ] as const) {
      const r = await get(path);
      expect([what, r.status, r.body.code]).toEqual([what, 400, 'invalid_cursor']);
    }
    const both = await get(`/v1/browsers?limit=1&offset=1&metadata[run]=${tag}&cursor=${encodeURIComponent(c)}`);
    expect([both.status, both.body.code]).toEqual([400, 'bad_request']);
    // The untouched cursor serves the second row; a limit change is allowed.
    const second = await get(`/v1/browsers?limit=5&metadata[run]=${tag}&cursor=${encodeURIComponent(c)}`);
    expect(second.body.rows.length).toBe(2);
    expect(second.body.rows[0].id).not.toBe(first.body.rows[0].id);
  });

  dbTest('the legacy offset still pages, with total and has_more as before', async () => {
    const tag = uniq('offset');
    for (let i = 0; i < 5; i++) await browser({ tag, createdAt: new Date(Date.now() - (10 - i) * 1000) });
    const r = await get(`/v1/browsers?limit=2&offset=2&metadata[run]=${tag}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ total: 5, has_more: true });
    expect(r.body.rows).toHaveLength(2);
    const last = await get(`/v1/browsers?limit=2&offset=4&metadata[run]=${tag}`);
    expect(last.body).toMatchObject({ total: 5, has_more: false, next_cursor: null });
  });
});

describe('every way a browser ends is recorded', () => {
  dbTest('DELETE records deleted; a browser that had failed keeps its failure', async () => {
    const tag = uniq('delete');
    const live = await browser({ tag, sandbox: 'none' });
    const before = Date.now();
    await deleteBrowser(auth(), live);
    const r = await row(live);
    expect(r.end_reason).toBe('deleted');
    expect(new Date(r.ended_at).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(r.deleted_at).not.toBeNull();
    expect(await ids(`metadata[run]=${tag}`)).toEqual([]);
    expect((await listBrowsers(auth(), query(`status=ended&metadata[run]=${tag}`))).rows[0]).toMatchObject({ id: live, end_reason: 'deleted' });

    const failedAt = new Date(Date.now() - DAY);
    const failed = await browser({ tag, sandbox: 'none', failed: true, end: { at: failedAt, reason: 'failed' } });
    await deleteBrowser(auth(), failed);
    const f = await row(failed);
    expect([f.end_reason, new Date(f.ended_at).getTime()]).toEqual(['failed', failedAt.getTime()]);
    expect(f.deleted_at).not.toBeNull();
  });

  dbTest('the sweep records an interrupted create as failed, and ends an older build marked without one', async () => {
    const tag = uniq('sweep');
    const interrupted = await browser({ tag, sandbox: 'none', ready: false, createdAt: new Date(Date.now() - 20 * 60_000) });
    const withSandbox = await browser({ tag, sandbox: 'running', ready: false, createdAt: new Date(Date.now() - 20 * 60_000) });
    const withTagged = await browser({ tag, sandbox: 'none', taggedSandbox: true, ready: false, createdAt: new Date(Date.now() - 20 * 60_000) });
    const young = await browser({ tag, sandbox: 'none', ready: false, createdAt: new Date(Date.now() - 60_000) });
    // As a build from before this change left them: a marker, no end.
    const oldFailed = await browser({ tag, sandbox: 'none', failed: true });
    const oldDeleted = await browser({ tag, sandbox: 'none', deleted: true });
    const oldOrphan = await browser({ tag, sandbox: 'deleted-row', deleted: true, lastError: ORPHAN_REASON });

    const out = await recordUnrecordedEnds();
    expect(out.interrupted).toContain(interrupted);
    for (const id of [withSandbox, withTagged, young]) expect(out.interrupted).not.toContain(id);
    expect(await row(interrupted)).toMatchObject({ end_reason: 'failed', last_error: 'browser creation was interrupted before Chromium was ready' });
    for (const id of [withSandbox, withTagged, young]) expect((await row(id)).ended_at).toBeNull();
    expect((await row(oldFailed)).end_reason).toBe('failed');
    expect((await row(oldDeleted)).end_reason).toBe('deleted');
    expect((await row(oldOrphan)).end_reason).toBe('orphaned');
    expect(new Date((await row(oldFailed)).ended_at).getTime()).toBe(new Date((await row(oldFailed)).failed_at).getTime());
    // A second pass finds nothing left to record.
    const again = await recordUnrecordedEnds();
    for (const id of [interrupted, oldFailed, oldDeleted, oldOrphan]) {
      expect(again.interrupted).not.toContain(id);
      expect(again.recorded).not.toContain(id);
    }
  });

  dbTest('the database refuses an end without its reason, or on a browser not marked failed or deleted', async () => {
    const id = await browser({ sandbox: 'none' });
    const refusal = async (run: () => Promise<unknown>) => { try { await run(); return 'accepted'; } catch (e) { return String((e as Error).message); } };
    expect(await refusal(() => pg`UPDATE browsers SET ended_at = now() WHERE id = ${id}`)).toContain('browsers_end_ck');
    expect(await refusal(() => pg`UPDATE browsers SET ended_at = now(), end_reason = 'deleted' WHERE id = ${id}`)).toContain('browsers_end_ck');
    expect((await row(id)).ended_at).toBeNull();
  });
});

describe('ended browsers are purged after the retention window', () => {
  dbTest('a row past retention goes once nothing outlives it; anything newer or still holding a sandbox stays', async () => {
    const tag = uniq('purge');
    const old = new Date(Date.now() - ENDED_RETENTION_MS - DAY);
    const recent = new Date(Date.now() - ENDED_RETENTION_MS + DAY);
    const goneSandbox = await browser({ tag, sandbox: 'deleted-row', deleted: true, end: { at: old, reason: 'deleted' } });
    const noSandbox = await browser({ tag, sandbox: 'none', failed: true, end: { at: old, reason: 'failed' } });
    const stateDeleted = await browser({ tag, sandbox: 'deleted-state', deleted: true, end: { at: old, reason: 'orphaned' } });
    const young = await browser({ tag, sandbox: 'deleted-row', deleted: true, end: { at: recent, reason: 'deleted' } });
    const liveSandbox = await browser({ tag, sandbox: 'running', failed: true, end: { at: old, reason: 'failed' } });
    const missingRow = await browser({ tag, sandbox: 'missing', deleted: true, end: { at: old, reason: 'deleted' } });
    const tagged = await browser({ tag, sandbox: 'none', taggedSandbox: true, failed: true, end: { at: old, reason: 'failed' } });
    const alive = await browser({ tag, sandbox: 'running', createdAt: new Date(Date.now() - 90 * DAY) });

    // Inside the window everything is still readable.
    expect(await getBrowser(auth(), goneSandbox)).toMatchObject({ status: 'deleted', end_reason: 'deleted' });

    const purged = await purgeEndedBrowsers();
    expect(purged.filter((id) => id.includes('brw_list')).sort()).toEqual(expect.arrayContaining([goneSandbox, noSandbox, stateDeleted].sort()));
    for (const id of [young, liveSandbox, missingRow, tagged, alive]) expect(purged).not.toContain(id);
    for (const id of [goneSandbox, noSandbox, stateDeleted]) {
      expect(await row(id)).toBeUndefined();
      await expect(getBrowser(auth(), id)).rejects.toMatchObject({ status: 404 });
    }
    expect((await ids(`status=all&metadata[run]=${tag}`)).sort()).toEqual([young, liveSandbox, missingRow, tagged, alive].sort());
    expect(await purgeEndedBrowsers()).not.toContain(young);
  });
});
