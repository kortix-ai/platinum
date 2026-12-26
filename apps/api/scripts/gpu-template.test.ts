// The publisher of the GPU template: its version is the files' own, and a run builds only what is not there.
import { afterEach, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GPU_TEMPLATE_VERSION } from '../src/gpuTemplate';
import { SPEC, main, maybeProduction, publish, versionName } from './gpu-template';

const DIR = join(import.meta.dir, '../../../infra/templates/cuda-pytorch');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true }); });

test('GPU_TEMPLATE_VERSION is the version of the files in infra/templates/cuda-pytorch', () => {
  expect(GPU_TEMPLATE_VERSION, 'set GPU_TEMPLATE_VERSION in src/gpuTemplate.ts to the received name').toBe(versionName());
  expect(versionName()).toMatch(/^[a-z0-9][a-z0-9._-]{0,63}$/); // what POST /v1/templates/from-build takes
});

test('a change to any file is another version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gpu-template-'));
  dirs.push(dir);
  cpSync(DIR, dir, { recursive: true });
  expect(versionName(dir)).toBe(versionName());
  writeFileSync(join(dir, 'check.py'), 'pass\n');
  expect(versionName(dir)).not.toBe(versionName());
});

const NAME = 'cuda-pytorch-1.0.0-abcdef01';
const row = (state: string, over = {}) => ({ id: 'tpl_live', name: NAME, state, global: true, region: 'eu-west', ...over });

/** A run against a catalogue holding `rows`, whose polls answer `polls` in turn. */
async function run(rows: any[], polls: any[] = [], o: { own: boolean; waitMs: number; region?: string } = { own: false, waitMs: 60_000 }) {
  const calls: string[] = [], bodies: any[] = [], log: string[] = [];
  let uploads = 0;
  const ok = await publish({
    call: async (method, path, body) => {
      calls.push(`${method} ${path.split('?')[0]}`);
      if (path.startsWith('/v1/templates?')) { bodies.push(path); return { status: 200, body: rows }; }
      if (path.endsWith('/presign')) return { status: 200, body: { upload_url: 'https://s3/x', context_s3_key: 'build-contexts/k' } };
      if (method === 'POST') { bodies.push(body); return { status: 202, body: { id: 'tpl_new', state: 'building' } }; }
      const p = polls.shift() ?? { state: 'building' };
      if (p instanceof Error) throw p;
      return p.status ? p : { status: 200, body: { id: 'tpl_new', name: NAME, global: !o.own, region: 'eu-west', ...p } };
    },
    upload: async () => { uploads++; }, sleep: async () => {}, log: (l) => log.push(l),
  }, NAME, o);
  return { ok, calls, bodies, uploads, log: log.join('\n') };
}

test('a version that is ready is left alone', async () => {
  const r = await run([row('ready')]);
  expect([r.ok, r.calls, r.uploads]).toEqual([true, ['GET /v1/templates'], 0]);
  // The admin token's own org may have no GPU access, so it asks for every org's rows.
  expect(r.bodies[0]).toContain('org_id=*');
});

test('one that is building is waited for, through a control plane that is away for a moment', async () => {
  const r = await run([row('building')], [new Error('refused'), { status: 503, body: '' }, { state: 'ready' }]);
  expect([r.ok, r.uploads, r.calls.filter((c) => c.startsWith('POST'))]).toEqual([true, 0, []]);
});

test('one that is missing, failed or only an organization\'s own is built, as a global template of its size', async () => {
  for (const rows of [[], [row('failed')], [row('ready', { global: false })]]) {
    const r = await run(rows, [{ state: 'ready' }]);
    expect([r.ok, r.uploads]).toEqual([true, 1]);
    expect(r.bodies.at(-1)).toEqual({ name: NAME, context_s3_key: 'build-contexts/k', ...SPEC, global: true });
  }
});

test('a version in another region is refused before anything is sent, with what to do', async () => {
  for (const state of ['ready', 'building']) {
    await expect(run([row(state)], [], { own: false, waitMs: 0, region: 'us-east' })).rejects.toThrow(/tpl_live.*is in eu-west, not us-east.*--region eu-west.*DELETE/s);
  }
  expect((await run([row('ready')], [], { own: false, waitMs: 0, region: 'eu-west' })).ok).toBe(true);
  // Nor is one taken that from-build answers with.
  await expect(run([], [{ state: 'ready' }], { own: false, waitMs: 0, region: 'us-east' })).rejects.toThrow('not us-east');
});

test('--own never asks for a global template, nor takes one the API answers with', async () => {
  const own = { own: true, waitMs: 60_000 };
  const r = await run([row('ready')], [{ state: 'ready' }], own);
  expect(r.bodies.at(-1)).not.toHaveProperty('global');
  expect(r.bodies[0]).not.toContain('org_id');
  await expect(run([], [{ state: 'ready', global: true }], own)).rejects.toThrow('not your own');
});

/** The command against an API that knows nothing; every request it made. */
async function cli(argv: string[], PT_API_URL: string) {
  const sent: string[] = [], names: string[] = [];
  const http = (async (url: string, init?: RequestInit) => {
    sent.push(`${init?.method} ${new URL(url).pathname}`);
    if (sent.length === 1) return Response.json([]);
    if (url.endsWith('/presign')) return Response.json({ upload_url: 'http://localhost/up', context_s3_key: 'k' });
    if (init?.method === 'PUT') return new Response('');
    if (init?.method === 'POST') { names.push(JSON.parse(String(init.body)).name); return Response.json({ id: 'tpl_x', state: 'building' }, { status: 202 }); }
    return Response.json({ id: 'tpl_x', name: names[0], global: !argv.includes('--own'), state: 'ready' });
  }) as typeof fetch;
  return { code: await main(argv, { PT_API_URL, PT_ADMIN_TOKEN: 't' }, http), sent, names };
}

test('an inherited production address sends nothing without --production', async () => {
  for (const url of ['https://api.platinum.dev', 'https://API.platinum.dev/', 'https://platinum.dev', 'https://cp.example.com']) {
    for (const argv of [[], ['--own'], ['--region', 'eu-west']]) expect(await cli(argv, url)).toEqual({ code: 2, sent: [], names: [] });
  }
  expect((await cli(['--production'], 'https://api.platinum.dev')).code).toBe(0);
  expect(['http://localhost:3000', 'https://api-dev.platinum.dev', 'https://api-staging.platinum.dev'].map(maybeProduction)).toEqual([false, false, false]);
});

test('--own builds under a name no global version has', async () => {
  expect((await cli(['--own'], 'http://localhost:3000')).names).toEqual([`own-${GPU_TEMPLATE_VERSION}`]);
  expect((await cli([], 'http://localhost:3000')).names).toEqual([GPU_TEMPLATE_VERSION]);
});

test('the workflow passes --production for Production only', () => {
  const lines = readFileSync(join(import.meta.dir, '../../../.github/workflows/gpu-template.yml'), 'utf8').split('\n').filter((l) => l.includes('--production'));
  expect(lines.map((l) => l.trim())).toEqual(['production)  PT_API_URL=https://api.platinum.dev; set -- --production ;;']);
});

test('a failed build and one that outlasts the wait are failures', async () => {
  const failed = await run([], [{ state: 'failed', buildLogs: 'E: no such package' }]);
  expect([failed.ok, failed.log.includes('E: no such package')]).toEqual([false, true]);
  expect((await run([row('building')])).ok).toBe(false);
});
