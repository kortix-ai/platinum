// `pt browser create --persist` and `pt browser load-profile` against a stub API: the bodies each
// command sends, what it prints, and the refusal of --persist without a profile.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BPF = 'bpf_01JQXY7Z8Q0000000000000003';
const STATE_PROFILE = { id: BPF, name: 'p', format: 'state', archive: null, cookie_count: 2, origins: ['https://a.example'], state_bytes: 10, saved_at: null, exportable: true, metadata: {}, created_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-03T00:00:00Z' };
const FULL_PROFILE = { ...STATE_PROFILE, format: 'full', cookie_count: 0, origins: [], archive: { version: 4, bytes: 9, files: 3, chromium_version: '155.0.8059.84' } };

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let full = false;
const seen: { method: string; path: string; body: any }[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      seen.push({ method: req.method, path: u.pathname, body: req.method === 'GET' || req.method === 'DELETE' ? undefined : await req.json() });
      if (u.pathname.endsWith('/lease')) return Response.json({ ...STATE_PROFILE, exclusive_browser_id: null });
      if (u.pathname.endsWith('/load-profile')) return Response.json(full ? { ...FULL_PROFILE, chromium_restarted: true } : { ...STATE_PROFILE, chromium_restarted: false });
      return Response.json({ id: 'brw_1', status: 'running', cdp_url: 'wss://cdp.example/x?t=secret', persist: true, profile_id: BPF }, { status: 201 });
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

describe('pt browser persist and load-profile', () => {
  test('create --persist sends persist beside the profile; without --browser-profile it is refused before any request', async () => {
    seen.length = 0;
    const r = await pt(['browser', 'create', '--browser-profile', BPF, '--persist']);
    expect(r.code).toBe(0);
    expect(seen).toEqual([{ method: 'POST', path: '/v1/browsers', body: { profile_id: BPF, persist: true } }]);
    seen.length = 0;
    const bad = await pt(['browser', 'create', '--persist']);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain('--persist needs --browser-profile');
    expect(seen).toEqual([]);
  });

  test('load-profile posts the profile id and prints counts; a full load says Chromium restarted', async () => {
    seen.length = 0;
    full = false;
    const r = await pt(['browser', 'load-profile', 'brw_1', BPF]);
    expect(r.code).toBe(0);
    expect(seen).toEqual([{ method: 'POST', path: '/v1/browsers/brw_1/load-profile', body: { profile_id: BPF } }]);
    expect(r.out).toContain(`${BPF}: 2 cookies, 1 origins (https://a.example)`);
    full = true;
    const f = await pt(['browser', 'load-profile', 'brw_1', BPF]);
    expect(f.out).toContain(`${BPF}: full profile version 4`);
    expect(f.out).toContain('Chromium was restarted to load the profile');
    const bad = await pt(['browser', 'load-profile', 'brw_1', '../x']);
    expect(bad.code).not.toBe(0);
  });

  test('profile release takes the lease back', async () => {
    seen.length = 0;
    const r = await pt(['browser', 'profile', 'release', BPF]);
    expect(r.code).toBe(0);
    expect(seen).toEqual([{ method: 'DELETE', path: `/v1/browsers/profiles/${BPF}/lease`, body: undefined }]);
    expect(r.err + r.out).toContain(`released ${BPF}`);
  });
});
