// Offline tests for `pt vol convert`: the requests it makes against a throwaway
// server, and its exit code. A target the API does not name never reaches the wire.
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const VOL = { id: 'vol_01J0000000000000000000000A', name: 'data', temporary: false, head_commit_id: 'vc_1', type: 'block', sync_mode: 'drive' };

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let seen: Array<{ method: string; path: string; body: any }> = [];
/** What GET …/convert answers, in turn (the last one repeats). */
let states: any[] = [];
let refuse: { status: number; code: string } | null = null;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith('/v1/')) return new Response(null, { status: 404 });
      const body = req.method === 'POST' ? await req.json().catch(() => null) : null;
      seen.push({ method: req.method, path: url.pathname, body });
      if (url.pathname === '/v1/volumes/data') return Response.json(VOL);
      if (url.pathname === `/v1/volumes/${VOL.id}/convert`) {
        if (req.method === 'GET') return Response.json(states.length > 1 ? states.shift() : states[0]);
        if (refuse) return Response.json({ code: refuse.code, error: 'refused' }, { status: refuse.status });
        if (body?.dry_run) return Response.json({ dry_run: true, volume_id: VOL.id, to: 'shared', eligible: true, logical_bytes: 3, file_count: 1 });
        return Response.json({ id: 'vcr_1', volume_id: VOL.id, to: body?.to, state: 'running', result: null }, { status: 202 });
      }
      return Response.json({ code: 'not_found', error: 'no' }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));
beforeEach(() => { seen = []; states = [{ volume_id: VOL.id, state: 'none', type: 'block' }]; refuse = null; });

async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'json' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}
const calls = () => seen.filter((s) => s.path.endsWith('/convert')).map((s) => [s.method, s.body]);

describe('pt vol convert', () => {
  test('no target reads the latest move', async () => {
    const r = await pt(['vol', 'convert', 'data']);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out).state).toBe('none');
    expect(calls()).toEqual([['GET', null]]);
  });

  test('--dry-run sends dry_run and starts nothing', async () => {
    const r = await pt(['vol', 'convert', 'data', 'shared', '--dry-run']);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out).eligible).toBe(true);
    expect(calls()).toEqual([['POST', { to: 'shared', dry_run: true }]]);
  });

  test('shared starts a run; --wait polls until it ends and exits 0 when converted', async () => {
    states = [{ id: 'vcr_1', volume_id: VOL.id, state: 'running', result: null }, { id: 'vcr_1', volume_id: VOL.id, state: 'done', result: 'converted', live_mounts: 1, pause_ms: 900, type: 'sharedfs' }];
    const r = await pt(['vol', 'convert', 'data', 'shared', '--wait']);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ state: 'done', result: 'converted' });
    expect(calls()).toEqual([['POST', { to: 'shared' }], ['GET', null], ['GET', null]]);
  }, 30_000);

  test('--wait exits 1 when the move ends without converting', async () => {
    states = [{ id: 'vcr_1', volume_id: VOL.id, state: 'done', result: 'busy', step: 'fence', detail: 'a process holds it', type: 'block' }];
    const r = await pt(['vol', 'convert', 'data', 'shared', '--wait']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).result).toBe('busy');
  }, 30_000);

  test('block starts a run the other way', async () => {
    const r = await pt(['vol', 'convert', 'data', 'block']);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ to: 'block', state: 'running' });
    expect(calls()).toEqual([['POST', { to: 'block' }]]);
  });

  test('a refusal exits non-zero with its code; an unknown target never reaches the wire', async () => {
    refuse = { status: 409, code: 'not_drive_mode' };
    const r = await pt(['vol', 'convert', 'data', 'shared']);
    expect(r.code).not.toBe(0);
    expect(r.out + r.err).toContain('not_drive_mode');
    seen = [];
    const b = await pt(['vol', 'convert', 'data', 'ext4']);
    expect(b.code).not.toBe(0);
    expect(calls()).toEqual([]);
  });
});
