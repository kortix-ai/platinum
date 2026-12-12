// `pt browser list` and `pt browser profile list` print one page. Before this, a table
// stopped at the page size (50) without a word, so a running browser past it was invisible.
// Now a table that is not the whole list says so on stderr, with the flag for the next page.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const row = (i: number) => ({ id: `brw_01JQXY7Z8Q00000000000${String(i).padStart(5, '0')}`, name: null, status: 'running', region: 'eu-west' });

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      const limit = Number(u.searchParams.get('limit') ?? '50');
      const offset = Number(u.searchParams.get('offset') ?? '0');
      const total = u.pathname === '/v1/browsers' ? 120 : 2;
      if (u.pathname !== '/v1/browsers' && u.pathname !== '/v1/browsers/profiles') return Response.json({ error: 'no route' }, { status: 404 });
      const rows = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => row(offset + i));
      return Response.json({ rows, total, has_more: offset + rows.length < total });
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
  test('a table that is not the whole list says so, with the next offset', async () => {
    const { out, err } = await pt(['browser', 'list', '--limit', '50']);
    expect(err).toContain('showing 50 of 120; next page: --offset 50');
    // stdout stays the table alone, so it still pipes.
    expect(out).not.toContain('showing');
  });

  test('the next offset counts from the page asked for', async () => {
    const { err } = await pt(['browser', 'list', '--limit', '50', '--offset', '50']);
    expect(err).toContain('showing 50 of 120; next page: --offset 100');
  });

  test('the last page says nothing', async () => {
    const { err } = await pt(['browser', 'list', '--limit', '50', '--offset', '100']);
    expect(err).not.toContain('showing');
  });

  test('JSON output carries total and has_more itself and adds no note', async () => {
    const { out, err } = await pt(['browser', 'list', '--limit', '50'], 'json');
    expect(JSON.parse(out)).toMatchObject({ total: 120, has_more: true });
    expect(err).not.toContain('showing');
  });

  test('a short profile list says nothing', async () => {
    const { err } = await pt(['browser', 'profile', 'list']);
    expect(err).not.toContain('showing');
  });
});
