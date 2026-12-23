// `pt sandbox ps` and `pt sandbox logs`: what they ask for, what they print, and what a sandbox with no log file says.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastLines } from '../src/commands/sandbox';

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
    calls.push(`${req.method} ${u.pathname}${u.search}`);
    const a = answers[u.pathname];
    if (typeof a?.body === 'string') return new Response(a.body, { headers: { 'content-type': 'text/event-stream' } });
    return a ? Response.json(a.body, { status: a.status ?? 200 }) : Response.json({ error: 'no such route' }, { status: 404 });
  } });
});
afterAll(() => { server?.stop(true); rmSync(home, { recursive: true, force: true }); });
const b64 = (s: string) => Buffer.from(s).toString('base64');
const HANDLE = 'p_00000000000000a1';
const output = (over: object) => ({ body: { handle: HANDLE, stdout: b64('one\ntwo\nthree\n'), stderr: b64('warn\n'), encoding: 'base64', stdout_offset: 14, stderr_offset: 5, stdout_dropped: 0, stderr_dropped: 0, running: true, exit_code: 0, ...over } });
beforeEach(() => { calls = []; answers = {}; });

const { PLATINUM_OUTPUT: _, ...inherited } = process.env;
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
  answers['/v1/sandboxes'] = { body: { rows: [{ id: SBX, name: 'web' }] } };
  answers[`/v1/sandboxes/${SBX}/processes`] = { status: 409, body: { error: 'sandbox not running', code: 'sandbox_not_running', state: 'stopped' } };
  const r = await pt('ps', 'web');
  expect([r.code, r.out]).toEqual([1, '']);
  expect(r.err).toContain('(409) sandbox not running [sandbox_not_running]');
}, 30_000);

test('logs --process prints each stream where it belongs, --tail cuts both, and lost bytes are told', async () => {
  const path = `/v1/sandboxes/${SBX}/processes/${HANDLE}/logs`;
  answers[path] = output({});
  const r = await pt('logs', SBX, '--process', HANDLE);
  expect([r.code, r.out, r.err]).toEqual([0, 'one\ntwo\nthree\n', 'warn\n']);
  expect(calls).toEqual([`GET ${path}?limit=4194304&encoding=base64`]);
  expect((await pt('logs', SBX, '--process', HANDLE, '--tail', '2')).out).toBe('two\nthree\n');
  const j = JSON.parse((await pt('logs', SBX, '--process', HANDLE, '--tail', '1', '-o', 'json')).out);
  expect(j).toMatchObject({ handle: HANDLE, stdout: 'three\n', stderr: 'warn\n', stdout_offset: 14, running: true });
  expect(Object.keys(j)).not.toContain('stdout_text');
  answers[path] = output({ stdout_dropped: 900 });
  expect((await pt('logs', SBX, '--process', HANDLE)).err).toContain('first 900 bytes of stdout are no longer kept');
  expect((await pt('logs', SBX, '--process', HANDLE, '--tail', '1')).err).toBe('warn\n');
  answers[path] = output({ stdout: '', stderr: '' });
  expect((await pt('logs', SBX, '--process', HANDLE)).err).toBe('no output yet\n');
  answers[path] = { status: 404, body: { error: 'no such process in this sandbox', code: 'process_not_found' } };
  const gone = await pt('logs', SBX, '--process', HANDLE);
  expect([gone.code, gone.err]).toEqual([1, '✗ (404) no such process in this sandbox [process_not_found]\n']);
}, 30_000);

test('the last lines are cut byte for byte, with or without a newline at the end', () => {
  const cut = (s: string | Uint8Array, n?: number) => [...lastLines(Buffer.from(s as string), n)];
  expect(cut('a\nb', 1)).toEqual([...Buffer.from('b')]);
  expect(cut('\n\nb\n', 2)).toEqual([...Buffer.from('\nb\n')]);
  expect(cut('', 3)).toEqual([]);
  expect(cut(new Uint8Array([1, 10, 0xff, 0xc3, 10]), 1)).toEqual([0xff, 0xc3, 10]);
});

test('logs without --process reads a log file, and a sandbox that has none says what to use', async () => {
  const path = `/v1/sandboxes/${SBX}/logs`;
  const base = { source: 'app', path: '/var/log/pt-app.log', sources: ['app'] };
  answers[path] = { body: { ...base, exists: true, lines: ['a', 'b'], truncated: true } };
  const r = await pt('logs', SBX);
  expect([r.code, r.out]).toEqual([0, 'a\nb\n']);
  expect(r.err).toContain('--tail N for more');
  expect((await pt('logs', SBX, '--source', 'app', '--tail', '2')).err).toBe('');
  expect(calls).toEqual([`GET ${path}`, `GET ${path}?source=app&tail=2`]);

  answers[path] = { body: { ...base, exists: true, lines: [], truncated: false } };
  const empty = await pt('logs', SBX);
  expect([empty.code, empty.out]).toEqual([0, '']);
  expect(empty.err).toContain('has printed nothing');
  expect(empty.err).toContain(`pt sandbox logs ${SBX} --process HANDLE`);
  answers[path] = { body: { ...base, exists: false, lines: [], truncated: false } };
  const none = await pt('logs', SBX);
  expect([none.code, none.out]).toEqual([1, '']);
  expect(none.err).toContain('this sandbox has no log file');
  expect(none.err).toContain(`pt sandbox logs ${SBX} --process HANDLE`);
  const json = await pt('logs', SBX, '-o', 'json');
  expect([json.code, JSON.parse(json.out).exists]).toEqual([1, false]);
  answers[path] = { body: { source: 'boot', path: '/var/log/celld-boot.log', sources: ['celld', 'boot'], exists: false, lines: [], truncated: false } };
  expect((await pt('logs', SBX, '--source', 'boot')).err).toContain('log files of this sandbox: celld, boot');
}, 30_000);

test('logs refuses what it cannot read before it asks', async () => {
  for (const [flags, why] of [[['--tail', '0'], '--tail must be'], [['--tail', 'x'], '--tail must be'], [['--process', HANDLE, '--source', 'app'], 'pass one of them'], [['--process', '../x'], 'process handle must be'], [['--follow'], '--follow needs --process'], [['-f', '--process', HANDLE, '-o', 'yaml'], 'one JSON object per line']] as const) {
    const r = await pt('logs', SBX, ...flags);
    expect([r.code, r.err.includes(why)]).toEqual([1, true]);
  }
  expect(calls).toEqual([]);
}, 30_000);

test('logs --follow prints what comes until the process exits, and --tail goes on at the next byte', async () => {
  const at = `/v1/sandboxes/${SBX}/processes/${HANDLE}`;
  const frame = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
  const exit = frame('exit', { exit_code: 143, signal: 15, stdout_offset: 19, stderr_offset: 5 });
  answers[`${at}/stream`] = { body: frame('stdout', { data: b64('four\n'), offset: 19, dropped: 6 }) + frame('stderr', { data: b64('bad\n'), offset: 9 }) + exit };
  const r = await pt('logs', SBX, '--process', HANDLE, '--follow');
  expect([r.code, r.out]).toEqual([0, 'four\n']);
  expect(r.err).toContain('6 bytes of stdout are no longer kept');
  expect(r.err).toEndWith('bad\nprocess killed (signal 15)\n');
  expect(calls.length).toBe(1);

  calls = [];
  answers[`${at}/logs`] = output({});
  answers[`${at}/stream`] = { body: frame('stdout', { data: b64('four\n'), offset: 19 }) + exit };
  const j = await pt('logs', SBX, '--process', HANDLE, '-f', '--tail', '1', '-o', 'json');
  expect(j.out.trimEnd().split('\n').map((l) => JSON.parse(l))).toEqual([
    { type: 'stdout', data: 'three\n', offset: 14 }, { type: 'stderr', data: 'warn\n', offset: 5 }, { type: 'stdout', data: 'four\n', offset: 19 },
    { type: 'exit', exit_code: 143, signal: 15, stdout_offset: 19, stderr_offset: 5 },
  ]);
  expect(calls[1]).toContain('stdout_offset=14&stderr_offset=5');

  answers[`${at}/stream`] = { status: 404, body: { error: 'no such process in this sandbox', code: 'process_not_found' } };
  const gone = await pt('logs', SBX, '--process', HANDLE, '-f');
  expect([gone.code, gone.err]).toEqual([1, '✗ (404) no such process in this sandbox [process_not_found]\n']);
}, 30_000);
