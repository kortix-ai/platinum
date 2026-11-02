// PTXP exists only for an org that has it (src/commands/box/gate.ts, GET
// /v1/auth/me features.ptxpEnabled). Runs the real CLI against a stand-in
// control plane, with HOME and XDG_CONFIG_HOME in a temporary directory: for
// an org without PTXP, `pt box …` and `ptxp …` stop before any other request
// and `ptxp login` stores nothing; for an org with it, nothing changes.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let enabled: boolean | undefined = false;
let seen: string[] = [];
let server: ReturnType<typeof Bun.serve>;
let dir = '';
const KEY = 'pt_live_ptxpgatetest';

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      seen.push(`${req.method} ${u.pathname}`);
      if (req.headers.get('authorization') !== `Bearer ${KEY}`) return Response.json({ error: 'unauthorized' }, { status: 401 });
      if (u.pathname === '/v1/auth/me') {
        return Response.json({ orgId: 'org_test', activeOrg: { id: 'org_test', name: 'Acme' }, user: { email: 'a@b.c' }, features: enabled === undefined ? {} : { ptxpEnabled: enabled } });
      }
      if (u.pathname === '/v1/sandboxes') return Response.json({ data: [], items: [] });
      return Response.json({ error: 'no such route', code: 'not_found' }, { status: 404 });
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => {
  seen = [];
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(join(tmpdir(), 'pt-ptxp-gate-'));
});

const src = join(import.meta.dir, '..', 'src');
async function run(entry: 'main.ts' | 'ptxp.ts', args: string[], opts: { key?: boolean } = {}) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, 'config'),
    PLATINUM_API_URL: `http://127.0.0.1:${server.port}`,
    NO_COLOR: '1',
  };
  if (opts.key !== false) env.PLATINUM_API_KEY = KEY;
  // Async: the stand-in control plane runs in this process.
  const p = Bun.spawn([process.execPath, join(src, entry), ...args], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, err, out };
}
/** Every file under the temporary config dir (where a stored key would land). */
const stored = () => (existsSync(join(dir, 'config')) ? readdirSync(join(dir, 'config'), { recursive: true }).map(String) : []);

describe('an org without PTXP', () => {
  for (const flag of [false, undefined]) {
    test(`pt box status refuses before reading anything (ptxpEnabled: ${flag})`, async () => {
      enabled = flag;
      const r = await run('main.ts', ['box', 'status']);
      expect(r.code).toBe(1);
      expect(r.err).toContain("PTXP isn't available for Acme; nothing was created");
      expect(seen).toEqual(['GET /v1/auth/me']);
    });
  }

  test('ptxp <command> refuses the same way', async () => {
    enabled = false;
    const r = await run('ptxp.ts', ['status']);
    expect(r.code).toBe(1);
    expect(r.err).toContain("PTXP isn't available for Acme");
    expect(seen).toEqual(['GET /v1/auth/me']);
  });

  test('ptxp login refuses the key and stores nothing', async () => {
    enabled = false;
    const r = await run('ptxp.ts', ['login', '--token', KEY], { key: false });
    expect(r.code).toBe(1);
    expect(r.err).toContain("PTXP isn't available for Acme; nothing was saved");
    expect(stored().filter((f) => /cred|token|key/i.test(f))).toEqual([]);
  });

  test('pt login (not ptxp) is unaffected', async () => {
    enabled = false;
    const r = await run('main.ts', ['login', '--token', KEY], { key: false });
    expect(r.code).toBe(0);
  });

  test('local box commands that need no key still run', async () => {
    enabled = false;
    const r = await run('main.ts', ['box', 'hook', 'status']);
    expect(seen).toEqual([]);
    expect(r.err).not.toContain("PTXP isn't available");
  });
});

describe('an org with PTXP', () => {
  test('pt box status runs as before', async () => {
    enabled = true;
    const r = await run('main.ts', ['box', 'status', '--output', 'json']);
    expect(r.err).not.toContain("PTXP isn't available");
    expect(seen[0]).toBe('GET /v1/auth/me');
    expect(seen).toContain('GET /v1/sandboxes');
    expect(r.code).toBe(0);
  });

  test('ptxp login stores the key', async () => {
    enabled = true;
    const r = await run('ptxp.ts', ['login', '--token', KEY], { key: false });
    expect(r.code).toBe(0);
    expect(stored().length).toBeGreaterThan(0);
  });
});
