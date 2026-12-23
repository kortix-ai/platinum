// `pt sandbox ps`: what it asks for and what it prints about each background process.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SBX = 'sbx_01JQXY7Z8Q0000000000000001';
const now = Math.floor(Date.now() / 1000);
const proc = (over: object) => ({ handle: 'p_00000000000000a1', pid: 7, cmd: ['sh', '-c', 'npm run dev'], started_at: now - 150, running: true, exit_code: 0, exited_at: 0, pty: false, timed_out: false, stdout_len: 3, stderr_len: 0, ...over });
let server: ReturnType<typeof Bun.serve>;
let calls: string[] = [];
let answers: Record<string, { status?: number; body: unknown }> = {};
const home = mkdtempSync(join(tmpdir(), 'pt-sandbox-process-'));

beforeAll(() => {
  server = Bun.serve({ port: 0, fetch(req) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/v1/')) return new Response('');
    calls.push(`${req.method} ${u.pathname}`);
    const a = answers[u.pathname];
    return a ? Response.json(a.body, { status: a.status ?? 200 }) : Response.json({ error: 'no such route' }, { status: 404 });
  } });
});
afterAll(() => { server?.stop(true); rmSync(home, { recursive: true, force: true }); });
beforeEach(() => { calls = []; answers = {}; });

// bun test's NODE_ENV=test silences the usage text.
const { NODE_ENV: _, PLATINUM_OUTPUT: __, ...inherited } = process.env;
async function pt(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, 'sandbox', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...inherited, HOME: home, XDG_CONFIG_HOME: home, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, NO_COLOR: '1' } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

test('ps says how each process stands, cuts a long command, and prints no control characters', async () => {
  const procs = [
    proc({}),
    proc({ running: false, exit_code: 3 }),
    proc({ running: false, exit_code: 143, signal: 15 }),
    proc({ running: false, exit_code: 137, signal: 9, timed_out: true }),
    proc({ cmd: ['echo', '\x1b[31m' + 'x'.repeat(200)] }),
  ];
  answers[`/v1/sandboxes/${SBX}/processes`] = { body: { procs } };
  const r = await pt('ps', SBX);
  const [head, ...rows] = r.out.trimEnd().split('\n').map((l) => l.trim());
  expect(head.split(/\s+/)).toEqual(['HANDLE', 'PID', 'STATUS', 'AGE', 'COMMAND']);
  expect(rows[0].split(/\s{2,}/)).toEqual(['p_00000000000000a1', '7', 'running', '2m', 'sh -c npm run dev']);
  expect(rows.slice(1, 4).map((l) => l.split(/\s{2,}/)[2])).toEqual(['exited 3', 'killed (signal 15)', 'timed out']);
  expect(rows[4]).toMatch(/echo \?\[31mx+…$/);
  expect(rows[4]).not.toContain('\x1b');
  expect(JSON.parse((await pt('ps', SBX, '-o', 'json')).out)).toEqual(procs);
  expect(calls).toEqual(Array(2).fill(`GET /v1/sandboxes/${SBX}/processes`));
}, 30_000);

test('ps takes a name, and passes on why the API refused', async () => {
  answers['/v1/sandboxes'] = { body: { rows: [{ id: SBX, name: 'web' }], total: 1, has_more: false } };
  answers[`/v1/sandboxes/${SBX}/processes`] = { status: 409, body: { error: 'sandbox not running', code: 'sandbox_not_running', state: 'stopped' } };
  const r = await pt('ps', 'web');
  expect([r.code, r.out]).toEqual([1, '']);
  expect(r.err).toContain('(409) sandbox not running [sandbox_not_running]');
}, 30_000);

test('ps refuses a flag or a word it does not know, before it asks', async () => {
  for (const [words, why] of [[[SBX, '--process', 'p_1'], 'unknown flag --process'], [[SBX, '-xyz'], 'unknown flag -x'], [[SBX, 'more'], 'too many words'], [[SBX, '--quiet=no'], '--quiet is on or off'], [[SBX, '-o', 'xml'], '--output is not table, json or yaml'], [[], 'ID is missing']] as const) {
    const r = await pt('ps', ...words);
    expect([words, r.code, r.out, r.err.includes(why)]).toEqual([words, 1, '', true]);
  }
  expect(calls).toEqual([]);
}, 30_000);

test('a sandbox command that only has ps among its words is still the command it names', async () => {
  answers[`/v1/sandboxes/${SBX}/exec`] = { body: { result: { ok: true, stdout: 'ran\n', stderr: '', exit_code: 0 } } };
  for (const line of [['ps'], ['--', 'ps', '-aux', '--help-me']]) expect((await pt('exec', SBX, ...line)).out).toBe('ran\n');
  // With no terminal, or in CI, the usage line has backticks where a terminal gets colours.
  expect(Bun.stripANSI((await pt('ps', '--help')).out).replaceAll('`', '')).toContain('USAGE sandbox ps');
}, 30_000);
