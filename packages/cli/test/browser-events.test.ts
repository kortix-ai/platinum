// `pt browser events [id]`: one browser's lifecycle events, or every browser's, oldest first.
// A table that is not the last page says so on stderr, with the cursor for the next one.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BID = 'brw_01JQXY7Z8Q0000000000000001';
const ev = (seq: number, type: string, status: string, extra: Record<string, unknown> = {}) => ({
  id: `bev_01JQXY7Z8Q00000000000000${String(seq).padStart(2, '0')}`, type, browser_id: BID, org_id: 'org_1', status,
  sandbox_id: 'sbx_1', region: 'eu-west', seq, occurred_at: `2026-12-02T10:00:0${seq}.000Z`, ...extra,
});
const seen: string[] = [];

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      seen.push(`${u.pathname}?${u.searchParams}`);
      if (u.pathname === `/v1/browsers/${BID}/events`) {
        const more = !u.searchParams.get('cursor');
        return Response.json({
          rows: more ? [ev(1, 'browser.created', 'starting'), ev(2, 'browser.failed', 'failed', { reason: 'the browser sandbox failed to start' })] : [],
          has_more: more, next_cursor: more ? 'CUR2' : null, retention_days: 7,
        });
      }
      if (u.pathname === '/v1/browsers/events') return Response.json({ rows: [ev(1, 'browser.created', 'starting')], has_more: false, next_cursor: null, retention_days: 7 });
      return Response.json({ error: 'no route' }, { status: 404 });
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

describe('pt browser events', () => {
  test('one browser: a table of its events with the reason, and the cursor for the next page on stderr', async () => {
    const { out, err } = await pt(['browser', 'events', BID, '--limit', '2', '--since', '2026-12-01T00:00:00Z']);
    expect(out).toContain('browser.created');
    expect(out).toContain('browser.failed');
    expect(out).toContain('the browser sandbox failed to start');
    expect(out).not.toContain('CUR2');
    expect(err).toContain('next page: --cursor CUR2');
    expect(seen.at(-1)).toBe(`/v1/browsers/${BID}/events?limit=2&since=2026-12-01T00%3A00%3A00Z`);
  });

  test('the last page says nothing more, and --cursor is passed through', async () => {
    const { err } = await pt(['browser', 'events', BID, '--cursor', 'CUR2']);
    expect(err).not.toContain('next page');
    expect(seen.at(-1)).toBe(`/v1/browsers/${BID}/events?cursor=CUR2`);
  });

  test('without an id it reads every browser\'s events; JSON output is the page itself', async () => {
    const { out } = await pt(['browser', 'events'], 'json');
    expect(JSON.parse(out)).toMatchObject({ rows: [{ type: 'browser.created', seq: 1 }], has_more: false, next_cursor: null });
    expect(seen.at(-1)).toBe('/v1/browsers/events?');
  });

  test('an id that is not one is refused before any request', async () => {
    const before = seen.length;
    await expect(pt(['browser', 'events', '../x'])).rejects.toThrow();
    expect(seen.length).toBe(before);
  });
});
