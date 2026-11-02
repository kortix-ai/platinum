// `pt worker deploy` of UNCHANGED code: the control plane answers 200 with the
// existing version (a version is its bundle, and since 2026-09-05 the manifest
// carries nothing random, so the same bundle really does come back as the same
// version). That is not an error — the deploy must go on to activate it exactly
// as it does for a fresh 201. Until this file nothing claimed the 200 path, and
// before the manifest fix it was unreachable (the second deploy always 409'd).
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const VERSION = 'a1b2c3d4e5f60718';
let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const calls: string[] = [];
let uploadStatus = 200;
let fixtureDir = '';
let activeVersion = 'fedcba9876543210';
let uploadedBundle = new Uint8Array();
const BUNDLE = 'export default { fetch() { return new Response("Živjo 世界 🦄") } }\n';

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'pt-worker-idem-'));
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      calls.push(`${req.method} ${p}`);
      if (p === '/v1/workers/shop/versions' && req.method === 'POST') {
        const form = await req.formData();
        uploadedBundle = new Uint8Array(await (form.get('bundle') as File).arrayBuffer());
        // The real 200 shape: the version that already holds this bundle.
        return Response.json({ version: VERSION, script_name: 'shop', existing: uploadStatus === 200, bytes: 42 }, { status: uploadStatus });
      }
      if (p === '/v1/workers/shop/activate' && req.method === 'POST') {
        const body = await req.json() as any;
        activeVersion = body.version;
        return Response.json({ name: 'shop', version: body.version, script_name: 'shop', restart_required: false, cells: [] });
      }
      return Response.json({ error: 'not found', code: 'not_found' }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => {
  server?.stop(true);
  rmSync(fixtureDir, { recursive: true, force: true });
});

// The API upload path (no celld on the machine): one module, Durable Objects,
// services and vars only.
function project(): string {
  const dir = mkdtempSync(join(fixtureDir, 'project-'));
  writeFileSync(join(dir, 'wrangler.jsonc'), `{ "name": "shop", "main": "index.js", "vars": { "A": "1" } }`);
  writeFileSync(join(dir, 'index.js'), BUNDLE);
  return dir;
}

async function deploy(dir: string, args: string[] = [], celld = '/nonexistent/celld'): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, '--no-env-file', MAIN, 'worker', 'deploy', dir, ...args, '--api-url', apiUrl, '--output', 'json'], {
    cwd: fixtureDir, stdout: 'pipe', stderr: 'pipe',
    env: { HOME: fixtureDir, XDG_CONFIG_HOME: fixtureDir, PLATINUM_PROFILE: 'offline',
      PLATINUM_API_KEY: 'fixture-only', NO_COLOR: '1', PT_CELLD: celld,
      PATH: '/usr/bin:/bin', PLATINUM_NO_UPDATE_NOTIFIER: '1' },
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

for (const status of [200, 201]) {
  test(`--no-activate preserves the active version after a ${status} upload`, async () => {
    uploadStatus = status; calls.length = 0;
    activeVersion = 'fedcba9876543210';
    const r = await deploy(project(), ['--no-activate']);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ version: VERSION, existing: status === 200 });
    expect(uploadedBundle).toEqual(new TextEncoder().encode(BUNDLE));
    expect(calls).toEqual(['POST /v1/workers/shop/versions']);
    expect(activeVersion).toBe('fedcba9876543210');
  });
}

test('--no-activate with celld refuses before issuing credentials or spawning a deploy', async () => {
  const bin = join(fixtureDir, 'celld');
  const marker = join(fixtureDir, 'celld-ran');
  writeFileSync(bin, `#!/bin/sh\n: > '${marker}'\n`);
  chmodSync(bin, 0o755);
  calls.length = 0;
  const r = await deploy(project(), ['--no-activate'], bin);
  expect(r.code).not.toBe(0);
  expect(calls).toEqual([]);
  expect(existsSync(marker)).toBe(false);
});
