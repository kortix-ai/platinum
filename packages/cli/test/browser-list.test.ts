// `pt browser list` and `pt browser profile list` against a stub API. A table is one page and
// says so when it is not the whole list, with the flag for the next page: the cursor (or the
// legacy --offset when one was given). --all follows the cursor to the end, --status picks
// which browsers, and a list of ended browsers shows how each ended.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const TOTAL = 120;
const id = (i: number) => `brw_01JQXY7Z8Q00000000000${String(i).padStart(5, '0')}`;
const row = (i: number, status = 'running') => ({ id: id(i), name: null, status, region: 'eu-west', end_reason: status === 'deleted' ? 'deleted' : null });

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const seen: Record<string, string>[] = [];

// GET /v1/browsers over TOTAL rows: keyset pages by `cursor` ("c:<index of the last row>"), or
// the legacy `offset`; `status=ended` lists two deleted browsers and counts nothing.
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      const q = Object.fromEntries(u.searchParams);
      if (u.pathname === '/v1/browsers/profiles') return Response.json({ rows: [], total: 2, has_more: false });
      if (u.pathname !== '/v1/browsers') return Response.json({ error: 'no route' }, { status: 404 });
      seen.push(q);
      if (q.status === 'ended') return Response.json({ rows: [row(900, 'deleted'), row(901, 'deleted')], has_more: false, next_cursor: null });
      const limit = Number(q.limit ?? '50');
      const from = q.cursor ? Number(q.cursor.slice(2)) + 1 : Number(q.offset ?? '0');
      const rows = Array.from({ length: Math.max(0, Math.min(limit, TOTAL - from)) }, (_, i) => row(from + i));
      const more = from + rows.length < TOTAL;
      return Response.json({
        rows, total: TOTAL, has_more: more, next_cursor: more ? `c:${from + rows.length - 1}` : null,
        ...(q.regions === 'all' ? { regions: { asked: ['us-east'], unavailable: [{ region: 'us-east', error: '503' }] } } : {}),
      });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

async function pt(args: string[], output = 'table'): Promise<{ out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: output },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`pt exited ${code}: ${err}`);
  return { out, err };
}

describe('pt browser list paging', () => {
  test('a table that is not the whole list says so, with the cursor of the next page', async () => {
    const { out, err } = await pt(['browser', 'list', '--limit', '50']);
    expect(err).toContain('showing 50 of 120; next page: --cursor c:49 (or --all for every page)');
    // stdout stays the table alone, so it still pipes.
    expect(out).not.toContain('showing');
    expect(out.trim().split('\n').length).toBe(51);
  });

  test('--cursor continues from it, and the last page says nothing', async () => {
    const { out, err } = await pt(['browser', 'list', '--limit', '50', '--cursor', 'c:49']);
    expect(out).toContain(id(50));
    expect(err).toContain('next page: --cursor c:99');
    const last = await pt(['browser', 'list', '--limit', '50', '--cursor', 'c:99']);
    expect(last.err).not.toContain('showing');
  });

  test('the legacy --offset still pages, and its hint counts from the page asked for', async () => {
    const { err } = await pt(['browser', 'list', '--limit', '50', '--offset', '50']);
    expect(err).toContain('showing 50 of 120; next page: --offset 100');
  });

  test('--all follows the cursor to the end and says how many', async () => {
    seen.length = 0;
    const { out, err } = await pt(['browser', 'list', '--all', '--limit', '50']);
    const ids = out.trim().split('\n').slice(1).map((l) => l.split(/\s+/)[0]);
    expect(ids).toHaveLength(TOTAL);
    expect(new Set(ids).size).toBe(TOTAL);
    expect(ids[0]).toBe(id(0));
    expect(ids[TOTAL - 1]).toBe(id(TOTAL - 1));
    expect(seen.map((q) => q.cursor ?? null)).toEqual([null, 'c:49', 'c:99']);
    expect(err).toContain('120 of 120 browsers');
    expect(err).not.toContain('next page');
  });

  test('--all as JSON is one list of every row', async () => {
    const { out } = await pt(['browser', 'list', '--all', '--limit', '100'], 'json');
    const body = JSON.parse(out);
    expect(body.rows).toHaveLength(TOTAL);
    expect(body).toMatchObject({ has_more: false, next_cursor: null, total: TOTAL });
  });

  test('--status is sent as given, and ended browsers show how they ended', async () => {
    seen.length = 0;
    const { out } = await pt(['browser', 'list', '--status', 'ended']);
    expect(seen[0]).toMatchObject({ status: 'ended' });
    expect(out.split('\n')[0]).toContain('ENDED');
    expect(out).toMatch(new RegExp(`${id(900)}\\s+-\\s+deleted\\s+eu-west\\s+deleted`));
  });

  test('JSON output carries total, has_more and next_cursor itself and adds no note', async () => {
    const { out, err } = await pt(['browser', 'list', '--limit', '50'], 'json');
    expect(JSON.parse(out)).toMatchObject({ total: 120, has_more: true, next_cursor: 'c:49' });
    expect(err).not.toContain('showing');
  });

  test('a region that did not answer is named', async () => {
    const { err } = await pt(['browser', 'list', '--limit', '200', '--regions', 'all']);
    expect(err).toContain('not listed: us-east did not answer');
  });

  test('a short profile list says nothing', async () => {
    const { err } = await pt(['browser', 'profile', 'list']);
    expect(err).not.toContain('showing');
  });
});
