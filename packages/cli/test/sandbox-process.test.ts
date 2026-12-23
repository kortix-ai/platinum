// `pt sandbox ps` and `pt sandbox logs`: what they ask for, what they print, and what a sandbox with no log file says.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { closeSync, existsSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastLines } from '../src/commands/sandbox';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SBX = 'sbx_01JQXY7Z8Q0000000000000001';
const now = Math.floor(Date.now() / 1000);
const proc = (over: object) => ({ handle: 'p_00000000000000a1', pid: 7, cmd: ['sh', '-c', 'npm run dev'], started_at: now - 150, running: true, exit_code: 0, exited_at: 0, pty: false, timed_out: false, stdout_len: 3, stderr_len: 0, ...over });
let server: ReturnType<typeof Bun.serve>;
let calls: string[] = [];
type Answer = { status?: number; body: unknown };
let answers: Record<string, Answer | ((u: URL) => Answer)> = {};
const home = mkdtempSync(join(tmpdir(), 'pt-sandbox-process-'));

beforeAll(() => {
  server = Bun.serve({ port: 0, fetch(req) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/v1/')) return new Response('');
    calls.push(`${req.method} ${u.pathname}${u.search}`);
    const given = answers[u.pathname], a = typeof given === 'function' ? given(u) : given;
    if (typeof a?.body === 'string') return new Response(a.body, { headers: { 'content-type': 'text/event-stream' } });
    return a ? Response.json(a.body, { status: a.status ?? 200 }) : Response.json({ error: 'no such route' }, { status: 404 });
  } });
});
afterAll(() => { server?.stop(true); rmSync(home, { recursive: true, force: true }); });
const b64 = (s: string) => Buffer.from(s).toString('base64');
const HANDLE = 'p_00000000000000a1';
const output = (over: object) => ({ body: { handle: HANDLE, stdout: b64('one\ntwo\nthree\n'), stderr: b64('warn\n'), encoding: 'base64', stdout_offset: 14, stderr_offset: 5, stdout_dropped: 0, stderr_dropped: 0, running: true, exit_code: 0, ...over } });
beforeEach(() => { calls = []; answers = {}; });

// bun test's NODE_ENV=test silences the usage text.
const { NODE_ENV: _, PLATINUM_OUTPUT: __, ...inherited } = process.env;
const env = () => ({ ...inherited, HOME: home, XDG_CONFIG_HOME: home, PLATINUM_API_KEY: 'pt_live_test', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, NO_COLOR: '1' });
async function pt(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, 'sandbox', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: env() });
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

test('a reader of one stream that leaves does not cut the other short', async () => {
  const size = 256 * 1024, whole = b64('x'.repeat(size));
  answers[`/v1/sandboxes/${SBX}/processes/${HANDLE}/logs`] = output({ stdout: whole, stderr: whole });
  // The one stream goes to a reader that takes 8 bytes and leaves, the other to one that starts late and counts.
  const left = 'head -c 8 >/dev/null', stays = '{ sleep 1; wc -c; }';
  for (const line of [`{ "$@" 2>&1 >&3 3>&- | ${left}; echo "\${PIPESTATUS[0]}" >&4; } 3>&1 | ${stays}`, `{ "$@" 3>&- | ${left}; echo "\${PIPESTATUS[0]}" >&4; } 2>&1 | ${stays}`]) {
    const p = Bun.spawn(['bash', '-c', `exec 4>&1; ${line}`, '-', process.execPath, MAIN, 'sandbox', 'logs', SBX, '--process', HANDLE], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: env() });
    expect((await new Response(p.stdout).text()).trim().split(/\s+/).map(Number)).toEqual([0, size]);
  }
}, 30_000);

// A sandbox set to keep more than the 4 MiB one read returns. `written` can grow between two reads.
const MAX = 4 * 1024 * 1024, PROC = `/v1/sandboxes/${SBX}/processes/${HANDLE}`;
function bigBuffer(written: () => Buffer, keeps = Infinity) {
  answers[PROC] = () => ({ body: proc({ handle: HANDLE, running: false, stdout_len: written().length, stderr_len: 0 }) });
  answers[`${PROC}/logs`] = (u) => {
    const all = written(), asked = Number(u.searchParams.get('stdout_offset') ?? 0), from = Math.max(asked, all.length - keeps);
    const bytes = all.subarray(from, from + MAX);
    return output({ stdout: bytes.toString('base64'), stdout_offset: from + bytes.length, stdout_dropped: from - asked, stderr: '', stderr_offset: 0, running: false, drained: true });
  };
}
const long = (size: number, end: string) => Buffer.concat([Buffer.alloc(size, 'x'.repeat(63) + '\n'), Buffer.from(end)]);

test('more output than one read returns is read to its end before the last lines are cut', async () => {
  const all = long(2 * MAX, 'before last\nlast\n');
  bigBuffer(() => all);
  expect((await pt('logs', SBX, '--process', HANDLE, '--tail', '2')).out).toBe('before last\nlast\n');
  expect((await pt('logs', SBX, '--process', HANDLE)).out.length).toBe(all.length);
  // It writes on between two reads, and the buffer rolls over: what is printed is one piece, and the rest is counted.
  const more = long(3 * MAX, 'last\n');
  let reads = 0;
  bigBuffer(() => (reads++ ? more : more.subarray(0, MAX + 10)), MAX + 100);
  const r = await pt('logs', SBX, '--process', HANDLE);
  expect([r.out.length, r.err]).toEqual([MAX + 100, `[… the first ${more.length - MAX - 100} bytes of stdout are no longer kept …]\n`]);
}, 30_000);

test.if(existsSync('/dev/full'))('logs fails when what it says cannot be written', async () => {
  answers[`${PROC}/logs`] = output({ stdout: '', stderr: '' });
  const p = Bun.spawn(['bash', '-c', '"$@" 2>/dev/full', '-', process.execPath, MAIN, 'sandbox', 'logs', SBX, '--process', HANDLE], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', env: env() });
  expect(await p.exited).toBe(1);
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
  expect(empty.err).toContain('the app log is empty');
  expect(empty.err).toContain(`pt sandbox logs ${SBX} --process HANDLE`);
  answers[path] = { body: { ...base, exists: false, lines: [], truncated: false } };
  const none = await pt('logs', SBX);
  expect([none.code, none.out]).toEqual([1, '']);
  expect(none.err).toContain('the app log file is missing in this sandbox (/var/log/pt-app.log)');
  expect(none.err).toContain(`pt sandbox logs ${SBX} --process HANDLE`);
  const json = await pt('logs', SBX, '-o', 'json');
  expect([json.code, JSON.parse(json.out).exists]).toEqual([1, false]);
  answers[path] = { body: { source: 'boot', path: '/var/log/celld-boot.log', sources: ['celld', 'boot'], exists: false, lines: [], truncated: false } };
  expect((await pt('logs', SBX, '--source', 'boot')).err).toContain('log files of this sandbox: celld, boot');
}, 30_000);

test('logs refuses what it cannot read before it asks', async () => {
  for (const [flags, why] of [
    ...['0', 'x', '1e2', '0x10', '1.5', '+5', ' 5', '-3', '9'.repeat(400)].map((n) => [[`--tail=${n}`], '--tail must be'] as const),
    [['--tail', '2001'], 'at most 2000 lines'], [['--tail'], '--tail needs a value'], [['--tail', '1', '--tail', '2'], 'more than once'],
    [['--proces', HANDLE], 'unknown flag --proces'], [['more'], 'too many words'], [['--process', HANDLE, '-o', 'xml'], '--output is not table, json or yaml'],
    [['--process', HANDLE, '--source', 'app'], 'pass one of them'], [['--process', '../x'], 'process handle must be'],
    [['--follow'], '--follow needs --process'], [['-f', '--process', HANDLE, '-o', 'yaml'], 'one JSON object per line'],
    [['--process', HANDLE, '--folow'], 'unknown flag --folow'], [['--process', HANDLE, '--follow=no'], '--follow is on or off']] as const) {
    const r = await pt('logs', SBX, ...flags);
    expect([r.code, r.err.includes(why)]).toEqual([1, true]);
  }
  expect(calls).toEqual([]);
}, 30_000);

const at = `/v1/sandboxes/${SBX}/processes/${HANDLE}`;
const frame = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;

test('logs --follow prints what comes until the process exits, and --tail goes on at the next byte', async () => {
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

const events = (r: { out: string }) => r.out.trimEnd().split('\n').map((l) => JSON.parse(l));

test('--tail -f says what the first read had already lost, unless the lines asked for are whole', async () => {
  answers[`${at}/logs`] = output({ stdout: b64('the end of a long line'), stdout_offset: 922, stdout_dropped: 900, stderr_dropped: 0 });
  answers[`${at}/stream`] = { body: frame('exit', { exit_code: 0 }) };
  const follow = ['logs', SBX, '--process', HANDLE, '-f', '--tail'];
  const r = await pt(...follow, '1');
  expect([r.out, r.err]).toEqual(['the end of a long line', '\n[… 900 bytes of stdout are no longer kept …]\nwarn\nprocess exited 0\n']);
  expect(events(await pt(...follow, '1', '-o', 'json')).slice(0, 2)).toEqual([
    { type: 'gap', stream: 'stdout', dropped: 900, offset: 0 }, { type: 'stdout', data: 'the end of a long line', offset: 922 },
  ]);
  answers[`${at}/logs`] = output({ stdout_dropped: 900 });
  expect((await pt(...follow, '2')).err).not.toContain('no longer kept');
  expect((await pt(...follow, '3')).err).toContain('900 bytes of stdout');
}, 30_000);

test('--tail -f ends with the first read when it holds everything, and streams when it may not', async () => {
  const follow = ['logs', SBX, '--process', HANDLE, '-f', '--tail', '1'];
  // The record is reclaimed, or every stream slot is taken: neither matters any more.
  for (const [status, code] of [[404, 'process_not_found'], [429, 'too_many_holds']] as const) {
    calls = [];
    answers[`${at}/logs`] = output({ running: false, drained: true, exit_code: 143, signal: 15, timed_out: false });
    answers[`${at}/stream`] = { status, body: { error: 'refused', code } };
    const r = await pt(...follow);
    expect([r.code, r.out, r.err]).toEqual([0, 'three\n', 'warn\nprocess killed (signal 15)\n']);
    expect(events(await pt(...follow, '-o', 'json')).at(-1)).toEqual({ type: 'exit', exit_code: 143, signal: 15, timed_out: false, stdout_offset: 14, stderr_offset: 5 });
    expect(calls.filter((c) => c.includes('/stream'))).toEqual([]);
  }
  answers[`${at}/stream`] = { body: frame('stdout', { data: b64('four\n'), offset: 19 }) + frame('exit', { exit_code: 0 }) };
  for (const drained of [{ drained: false }, {}]) {
    answers[`${at}/logs`] = output({ running: false, ...drained });
    expect((await pt(...follow)).out).toBe('three\nfour\n');
  }
}, 30_000);

test('--tail -f reads more than one read returns to its end before it cuts, then follows from there', async () => {
  const all = long(2 * MAX, 'before last\nlast\n');
  bigBuffer(() => all);
  answers[`${at}/stream`] = { status: 404, body: { error: 'gone', code: 'process_not_found' } };
  const r = await pt('logs', SBX, '--process', HANDLE, '--tail', '1', '-f');
  expect([r.code, r.out, r.err]).toEqual([0, 'last\n', 'process exited 0\n']);
}, 30_000);

test('-f says how the process ended on a line of its own', async () => {
  // On a terminal and with 2>&1 the two outputs are one: an unfinished line of either is ended first, on stderr.
  answers[`${at}/stream`] = { body: frame('stdout', { data: b64('no newline'), offset: 10 }) + frame('exit', { exit_code: 1 }) };
  const p = Bun.spawn(['bash', '-c', '"$@" 2>&1', '-', process.execPath, MAIN, 'sandbox', 'logs', SBX, '--process', HANDLE, '-f'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', env: env() });
  expect(await new Response(p.stdout).text()).toBe('no newline\nprocess exited 1\n');
  expect((await pt('logs', SBX, '--process', HANDLE, '-f')).out).toBe('no newline');
  // With stdout elsewhere, what it printed last does not end the line on stderr.
  answers[`${at}/stream`] = { body: frame('stderr', { data: b64('warning'), offset: 7 }) + frame('stdout', { data: b64('done\n'), offset: 5 }) + frame('exit', { exit_code: 3 }) };
  expect(await pt('logs', SBX, '--process', HANDLE, '-f')).toEqual({ code: 0, out: 'done\n', err: 'warning\nprocess exited 3\n' });
  answers[`${at}/stream`] = { body: frame('stderr', { data: b64('no newline'), offset: 10 }) + frame('exit', { exit_code: 1 }) };
  expect((await pt('logs', SBX, '--process', HANDLE, '-f')).err).toBe('no newline\nprocess exited 1\n');
}, 30_000);

test('-f -o json puts a character back together that two reads split, and only then', async () => {
  const bytes = (...b: number[]) => Buffer.from(b).toString('base64');
  const follow = ['logs', SBX, '--process', HANDLE, '-f', '--tail', '5', '-o', 'json'];
  answers[`${at}/logs`] = output({ stdout: bytes(0x61, 0xf0, 0x9f), stdout_offset: 3, stderr: '', stderr_offset: 0 });
  answers[`${at}/stream`] = { body: frame('stdout', { data: bytes(0x98), offset: 4 }) + frame('stderr', { data: bytes(0xef, 0xbb, 0xbf, 0x62), offset: 4 }) + frame('stdout', { data: bytes(0x80, 0xc3), offset: 6 }) + frame('exit', { exit_code: 0 }) };
  expect(events(await pt(...follow))).toEqual([
    { type: 'stdout', data: 'a', offset: 3 }, { type: 'stderr', data: '\ufeffb', offset: 4 }, { type: 'stdout', data: '😀', offset: 6 },
    { type: 'stdout', data: '\ufffd', offset: 6 }, { type: 'exit', exit_code: 0, stdout_offset: 6, stderr_offset: 4 },
  ]);
  // The byte after a gap does not finish the character before it.
  answers[`${at}/stream`] = { body: frame('stdout', { data: bytes(0x98, 0x80, 0x7a), offset: 13, dropped: 7 }) + frame('exit', { exit_code: 0 }) };
  expect(events(await pt(...follow)).slice(1)).toEqual([
    { type: 'stdout', data: '\ufffd', offset: 3 }, { type: 'gap', stream: 'stdout', dropped: 7, offset: 3 },
    { type: 'stdout', data: '\ufffd\ufffdz', offset: 13 }, { type: 'exit', exit_code: 0, stdout_offset: 13, stderr_offset: 0 },
  ]);
}, 30_000);

// A slow reader. The CLI runs on Node here, as it does when installed: on Bun 1.3 fetch reads a whole answer at once, however slow its reader is.
const MIB = 1024 * 1024, WHOLE = 96 * MIB, NODE = Bun.which('node')!;
const BUILT = join(home, 'cli', 'pt.mjs');
let sent = 0;   // how much of WHOLE the CLI took
let onto: 'stdout' | 'stderr' = 'stdout';
// Every request is answered with WHOLE bytes, as fast as they are read. Not Bun.serve, which on Bun 1.3 does not wait for the reader either.
const flood = createServer((s) => {
  let go = () => {};
  s.on('error', () => {}); s.on('drain', () => go()); s.on('close', () => go());
  s.once('data', async () => {
    const data = Buffer.alloc(64 * 1024, 'x'.repeat(63) + '\n').toString('base64');
    s.write('HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n');
    for (sent = 0; sent < WHOLE && !s.destroyed;) {
      sent += 64 * 1024;
      if (!s.write(frame(onto, { data, offset: sent }))) await new Promise<void>((done) => { go = done; });
    }
    s.end(frame('exit', { exit_code: 0 }));
  });
});
beforeAll(async () => {
  // In a process of its own: after other test files, Bun.build in this one can fail with "Unseekable reading file: socket:[…]".
  const built = Bun.spawn([process.execPath, 'build', MAIN, '--target=node', `--outfile=${BUILT}`], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
  expect([await built.exited, await new Response(built.stderr).text()]).toEqual([0, '']);
  await new Promise<void>((up) => flood.listen(0, '127.0.0.1', up));
});
afterAll(() => { flood.close(); });
const floodEnv = () => ({ ...env(), PLATINUM_API_URL: `http://127.0.0.1:${(flood.address() as AddressInfo).port}` });
/** Runs `pt sandbox logs -f` with one of its outputs going into `reader`; the last line is its exit code. */
function piped(program: string, event: 'stdout' | 'stderr', flags: readonly string[], reader: string) {
  onto = event; sent = 0;
  return Bun.spawn(
    ['bash', '-c', `"$@" ${event === 'stderr' ? '2>&1 >/dev/null' : ''} | ${reader}; echo "\${PIPESTATUS[0]}"`, '-', program, BUILT, 'sandbox', 'logs', SBX, '--process', HANDLE, '-f', ...flags],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: floodEnv() });
}

for (const [what, event, flags] of [['stdout', 'stdout', []], ['stderr', 'stderr', []], ['JSON', 'stdout', ['-o', 'json']]] as const) {
  test(`-f waits for a slow reader of ${what}, then gives it every byte`, async () => {
    const p = piped(NODE, event, flags, `{ sleep 3; tr -cd x | wc -c; }`);
    await Bun.sleep(2000);
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThan(WHOLE / 2);   // what the pipe and the sockets hold; the rest was not asked for
    const [count, code] = (await new Response(p.stdout).text()).trim().split(/\s+/).map(Number);
    // "exited" on stderr and "exit" in JSON have an x too.
    expect([count, code]).toEqual([WHOLE / 64 * 63 + (what === 'stdout' ? 0 : what === 'stderr' ? 1 : 2), 0]);
  }, 60_000);

  test(`-f stops when the reader of ${what} leaves while it waits, on Node and on Bun`, async () => {
    for (const program of [NODE, process.execPath]) {
      const p = piped(program, event, flags, 'sleep 2');
      expect((await new Response(p.stdout).text()).trim()).toBe('0');
      if (program === NODE) expect(sent).toBeLessThan(WHOLE);
    }
  }, 30_000);
}

test('Ctrl-C ends -f while it waits for its reader', async () => {
  onto = 'stdout'; sent = 0;
  const fifo = join(home, 'fifo');
  expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
  const fd = openSync(fifo, 'r+');   // open for reading too, and never read
  const p = Bun.spawn([NODE, BUILT, 'sandbox', 'logs', SBX, '--process', HANDLE, '-f'], { stdin: 'ignore', stdout: fd, stderr: 'ignore', env: floodEnv() });
  for (let last = -1; sent === 0 || sent !== last; await Bun.sleep(500)) last = sent;
  p.kill('SIGINT');
  await p.exited;
  closeSync(fd);
  expect(p.signalCode).toBe('SIGINT');
}, 30_000);
