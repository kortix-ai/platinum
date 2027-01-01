// `pt app log-target …` against a stub API: what is sent, that a header's value and an address with a token come only from a
// pipe or a hidden prompt, and that nothing the command prints has them.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { onTerminal } from './on-terminal';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts'), ROOT = '/v1/apps/log-targets';
const SECRET = 'Bearer dummy=key: 1', URL_ = 'https://logs.example/in/dummy-token';
const VIEW = {
  id: 'alt_1', format: 'otlp', host: 'logs.example', header_names: ['authorization'], app_id: null, status: 'no_data', since: null, http_status: null, error: null,
  last_sent_at: null, sent_lines: 0, sent_bytes: 0, dropped_lines: 0, waiting_bytes: 0, oldest_waiting_at: null, created_at: '2026-12-28T10:00:00.000Z', updated_at: '2026-12-28T10:00:00.000Z',
};
const HOW = [
  { ...VIEW, status: 'ok', last_sent_at: '2026-12-28T10:05:00.123Z', waiting_bytes: 300 * 1024 },
  { ...VIEW, id: 'alt_2', format: 'jsonl', header_names: [], app_id: 'app_1', status: 'failing', since: '2026-12-28T09:00:00.000Z', http_status: 503, dropped_lines: 12, waiting_bytes: 5 * 1024 ** 2 },
  { ...VIEW, id: 'alt_3', status: 'off', since: '2026-12-25T09:00:00.000Z', error: 'certificate' },
];

let server: ReturnType<typeof Bun.serve>, targets: object[] = [], says: { status: number; body: object } | null = null;
let seen: { method: string; path: string; body: any }[] = [];
beforeAll(() => {
  server = Bun.serve({ port: 0, async fetch(req) {
    const path = new URL(req.url).pathname, body = ['POST', 'PATCH'].includes(req.method) ? await req.json() as any : null;
    if (path.startsWith('/v1/')) seen.push({ method: req.method, path, body });
    if (says) return Response.json(says.body, { status: says.status });
    if (path.endsWith('/test')) return Response.json({ ok: true, http_status: 200, error: null });
    if (req.method === 'DELETE') return Response.json({ ok: true });
    if (req.method === 'GET') return Response.json({ log_targets: targets, limit: 3 });
    return Response.json({ ...VIEW, app_id: body.app_id ?? null, format: body.format ?? 'otlp', header_names: Object.keys(body.headers ?? { authorization: '' }) }, { status: req.method === 'POST' ? 201 : 200 });
  } });
});
afterAll(() => server?.stop(true));
beforeEach(() => { seen = []; targets = HOW; says = null; });

const line = (args: string[]) => [process.execPath, MAIN, 'app', 'log-target', ...args, '--api-url', `http://127.0.0.1:${server.port}`];
const env = { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' };
async function pt(args: string[], stdin = ''): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(line(args), { stdin: new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe', env });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

describe('pt app log-target', () => {
  test('add sends the piped values as they are, and shows none of them, with --debug and -o json too', async () => {
    const plain = await pt(['add', '--url', 'https://logs.example/v1/logs']);
    expect([plain.code, plain.err.includes('alt_1: the log lines of all apps go to logs.example')]).toEqual([0, true]);
    const r = await pt(['add', '--url', '-', '--format', 'jsonl', '--app', 'app_1', '--header', 'Authorization', '--header', 'x-org', '--debug', '-o', 'json'], `${URL_}\n${SECRET}\n7\n`);
    expect([r.code, JSON.parse(r.out).id]).toEqual([0, 'alt_1']);
    expect(seen).toEqual([
      { method: 'POST', path: ROOT, body: { format: 'otlp', url: 'https://logs.example/v1/logs' } },
      { method: 'POST', path: ROOT, body: { format: 'jsonl', app_id: 'app_1', url: URL_, headers: { Authorization: SECRET, 'x-org': '7' } } },
    ]);
    expect(r.err).toContain('"url":"https://logs.example/[redacted]","headers":{"Authorization":"[redacted]","x-org":"[redacted]"}');
    for (const secret of ['dummy-token', SECRET]) expect(r.out + r.err).not.toContain(secret);
  });

  test('on a terminal each value is asked for by its name, and what is typed does not show', async () => {
    const { code, shown } = await onTerminal([['address (not echoed): ', `${URL_}\r`], ['value of authorization (not echoed): ', `${SECRET}\r`]], line(['add', '--url', '-', '--header', 'authorization']), env);
    expect([code, shown.includes('go to logs.example'), shown.includes('dummy')]).toEqual([0, true, false]);
    expect(seen.map((c) => c.body)).toEqual([{ format: 'otlp', url: URL_, headers: { authorization: SECRET } }]);
  }, 30_000);

  test('a line that is missing or too many, and a value typed after a header, are refused before any call and not repeated', async () => {
    for (const [args, stdin, want] of [
      [['--header', `authorization: ${SECRET}`], '', '--header takes the name of a header alone'],
      [['--header', `authorization=${SECRET}`], '', '--header takes the name of a header alone'],
      [['--header', 'a', '--header', 'A'], '1\n2', '--header names the same header twice'],
      [['--header', 'authorization', '--header', 'x-org'], SECRET, 'the pipe must hold 2 lines: the value of authorization, the value of x-org'],
      [['--header', 'authorization'], `${SECRET}\nmore`, 'the pipe must hold one line: the value of authorization'],
      [['--header', 'authorization'], '', 'the value is empty'],
      [['--format', 'syslog'], '', '--format is otlp or jsonl'],
    ] as const) {
      const r = await pt(['add', '--url', 'https://logs.example/', ...args], stdin);
      expect([args, r.code, r.err.includes(want), (r.out + r.err).includes(SECRET)]).toEqual([args, 1, true, false]);
    }
    expect(seen).toEqual([]);
  }, 30_000);

  test('ls shows how each one does, and says why one fails; -o json is the whole answer', async () => {
    const { out, err } = await pt(['ls']);
    expect(out).toMatch(/alt_1 +logs\.example +otlp +authorization +all apps +ok +2026-12-28 10:05:00 +300 KiB +0 lines/);
    expect(out).toMatch(/alt_2 +logs\.example +jsonl +- +app_1 +failing +- +5 MiB +12 lines/);
    expect(err).toContain('alt_2: fails since 2026-12-28 09:00:00 (it answered HTTP 503)\n');
    expect(err).toContain('alt_3: switched off since 2026-12-25 09:00:00, after it failed for days (its certificate is not valid). Once it is right again: pt app log-target set alt_3 --resume\n');
    expect(JSON.parse((await pt(['ls', '-o', 'json'])).out)).toEqual({ log_targets: HOW, limit: 3 });
    targets = [VIEW];
    expect((await pt(['ls'])).out).toContain('nothing sent yet');
    targets = [];
    expect((await pt(['ls'])).err).toContain('log lines are not sent anywhere');
  }, 30_000);

  test('set sends only what was given; a new address without its headers is refused in words of the command line', async () => {
    await pt(['set', 'alt_1', '--resume']);
    await pt(['set', 'alt_1', '--url', 'https://new.example/', '--clear-headers']);
    expect((await pt(['set', 'alt_1', '--header', 'x-key'], SECRET)).err).toContain('alt_1 sends to logs.example, with x-key');
    expect(seen).toEqual([{ resume: true }, { url: 'https://new.example/', headers: {} }, { headers: { 'x-key': SECRET } }].map((body) => ({ method: 'PATCH', path: `${ROOT}/alt_1`, body })));
    expect((await pt(['set', 'alt_1'])).err).toContain('nothing to change');
    expect((await pt(['set', 'alt_1', '--clear-headers', '--header', 'x'], '1')).err).toContain('--header and --clear-headers: give one');
    expect(seen.length).toBe(3);
    says = { status: 400, body: { error: 'send the headers again with a new `url` (authorization), or `headers: {}` for none', code: 'headers_required' } };
    const r = await pt(['set', 'alt_1', '--url', 'https://new.example/']);
    expect([r.code, r.err.includes('give --header for each (pt app log-target ls has their names), or --clear-headers for none')]).toEqual([1, true]);
  }, 30_000);

  test('test says what the target answered and exits with 1 if it did not take the line; rm asks for that one', async () => {
    const ok = await pt(['test', 'alt_1']);
    expect([ok.code, ok.err]).toEqual([0, '✓ the line was taken: it answered HTTP 200\n']);
    expect((await pt(['rm', 'alt_1'])).code).toBe(0);
    expect(seen.map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${ROOT}/alt_1/test`, `DELETE ${ROOT}/alt_1`]);
    for (const [body, want] of [[{ ok: false, http_status: 401, error: null }, 'the line was not taken: it answered HTTP 401'], [{ ok: false, http_status: null, error: 'name' }, 'the line was not taken: its name was not found']] as const) {
      says = { status: 200, body };
      const r = await pt(['test', 'alt_1', '-o', 'json']);
      expect([r.code, JSON.parse(r.out), r.err.includes(want)]).toEqual([1, body, true]);
    }
  }, 30_000);

  test('a server from before says so, one that does not read logs keeps its words, and so does a wrong app', async () => {
    const old = 'this server cannot send the logs of apps anywhere yet';
    for (const [args, status, body, want] of [
      [['ls'], 404, { error: 'app not found' }, old],
      [['ls'], 404, { error: 'this installation does not read the logs of apps, so there is nothing to send', code: 'telemetry_off' }, 'does not read the logs of apps'],
      [['add', '--url', 'https://logs.example/'], 404, { error: 'no such route', code: 'not_found' }, old],
      [['add', '--url', 'https://logs.example/', '--app', 'app_x'], 404, { error: 'app not found', code: 'not_found' }, 'app not found'],
      [['rm', 'alt_x'], 404, { error: 'there is no such log target', code: 'not_found' }, 'there is no such log target'],
      [['set', 'alt_1', '--clear-headers'], 409, { error: 'the stored address cannot be read any more: send `url` too', code: 'url_required' }, 'give --url too'],
    ] as const) {
      says = { status, body };
      const r = await pt([...args]);
      expect([args, r.code, r.err.includes(want)]).toEqual([args, 1, true]);
    }
  }, 30_000);
});
