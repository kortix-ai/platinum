// `pt worker deploy` runs STOCK `celld deploy` against the worker's storage
// endpoint, so every binding celld supports deploys as it would to a
// self-hosted fleet. Without celld it uploads one module through the API —
// and refuses, by name, a project declaring what that path would drop.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readWrangler, celldOnlyKeys, findCelld } from '../src/commands/worker';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const calls: string[] = [];
const CRED = { worker: 'shop', access_key_id: 'PTW1TESTAKID', secret_access_key: 'not-on-argv-secret', region: 'platinum', endpoint: 'http://cp.test/v1/worker-storage', bucket: 's3://shop', expires_at: '2030-01-01T00:00:00Z' };

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      calls.push(`${req.method} ${p}`);
      if (p === '/v1/workers/shop/storage-credentials' && req.method === 'POST') return Response.json(CRED, { status: 201 });
      if (p === '/v1/workers/shop' && req.method === 'DELETE') return Response.json({ name: 'shop', deleted_objects: 42 });
      if (p === '/v1/workers/busy' && req.method === 'DELETE') return Response.json({ error: 'worker busy still has 1 cell(s); delete them first', code: 'worker_has_cells' }, { status: 409 });
      if (p === '/v1/workers/shop' && req.method === 'GET') return Response.json({ name: 'shop', script_name: 'shop', version: '0123456789abcdef', cells: [] });
      return Response.json({ error: 'not found', code: 'not_found' }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

function project(config: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'pt-worker-'));
  writeFileSync(join(dir, 'wrangler.jsonc'), config);
  writeFileSync(join(dir, 'index.js'), 'export default { fetch() { return new Response("ok") } }\n');
  return dir;
}
// A celld that records what it was handed instead of deploying.
function fakeCelld(exitCode = 0): { bin: string; log: string } {
  const d = mkdtempSync(join(tmpdir(), 'pt-fake-celld-'));
  const bin = join(d, 'celld'), log = join(d, 'log');
  writeFileSync(bin, `#!/bin/sh\n{ echo "ARGV: $*"; env | grep -E '^AWS_' | sort; } > '${log}'\nexit ${exitCode}\n`);
  chmodSync(bin, 0o755);
  return { bin, log };
}
async function cli(args: string[], env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, MAIN, 'worker', ...args, '--api-url', apiUrl, '--output', 'json'], {
    stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', ...env },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

test('deploy hands the project to celld with the worker\'s credential in the ENVIRONMENT, never on argv', async () => {
  const dir = project(`{ "name": "shop", "main": "index.js", "kv_namespaces": [{ "binding": "KV", "id": "x" }] }`);
  const { bin, log } = fakeCelld();
  calls.length = 0;
  const r = await cli(['deploy', dir], { PT_CELLD: bin, AWS_SESSION_TOKEN: 'ambient', AWS_PROFILE: 'mine', AWS_ENDPOINT_URL: 'https://elsewhere' });
  expect(r.code, r.err).toBe(0);
  expect(calls).toEqual(['POST /v1/workers/shop/storage-credentials', 'GET /v1/workers/shop']);
  const rec = readFileSync(log, 'utf8');
  expect(rec).toContain(`ARGV: deploy ${dir} --bucket s3://shop --endpoint http://cp.test/v1/worker-storage --region platinum`);
  expect(rec.split('\n')[0]).not.toContain(CRED.secret_access_key);
  expect(rec).toContain(`AWS_ACCESS_KEY_ID=${CRED.access_key_id}`);
  expect(rec).toContain(`AWS_SECRET_ACCESS_KEY=${CRED.secret_access_key}`);
  // The caller's own AWS setup cannot redirect or re-sign the deploy.
  for (const k of ['AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_ENDPOINT_URL']) expect(rec).not.toContain(k + '=');
  expect(r.out).toContain('0123456789abcdef');
});

test('a celld that fails fails the deploy', async () => {
  const { bin } = fakeCelld(3);
  const r = await cli(['deploy', project(`{ "name": "shop", "main": "index.js" }`)], { PT_CELLD: bin });
  expect(r.code).not.toBe(0);
  expect(r.err).toContain('celld deploy exited 3');
});

test('without celld, a project declaring what only celld can deploy is refused by name — not deployed without it', async () => {
  calls.length = 0;
  const r = await cli(['deploy', project(`{ "name": "shop", "main": "index.js", "r2_buckets": [{ "binding": "B", "bucket_name": "b" }], "queues": {}, "vars": {} }`)], { PT_CELLD: '/nonexistent/celld' });
  expect(r.code).not.toBe(0);
  expect(r.err).toContain('r2_buckets, queues');
  expect(calls).toEqual([]);                                  // nothing uploaded
});

test('the keys only celld can deploy, and the config celld reads', () => {
  expect(celldOnlyKeys({ name: 'x', vars: {}, durable_objects: {}, services: [] })).toEqual([]);
  expect(celldOnlyKeys({ kv_namespaces: [], assets: { directory: './p' }, triggers: { crons: ['* * * * *'] } })).toEqual(['assets', 'triggers']);
  const dir = project(`{ "name": "shop", /* comment */ "main": "index.js", }`);
  expect(readWrangler(dir).config.name).toBe('shop');
  expect(() => readWrangler(mkdtempSync(join(tmpdir(), 'pt-empty-')))).toThrow(/wrangler/);
});

test('celld is PT_CELLD when set (and must exist), else the first celld on PATH', () => {
  const { bin } = fakeCelld();
  expect(findCelld({ PT_CELLD: bin, PATH: '' })).toBe(bin);
  expect(findCelld({ PT_CELLD: '/nonexistent/celld', PATH: '' })).toBeNull();
  expect(findCelld({ PATH: ['/nonexistent', join(bin, '..')].join(':') })).toBe(bin);
  expect(findCelld({ PATH: '/nonexistent' })).toBeNull();
});

test('credentials --env sets everything celld\'s operator commands read: after the eval, `celld r2 list` and `celld cell list` need no flags', async () => {
  const r = await cli(['credentials', 'shop', '--env'], {});
  expect(r.code, r.err).toBe(0);
  // celld r2 / cell list take the fleet from CELLD_BUCKET and S3_ENDPOINT, or
  // refuse: "celld r2 requires --bucket s3://NAME … (or CELLD_BUCKET)".
  const sh = Bun.spawnSync(['sh', '-c', 'eval "$OUT"; echo "$CELLD_BUCKET|$S3_ENDPOINT|$AWS_REGION|$AWS_ACCESS_KEY_ID"'], { env: { OUT: r.out, PATH: process.env.PATH ?? '' } });
  expect(sh.stdout.toString().trim()).toBe(`s3://shop|http://cp.test/v1/worker-storage|platinum|${CRED.access_key_id}`);
});

test('rm deletes the Worker and says how much went; a Worker with cells is refused with the reason', async () => {
  calls.length = 0;
  const ok = await cli(['rm', 'shop'], {});
  expect(ok.code, ok.err).toBe(0);
  expect(calls).toEqual(['DELETE /v1/workers/shop']);
  expect(ok.err).toContain('deleted worker shop (42 objects)');
  const busy = await cli(['delete', 'busy'], {});
  expect(busy.code).not.toBe(0);
  expect(busy.err).toContain('delete them first');
});
