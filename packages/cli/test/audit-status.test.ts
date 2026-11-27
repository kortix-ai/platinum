// `pt audit list --status` takes ok, denied or error. The API drops any other value
// from the filter (apps/api/src/api/audit.ts), so `--status bogus` listed every event
// as if no filter had been asked for (docs e2e run, 2026-11-27).
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let queries: URLSearchParams[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === '/v1/audit') { queries.push(u.searchParams); return Response.json({ rows: [] }); }
      return Response.json({ error: 'no route', path: u.pathname }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server?.stop(true));

async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

describe('pt audit list --status', () => {
  test('an unknown status is refused with the valid ones, before any request', async () => {
    queries = [];
    const r = await pt(['audit', 'list', '--status', 'bogus']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('bogus');
    expect(r.err).toContain('ok, denied, error');
    expect(queries).toHaveLength(0);
  });

  test('ok, denied and error reach the API', async () => {
    for (const s of ['ok', 'denied', 'error']) {
      queries = [];
      const r = await pt(['audit', 'list', '--status', s]);
      expect(r.code).toBe(0);
      expect(queries[0].get('status')).toBe(s);
    }
  });
});
