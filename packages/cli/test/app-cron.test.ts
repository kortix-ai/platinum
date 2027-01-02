// `pt app cron`, and the [[cron]] entries of a platinum.toml: what each asks of the API, and what it tells the user.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAppFile } from '../src/commands/appConfig';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let server: ReturnType<typeof Bun.serve>, dir = '';
let calls: { line: string; body: any }[] = [], crons: any[] = [], runs: any[] = [], old = false, there = false, ends: any = {};
const NIGHTLY = { id: 'crn_1', name: 'nightly', schedule: '30 3 * * *', timezone: 'UTC', command: ['sh', '-c', 'node clean.js'], timeout_s: 300, enabled: true, next_run_at: '2026-12-29T03:30:00.000Z', last_run: null };
const RUN = { id: 'crr_2', status: 'succeeded', scheduled_at: '2026-12-28T03:30:00.000Z', started_at: '2026-12-28T03:30:03.000Z', finished_at: '2026-12-28T03:30:15.000Z', exit_code: 0, error: null, release: 4, times: 1 };
const SKIPPED = { ...RUN, id: 'crr_3', status: 'skipped', started_at: null, exit_code: null, release: null, error: 'the run before it had not ended', times: 7 };

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pt-app-cron-'));
  writeFileSync(join(dir, 'Dockerfile'), 'FROM nginx:1.27\nEXPOSE 8080\n');
  server = Bun.serve({ port: 0, async fetch(req) {
    const { pathname: p } = new URL(req.url), body = req.method === 'GET' ? null : await req.json().catch(() => null);
    if (p === '/') return new Response('');   // something on the machine that looks at every port that opens
    if (p === '/upload') return new Response('');
    if (p.endsWith('/presign')) return Response.json({ context_s3_key: 'new', upload_url: `http://127.0.0.1:${server.port}/upload` });
    calls.push({ line: `${req.method} ${p}`, body });
    const deployment = { id: 'dpl_1', seq: 4, status: 'queued' };
    if (p.endsWith('/logs')) return Response.json({ text: '', cursor: 0, done: true });
    if (p.endsWith('/deployments/dpl_1')) return Response.json({ ...deployment, status: 'live' });
    if (p.endsWith('/deployments/dpl_1/crons')) return body.crons.some((c: any) => c.schedule === 'bad') ? Response.json({ error: 'a schedule has five fields', code: 'bad_schedule' }, { status: 400 }) : Response.json({ release: 4, live: false });
    if (p.includes('/crons')) {
      if (old) return Response.json({ error: 'no such route', code: 'not_found' }, { status: 404 });
      if (p.startsWith('/v1/apps/app_none/')) return Response.json({ error: 'app not found' }, { status: 404 });
      if (p.endsWith('/run')) return Response.json({ ...RUN, id: 'crr_9', status: 'running' }, { status: 202 });
      if (p.endsWith('/runs')) return Response.json({ runs });
      if (p.includes('/runs/')) return Response.json({ ...runs.find((r) => p.endsWith(r.id)), id: p.split('/').pop(), output: 'cleaned 3\n', ...ends });
      if (req.method === 'GET') return Response.json({ crons });
      if (req.method === 'DELETE') return Response.json({ id: 'crn_1', deleted: true });
      if (body.schedule === 'bad') return Response.json({ error: 'a schedule has five fields', code: 'bad_schedule' }, { status: 400 });
      return Response.json({ ...NIGHTLY, ...body, next_run_at: body.enabled === false ? null : NIGHTLY.next_run_at }, { status: req.method === 'POST' ? 201 : 200 });
    }
    if (req.method === 'GET') return Response.json(there ? [{ id: 'app_1', slug: 'shop', source: { kind: 'source' }, port: 8080, runtime_env: {}, build_env: {} }] : []);
    return Response.json({ id: 'app_1', slug: 'shop', deployment }, { status: 202 });
  } });
});
afterAll(() => { server?.stop(true); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { calls = []; crons = [NIGHTLY]; runs = [SKIPPED, RUN]; old = false; there = false; ends = {}; });

async function pt(...words: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, 'app', ...words], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PLATINUM_OUTPUT: 'table', NO_COLOR: '1', HOME: dir } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}
const C = '/v1/apps/app_1/crons', writes = () => calls.filter((c) => !c.line.startsWith('GET'));

test('add, set, rm: what is sent, by name or by id', async () => {
  const made = await pt('cron', 'add', 'app_1', 'nightly', '--schedule', '30 3 * * *', '--cmd', 'node clean.js "$X"', '--timezone', 'Europe/Paris', '--timeout', '600');
  expect([made.code, made.err]).toEqual([0, '✓ added nightly: next at 2026-12-29 03:30 UTC\n']);
  await pt('cron', 'add', 'app_1', 'later', '--schedule', '@daily', '--cmd', 'x', '--off');
  expect((await pt('cron', 'set', 'app_1', 'nightly', '--off')).err).toContain('changed nightly: it is off');
  await pt('cron', 'set', 'app_1', 'crn_1', '--on', '--schedule', '@hourly', '--name', 'hourly');
  expect((await pt('cron', 'rm', 'app_1', 'nightly')).err).toContain('deleted nightly');
  expect(writes()).toEqual([
    { line: `POST ${C}`, body: { name: 'nightly', schedule: '30 3 * * *', timezone: 'Europe/Paris', timeout_s: 600, command: ['sh', '-c', 'node clean.js "$X"'] } },
    { line: `POST ${C}`, body: { name: 'later', schedule: '@daily', command: ['sh', '-c', 'x'], enabled: false } },
    { line: `PATCH ${C}/crn_1`, body: { enabled: false } },
    { line: `PATCH ${C}/crn_1`, body: { name: 'hourly', schedule: '@hourly', enabled: true } },
    { line: `DELETE ${C}/crn_1`, body: null },
  ]);
}, 30_000);

test('what cannot be is refused before anything is sent', async () => {
  for (const [words, says] of [
    [['add', 'app_1', 'x', '--schedule', '@daily'], '--schedule and --cmd are needed'], [['set', 'app_1', 'nightly'], 'nothing to change'], [['set', 'app_1', 'nightly', '--on', '--off'], 'give one'],
    [['set', 'app_1', 'nightly', '--timeout', '5'], 'from 10 to 3600'], [['rm', 'app_1', 'weekly'], 'no such cron job'], [['add', 'app_1', 'x', '--shedule', '@daily'], 'unknown flag --shedule'],
  ] as const) {
    const r = await pt('cron', ...words);
    expect([words, r.code, r.err.includes(says) || r.err]).toEqual([words, 1, true]);
  }
  old = true;
  expect((await pt('cron', 'ls', 'app_1')).err).toContain('this server has no cron jobs for apps yet');
  expect(writes()).toEqual([]);
}, 30_000);

test('ls and runs show how each stands; logs prints the last run that ran, not one that was skipped', async () => {
  crons = [{ ...NIGHTLY, last_run: SKIPPED }, { ...NIGHTLY, id: 'crn_2', name: 'off', enabled: false, next_run_at: null }];
  const ls = (await pt('cron', 'ls', 'app_1')).out;
  expect(ls).toMatch(/nightly +30 3 \* \* \* +UTC +2026-12-29 03:30 UTC +skipped +node clean\.js +crn_1/);
  expect(ls).toMatch(/off +30 3 \* \* \* +UTC +off +- /);
  const all = (await pt('cron', 'runs', 'app_1', 'nightly')).out;
  expect(all).toMatch(/2026-12-28 03:30 UTC +succeeded +12s +0 +4 +- +crr_2/);
  expect(all).toContain('the run before it had not ended (7 times)');
  const last = await pt('cron', 'logs', 'app_1', 'nightly');
  expect([last.code, last.out, last.err]).toEqual([0, 'cleaned 3\n', '']);
  expect(calls.at(-1)!.line).toBe(`GET ${C}/crn_1/runs/crr_2`);
}, 30_000);

test('run --wait prints what it printed and fails as the command did', async () => {
  runs = [{ ...RUN, id: 'crr_9' }];
  expect(await pt('cron', 'run', 'app_1', 'nightly', '--wait')).toMatchObject({ code: 0, out: 'cleaned 3\n' });
  ends = { status: 'failed', exit_code: 7 };
  const failed = await pt('cron', 'run', 'app_1', 'nightly', '--wait');
  expect([failed.code, failed.out, failed.err.includes('failed, exit code 7')]).toEqual([7, 'cleaned 3\n', true]);
  ends = { status: 'timed_out', exit_code: null, error: 'it was still running after 300 s' };
  expect(await pt('cron', 'run', 'app_1', 'nightly', '--wait')).toMatchObject({ code: 124 });
}, 30_000);

const toml = (text: string) => writeFileSync(join(dir, 'platinum.toml'), text);
const JOBS = 'name = "shop"\n[[cron]]\nname = "nightly"\nschedule = "30 3 * * *"\ncommand = "node clean.js"\n\n[[cron]]\nname = "mail"\nschedule = "*/5 * * * *"\ncommand = "node mail.js"\ntimezone = "Asia/Kolkata"\ntimeout = 60\n';

test('a deploy has the jobs of the file go live with its release, says so, and leaves the app\'s others', async () => {
  toml(JOBS);
  const FILE = [{ name: 'nightly', schedule: '30 3 * * *', command: ['sh', '-c', 'node clean.js'] }, { name: 'mail', schedule: '*/5 * * * *', command: ['sh', '-c', 'node mail.js'], timezone: 'Asia/Kolkata', timeout_s: 60 }];
  there = true; crons = [NIGHTLY, { ...NIGHTLY, id: 'crn_7', name: 'by-hand' }];
  const BRING = { line: 'PUT /v1/apps/app_1/deployments/dpl_1/crons', body: { crons: FILE } };
  const r = await pt('deploy', dir);
  // Of the jobs themselves nothing is changed: the release that runs them now is the old one.
  expect([r.code, writes()]).toEqual([0, [{ line: 'POST /v1/apps/app_1/deploy', body: { source: { kind: 'source', context_s3_key: 'new' } } }, BRING]]);
  expect(r.err).toContain('cron jobs as in platinum.toml once release 4 is live: nightly, mail');
  expect(r.err).toContain('not in platinum.toml, and left as it is: by-hand');
  // A new app: the same. Waited for, they are brought before the wait.
  calls = []; there = false; crons = [];
  const waited = await pt('deploy', dir, '--wait');
  expect([waited.code, writes().map((c) => c.line)]).toEqual([0, ['POST /v1/apps', BRING.line]]);
  expect(calls.findIndex((c) => c.line.endsWith('/logs'))).toBeGreaterThan(calls.findIndex((c) => c.line === BRING.line));
}, 30_000);

test('a server without cron jobs gets nothing of a folder that has them; one it refuses is named', async () => {
  toml(JOBS); old = true;
  expect((await pt('deploy', dir)).err).toContain('this server has no cron jobs for apps yet');
  expect(writes()).toEqual([]);
  old = false; crons = [];
  toml(JOBS.replace('30 3 * * *', 'bad'));
  const r = await pt('deploy', dir);
  expect([r.code, r.err.includes('release 4 is under way, but its cron jobs were not set: a schedule has five fields') || r.err]).toEqual([1, true]);
}, 30_000);

test('what a [[cron]] cannot mean is refused by line, and a password is not repeated', () => {
  for (const [text, says] of [
    ['port = 80\n[cron]\nname = "x"', 'line 2: each cron job is a table of its own: [[cron]]'], ['[[cron]]\nname = "x"\ncron = "@daily"', 'line 3: unknown key "cron" in [[cron]]'],
    ['[[cron]]\nname = "x"\nschedule = "@daily"', 'line 1: a [[cron]] needs a name, a schedule and a command'], ['[[cron]]\nname = "x"\ntimeout = "60"', 'line 3: timeout in [[cron]] must be a whole number'],
    [`${JOBS}[[cron]]\nname = "mail"\nschedule = "@daily"\ncommand = "x"`, 'line 14: two cron jobs have the same name'],
    ['[[cron]]\nname = "x"\nschedule = "@daily"\ncommand = "psql \'postgres://me:hunter2value@db/shop\'"', 'line 4: the command has a password in its URL'],
  ] as const) {
    toml(text);
    let said = '';
    try { readAppFile(dir); } catch (e: any) { said = `${e.message} ${e.hint}`; }
    expect([text, said.includes(`platinum.toml ${says}`) || said, said.includes('hunter2value')]).toEqual([text, true, false]);
  }
  toml('[[cron]]\nname = "x"\nschedule = "@daily"\ncommand = "psql postgres://me:$DB_PASSWORD@db/shop"');
  expect(readAppFile(dir).crons).toHaveLength(1);
});
