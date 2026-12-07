// `pt browser … --metadata k=v`, `--sealed` and `profile seal` against a stub API:
// the tags a create sends, the metadata[key]=value query a list sends, and the
// PATCH that seals a profile.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BPF = 'bpf_01JQXY7Z8Q0000000000000001';
const PROFILE = { id: BPF, name: 'p', cookie_count: 0, origins: [], state_bytes: 0, saved_at: null, exportable: false, metadata: { owner: 'u1' }, created_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:00:00Z' };

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const seen: { method: string; path: string; query: Record<string, string>; body: any }[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const body = req.method === 'GET' || req.method === 'DELETE' ? undefined : await req.json();
      seen.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body });
      if (u.pathname === '/v1/browsers' && req.method === 'POST') return Response.json({ id: 'brw_1', cdp_url: 'wss://x' }, { status: 201 });
      if (u.pathname === '/v1/browsers' || u.pathname === '/v1/browsers/profiles') {
        if (req.method === 'POST') return Response.json(PROFILE, { status: 201 });
        return Response.json({ rows: [], total: 0, has_more: false });
      }
      if (u.pathname === `/v1/browsers/profiles/${BPF}` && req.method === 'PATCH') return Response.json(PROFILE);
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

describe('pt browser metadata and sealed profiles', () => {
  test('create --metadata sends every pair; a value may hold "="', async () => {
    seen.length = 0;
    expect((await pt(['browser', 'create', '--metadata', 'owner=u1', '--metadata', 'q=a=b'])).code).toBe(0);
    expect(seen[0].body).toEqual({ metadata: { owner: 'u1', q: 'a=b' } });
  });

  test('list --metadata filters with metadata[key]=value', async () => {
    seen.length = 0;
    expect((await pt(['browser', 'list', '--metadata', 'owner=u1', '--metadata', 'team=t'])).code).toBe(0);
    expect(seen[0]).toMatchObject({ method: 'GET', path: '/v1/browsers', query: { 'metadata[owner]': 'u1', 'metadata[team]': 't' } });
    seen.length = 0;
    expect((await pt(['browser', 'profile', 'list', '--metadata', 'owner=u1'])).code).toBe(0);
    expect(seen[0]).toMatchObject({ method: 'GET', path: '/v1/browsers/profiles', query: { 'metadata[owner]': 'u1' } });
  });

  test('profile create --sealed --metadata asks for a non-exportable, tagged profile', async () => {
    seen.length = 0;
    expect((await pt(['browser', 'profile', 'create', 'work', '--sealed', '--metadata', 'owner=u1'])).code).toBe(0);
    expect(seen[0].body).toEqual({ name: 'work', exportable: false, metadata: { owner: 'u1' } });
  });

  test('profile seal PATCHes exportable: false', async () => {
    seen.length = 0;
    const r = await pt(['browser', 'profile', 'seal', BPF]);
    expect(r.code).toBe(0);
    expect(seen[0]).toMatchObject({ method: 'PATCH', path: `/v1/browsers/profiles/${BPF}`, body: { exportable: false } });
  });

  test('a --metadata without key=value is refused before any request', async () => {
    seen.length = 0;
    for (const bad of ['owner', '=u1', 'owner=']) {
      const r = await pt(['browser', 'list', '--metadata', bad]);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain('expected key=value');
    }
    expect(seen).toEqual([]);
  });
});
