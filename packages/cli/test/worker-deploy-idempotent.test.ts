// `pt worker deploy` of UNCHANGED code: the control plane answers 200 with the
// existing version (a version is its bundle, and since 2026-09-05 the manifest
// carries nothing random, so the same bundle really does come back as the same
// version). That is not an error — the deploy must go on to activate it exactly
// as it does for a fresh 201. Until this file nothing claimed the 200 path, and
// before the manifest fix it was unreachable (the second deploy always 409'd).
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const VERSION = 'a1b2c3d4e5f60718';
let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const calls: string[] = [];
let uploadStatus = 200;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      calls.push(`${req.method} ${p}`);
      if (p === '/v1/workers/shop/versions' && req.method === 'POST') {
        // The real 200 shape: the version that already holds this bundle.
        return Response.json({ version: VERSION, script_name: 'shop', existing: uploadStatus === 200, bytes: 42 }, { status: uploadStatus });
      }
      if (p === '/v1/workers/shop/activate' && req.method === 'POST') {
        const body = await req.json() as any;
        return Response.json({ name: 'shop', version: body.version, script_name: 'shop', restart_required: false, cells: [] });
      }
      return Response.json({ error: 'not found', code: 'not_found' }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pt-worker-idem-'));
  mkdirSync(join(dir, '.platinum-build'), { recursive: true });
  writeFileSync(join(dir, 'wrangler.jsonc'), `{ "name": "shop", "main": "src/index.js" }`);
  writeFileSync(join(dir, '.platinum-build', 'wrangler.json'), JSON.stringify({ name: 'shop', main: 'index.js', vars: { __PLATINUM_BINDINGS: '{"kv":[]}' } }));
  writeFileSync(join(dir, '.platinum-build', 'index.js'), 'export default { fetch() { return new Response("ok") } }\n');
  return dir;
}

async function deploy(dir: string): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, 'worker', 'deploy', dir, '--api-url', apiUrl, '--output', 'json'], {
    stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

test('a redeploy of unchanged code (200, existing version) still activates that version and exits 0', async () => {
  uploadStatus = 200; calls.length = 0;
  const r = await deploy(project());
  expect(r.code, r.err).toBe(0);
  expect(calls).toContain('POST /v1/workers/shop/versions');
  expect(calls).toContain('POST /v1/workers/shop/activate');
  expect(r.out).toContain(VERSION);
});

test('and a fresh version (201) takes exactly the same path', async () => {
  uploadStatus = 201; calls.length = 0;
  const r = await deploy(project());
  expect(r.code, r.err).toBe(0);
  expect(calls.filter((c) => c.endsWith('/activate')).length).toBe(1);
  expect(r.out).toContain(VERSION);
});
