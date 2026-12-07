// `pt browser … --full`, `profile upload|download --archive`, `profile versions` and `profile
// rollback` against a stub API: the bodies and raw bytes each command sends, and what it writes.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BPF = 'bpf_01JQXY7Z8Q0000000000000002';
const ARCHIVE = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 9, 8, 7, 6]);
const VERSION = { version: 3, bytes: 8, unpacked_bytes: 10240, files: 120, chromium_version: '155.0.8059.84', sha256: 'ab', source: 'capture', browser_id: 'brw_1', saved_at: '2026-12-02T00:00:00Z' };
const PROFILE = { id: BPF, name: 'p', format: 'full', archive: VERSION, cookie_count: 0, origins: [], state_bytes: 0, saved_at: null, exportable: true, metadata: {}, created_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:00:00Z' };

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const seen: { method: string; path: string; type: string | null; body: any; raw?: Uint8Array }[] = [];
const dir = mkdtempSync(join(tmpdir(), 'pt-cli-full-'));

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const type = req.headers.get('content-type');
      if (u.pathname.endsWith('/archive') && req.method === 'PUT') {
        seen.push({ method: req.method, path: u.pathname, type, body: null, raw: new Uint8Array(await req.arrayBuffer()) });
        return Response.json(PROFILE);
      }
      const body = req.method === 'GET' || req.method === 'DELETE' ? undefined : await req.json();
      seen.push({ method: req.method, path: u.pathname, type, body });
      if (u.pathname.endsWith('/archive')) return new Response(ARCHIVE, { headers: { 'content-type': 'application/zstd' } });
      if (u.pathname.endsWith('/versions')) return Response.json({ id: BPF, format: 'full', current: 3, versions: [VERSION, { ...VERSION, version: 2 }] });
      if (u.pathname.endsWith('/save-profile')) return Response.json({ ...PROFILE, chromium_restarted: true });
      return Response.json(PROFILE, { status: req.method === 'POST' && u.pathname === '/v1/browsers/profiles' ? 201 : 200 });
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

describe('pt browser full profiles', () => {
  test('profile create --full and save-profile --full send the format; the save says Chromium restarted', async () => {
    seen.length = 0;
    expect((await pt(['browser', 'profile', 'create', 'work', '--full'])).code).toBe(0);
    const r = await pt(['browser', 'save-profile', 'brw_1', BPF, '--full', '--service-worker-cache']);
    expect(r.code).toBe(0);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(['POST /v1/browsers/profiles', 'POST /v1/browsers/brw_1/save-profile']);
    expect(seen[0].body).toEqual({ name: 'work', format: 'full' });
    expect(seen[1].body).toEqual({ profile_id: BPF, format: 'full', service_worker_cache: true });
    expect(r.out).toContain(`${BPF}: full profile version 3, 8 bytes (120 files, Chromium 155.0.8059.84)`);
    expect(r.out).toContain('Chromium was restarted');
  });

  test('profile upload --archive sends the file raw; download --archive writes it back with mode 0600', async () => {
    seen.length = 0;
    const src = join(dir, 'in.tar.zst');
    writeFileSync(src, ARCHIVE);
    expect((await pt(['browser', 'profile', 'upload', BPF, src, '--archive'])).code).toBe(0);
    expect(seen[0].path).toBe(`/v1/browsers/profiles/${BPF}/archive`);
    expect(seen[0].type).toBe('application/octet-stream');
    expect(Array.from(seen[0].raw!)).toEqual(Array.from(ARCHIVE));
    const out = join(dir, 'out.tar.zst');
    expect((await pt(['browser', 'profile', 'download', BPF, out, '--archive'])).code).toBe(0);
    expect(Array.from(readFileSync(out))).toEqual(Array.from(ARCHIVE));
    expect(statSync(out).mode & 0o777).toBe(0o600);
  });

  test('profile versions marks the current one; rollback sends the version and refuses a non-number', async () => {
    seen.length = 0;
    const v = await pt(['browser', 'profile', 'versions', BPF]);
    expect(v.code).toBe(0);
    expect(v.out).toMatch(/3 \*/);
    expect((await pt(['browser', 'profile', 'rollback', BPF, '2'])).code).toBe(0);
    expect(seen[1]).toMatchObject({ method: 'POST', path: `/v1/browsers/profiles/${BPF}/rollback`, body: { version: 2 } });
    const bad = await pt(['browser', 'profile', 'rollback', BPF, 'two']);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain('expected a positive integer');
  });
});
