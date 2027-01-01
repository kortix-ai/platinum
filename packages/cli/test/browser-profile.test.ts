// `pt browser profile …` and `save-profile` against a stub API: the request
// bodies sent, the 0600 download file, and that a save never prints a value.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BRW = 'brw_01JQXY7Z8Q0000000000000001';
const BPF = 'bpf_01JQXY7Z8Q0000000000000001';
const STATE = { cookies: [{ name: 'sid', value: 'SECRET-COOKIE', domain: 'example.com', path: '/' }], origins: [] };
const PROFILE = { id: BPF, name: 'p', cookie_count: 1, origins: ['https://example.com'], state_bytes: 99, saved_at: '2026-11-18T00:00:00Z', created_at: '2026-11-18T00:00:00Z', updated_at: '2026-11-18T00:00:00Z' };

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const seen: { method: string; path: string; body: any }[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      const body = req.method === 'GET' || req.method === 'DELETE' ? undefined : await req.json();
      seen.push({ method: req.method, path: p, body });
      if (p === '/v1/browsers' && req.method === 'POST') return Response.json({ id: BRW, cdp_url: 'wss://x' }, { status: 201 });
      if (p === `/v1/browsers/profiles/${BPF}/state` && req.method === 'GET') return Response.json(STATE);
      if (p === `/v1/browsers/profiles/${BPF}/state` && req.method === 'PUT') return Response.json(PROFILE);
      if (p === `/v1/browsers/${BRW}/save-profile`) return Response.json(PROFILE);
      return Response.json({ error: 'no route', path: p }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

async function pt(args: string[]): Promise<string> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`pt exited ${code}: ${err}`);
  return out;
}

describe('pt browser profiles', () => {
  test('create --browser-profile sends profile_id', async () => {
    seen.length = 0;
    await pt(['browser', 'create', '--browser-profile', BPF]);
    expect(seen[0].body).toEqual({ profile_id: BPF });
  });

  test('create --headful asks for a headful browser', async () => {
    seen.length = 0;
    await pt(['browser', 'create', '--headful', '--browser-profile', BPF]);
    expect(seen[0].body).toEqual({ headful: true, profile_id: BPF });
  });

  test('create --start-url sends start_url; a non-http one is refused before any request', async () => {
    seen.length = 0;
    await pt(['browser', 'create', '--browser-profile', BPF, '--start-url', 'https://example.com/login']);
    expect(seen[0].body).toEqual({ start_url: 'https://example.com/login', profile_id: BPF });
    seen.length = 0;
    await expect(pt(['browser', 'create', '--start-url', 'file:///etc/passwd'])).rejects.toThrow('--start-url must be an http or https URL');
    expect(seen).toEqual([]);
  });

  test('save-profile --require-origins --min-cookies sends the guard', async () => {
    seen.length = 0;
    await pt(['browser', 'save-profile', BRW, BPF, '--require-origins', 'https://example.com, https://accounts.example.com', '--min-cookies', '2']);
    expect(seen[0].body).toEqual({ profile_id: BPF, require_origins: ['https://example.com', 'https://accounts.example.com'], min_cookies: 2 });
  });

  test('upload PUTs the storageState file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-bpf-'));
    const f = join(dir, 'state.json');
    writeFileSync(f, JSON.stringify(STATE));
    seen.length = 0;
    await pt(['browser', 'profile', 'upload', BPF, f]);
    expect(seen[0]).toMatchObject({ method: 'PUT', path: `/v1/browsers/profiles/${BPF}/state`, body: STATE });
  });

  test('download to - writes to stdout, not to a file of that name', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'pt-dash-'));
    const p = Bun.spawn([process.execPath, MAIN, 'browser', 'profile', 'download', BPF, '-', '--api-url', apiUrl], { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test' } });
    expect([JSON.parse(await new Response(p.stdout).text()), await p.exited, readdirSync(cwd)]).toEqual([STATE, 0, []]);
  });

  test('--require-origins repeats', async () => {
    seen.length = 0;
    await pt(['browser', 'save-profile', BRW, BPF, '--require-origins', 'https://a.example', '--require-origins', 'https://b.example,https://c.example']);
    expect(seen[0].body).toEqual({ profile_id: BPF, require_origins: ['https://a.example', 'https://b.example', 'https://c.example'] });
  });

  test('a create with a flag or a word it does not know starts nothing', async () => {
    seen.length = 0;
    for (const args of [['credential', 'shop', '--password', 'x'], ['--nme', 'x'], ['--name', 'x', 'y'], ['--password', 'x']]) await expect(pt(['browser', 'create', ...args])).rejects.toThrow('pt exited 1');
    expect(seen).toEqual([]);
  });

  test('download writes the state with mode 0600', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'pt-bpf-')), 'out.json');
    await pt(['browser', 'profile', 'download', BPF, f]);
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual(STATE);
    if (process.platform !== 'win32') expect(statSync(f).mode & 0o777).toBe(0o600);
  });

  test('save-profile prints counts and origins, never a value', async () => {
    seen.length = 0;
    const out = await pt(['browser', 'save-profile', BRW, BPF]);
    expect(seen[0].body).toEqual({ profile_id: BPF });
    expect(out).toContain('1 cookies');
    expect(out).toContain('https://example.com');
    expect(out).not.toContain('SECRET');
  });
});
