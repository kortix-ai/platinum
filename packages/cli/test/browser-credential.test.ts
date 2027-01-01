// `pt browser credential …` against a stub API: what is sent, that the password and the TOTP secret come only from a
// pipe or a hidden prompt, and that nothing the command prints has them.
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BCR = 'bcr_01JQXY7Z8Q0000000000000005';
const OTHER = 'bcr_01JQXY7Z8Q0000000000000006';
const VIEW = {
  id: BCR, name: 'shop', origins: ['https://a.example', 'https://b.example'], login_url: null, has_totp: true,
  last_used_at: null, last_outcome: 'logged_in', created_at: '2026-12-23T00:00:00.000Z', updated_at: '2026-12-23T00:00:00.000Z',
};
const PASSWORD = ' DUMMY,pw== ', TOTP = 'DUMMYSEEDDUMMYSEED', USERNAME = 'dummy-user@a.example';
const ROOT = '/v1/browsers/credentials';

let server: ReturnType<typeof Bun.serve>, off = false, stuck = false, busy = 0, rows: any[] = [];
const seen: { method: string; path: string; body?: any }[] = [];
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      seen.push({ method: req.method, path: u.pathname + u.search, ...(req.method === 'POST' || req.method === 'PATCH' ? { body: await req.json() } : {}) });
      if (off) return Response.json({ error: 'saved logins are not enabled for this organization', code: 'credentials_not_enabled' }, { status: 404 });
      if (busy && req.method !== 'GET') {
        // The login loses its name to another one while the write is retried.
        busy--; rows = [{ ...VIEW, name: 'old' }, { ...VIEW, id: OTHER }];
        return Response.json({ error: 'try again', code: 'overloaded' }, { status: 503, headers: { 'retry-after': '0' } });
      }
      if (req.method === 'DELETE') return Response.json({ id: BCR, deleted: true });
      if (u.pathname === ROOT && req.method === 'GET') { const at = Number(u.searchParams.get('offset') ?? 0); return Response.json({ rows: rows.slice(at, at + 1), total: rows.length + (stuck ? 1 : 0), has_more: stuck || at + 1 < rows.length }); }
      return Response.json(VIEW, { status: req.method === 'POST' ? 201 : 200 });
    },
  });
});
afterAll(() => server?.stop(true));
beforeEach(() => { seen.length = 0; off = false; stuck = false; busy = 0; rows = [{ ...VIEW, id: OTHER, name: 'blog' }, VIEW]; });

const line = (args: string[]) => [process.execPath, MAIN, 'browser', 'credential', ...args, '--api-url', `http://127.0.0.1:${server.port}`];
const env = { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' };
async function pt(args: string[], stdin = ''): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(line(args), { stdin: new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe', env });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}
/** Any line of pt, as typed. */
async function any(words: string[]): Promise<{ code: number; all: string }> {
  const p = Bun.spawn([process.execPath, MAIN, ...words], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...env, NODE_ENV: '', PLATINUM_API_URL: `http://127.0.0.1:${server.port}` } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, all: out + err };
}
/** The command on a real terminal: each answer is typed once its question is there. Everything the terminal showed. */
const TERMINAL = `import json,os,pty,select,sys
steps=json.loads(sys.stdin.read()); pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[1],sys.argv[1:])
out=b''
while select.select([fd],[],[],20)[0]:
    try: b=os.read(fd,4096)
    except OSError: break
    if not b: break
    out+=b
    if steps and steps[0][0].encode() in out: os.write(fd,steps.pop(0)[1].encode())
sys.stdout.write(out.decode())`;
async function typed(args: string[], steps: [string, string][]): Promise<string> {
  const p = Bun.spawn(['python3', '-c', TERMINAL, ...line(args)], { stdin: new TextEncoder().encode(JSON.stringify(steps)), stdout: 'pipe', env });
  return await new Response(p.stdout).text();
}

describe('pt browser credential', () => {
  test('create sends the piped password as it is, and prints no secret and no username, with --debug too', async () => {
    const r = await pt(['create', 'shop', '--origin', 'https://a.example,https://b.example', '--username', USERNAME, '--login-url', 'https://a.example/in', '--debug', '--no-input'], `${PASSWORD}\n`);
    expect([r.code, seen]).toEqual([0, [{ method: 'POST', path: ROOT, body: { name: 'shop', origins: ['https://a.example', 'https://b.example'], username: USERNAME, login_url: 'https://a.example/in', password: PASSWORD } }]]);
    expect(r.out).toContain(BCR);
    expect(r.out + r.err).not.toMatch(/dummy/i);
  });

  test('with --totp the pipe is the password, then the TOTP secret; no --username sends an empty one', async () => {
    const r = await pt(['create', 'shop', '--origin', 'https://a.example', '--origin', 'https://b.example', '--totp'], `${PASSWORD}\r\n${TOTP}\n`);
    expect([r.code, seen[0]?.body]).toEqual([0, { name: 'shop', origins: ['https://a.example', 'https://b.example'], username: '', password: PASSWORD, totp_secret: TOTP }]);
    expect(r.out + r.err).not.toMatch(/dummy/i);
  });

  test('on a terminal both are asked for and neither shows; Ctrl-C sends nothing', async () => {
    const args = ['create', 'shop', '--origin', 'https://a.example', '--totp'];
    const shown = await typed(args, [['password (not echoed): ', `${PASSWORD}\r`], ['otpauth:// URI (not echoed): ', `${TOTP}\r`]]);
    expect(seen.map((s) => s.body)).toEqual([{ name: 'shop', origins: ['https://a.example'], username: '', password: PASSWORD, totp_secret: TOTP }]);
    expect(shown).toContain(BCR);
    expect(shown).not.toMatch(/dummy/i);
    seen.length = 0;
    expect(await typed(args, [['password (not echoed): ', `${PASSWORD}\r`], ['otpauth:// URI (not echoed): ', 'DUMMY\x03']])).toContain('cancelled');
    expect(await typed([...args, '--no-input'], [])).toContain('| pt browser credential create NAME');
    expect(seen).toEqual([]);
  }, 30_000);

  test('a secret typed on the command line, or one that is missing, is refused, not repeated, and nothing is sent', async () => {
    const create = ['create', 'shop', '--origin', 'https://a.example'];
    const refused: [string[], string, string][] = [
      ...[['--password', 'DUMMY'], ['--password=DUMMY'], ['--totp', 'DUMMY'], ['--totp=DUMMY'], ['--totp-secret', 'DUMMY'], ['--totpSecret=DUMMY'], ['-password', 'DUMMY'], ['--password', '--DUMMY'], ['--totp', '-DUMMY'], ['--password', '--DUMMY=x']].map((f): [string[], string, string] => [[...create, ...f], 'DUMMY', 'never typed on the command line']),
      ...[['--password', 'DUMMY'], ['--password=DUMMY'], ['--totp', 'DUMMY'], ['--totp-secret=DUMMY']].map((f): [string[], string, string] => [['update', 'shop', ...f], 'DUMMY', 'never typed on the command line']),
      [create, '', 'the value is empty'], [[...create, '--totp'], 'DUMMY\n', 'must hold two lines'],
      [[...create, '--totp'], 'DUMMY\nDUMMY\nDUMMY', 'must hold two lines'], [[...create, '--totp'], 'DUMMY\nDUMMY\n\n', 'must hold two lines'], [create, 'DUMMY\nDUMMY', 'must hold one line: the password'],
      [['update', 'shop', '--totp'], 'DUMMY\nDUMMY', 'must hold one line: the TOTP secret'], [['update', 'shop', '--password', '--totp'], 'DUMMY\n\nDUMMY', 'must hold two lines'],
      [['create', BCR, '--origin', 'https://a.example'], 'DUMMY', 'cannot look like a credential id'], [['update', 'shop', '--name', BCR], '', 'cannot look like a credential id'],
      [['update', 'shop', '--username', 'DUMMY', '--clear-username'], '', 'cannot be used together'], [['rm', 'shop'], '', 'pass --yes'], [['rm', 'shop', '--yes=no'], '', '--yes is on or off'],
      [['list', '--limit', '201'], '', 'from 1 to 200'],
      [[...create, '--username', '--totp'], 'DUMMY', '--username needs a value'], [['create', 'shop', '--origin', ','], 'DUMMY', '--origin has an empty place'], [['update', 'shop', '--origin', 'https://a.example,,https://b.example'], '', '--origin has an empty place'],
      [['update', '--password', 'DUMMY'], '', 'never typed on the command line'], [['create', 'shop', 'DUMMY', '--origin', 'https://a.example'], 'DUMMY', 'too many words'],
      [['create', 'shop'], 'DUMMY', '--origin is missing'], [[...create, '--user', 'DUMMY'], 'DUMMY', 'unknown flag'], [[...create, '--username', 'a', '--username', 'DUMMY'], 'DUMMY', 'more than once'],
      [['rm', 'shop', '-dry-run'], '', 'unknown flag'], [['rm', 'shop', '--dry-run'], '', 'unknown flag'], [['rm', 'shop', 'shop2'], '', 'too many words'], [['rm', 'shop', '-o', 'xml'], '', 'not table, json or yaml'],
      [['update', 'shop', '--clear-totp=maybe'], '', 'never typed on the command line'], [['update', 'shop', '--clear-login'], '', 'unknown flag'],
      [['list', '--limit', '0x10'], '', '--limit must be a whole number'], [['list', '--limt', '5'], '', 'unknown flag'],
      [['update', 'shop'], 'DUMMY', 'nothing to update'], [['update', 'shop', '--totp', '--clear-totp'], 'DUMMY', 'cannot be used together'],
    ];
    const got = await Promise.all(refused.map(async ([args, stdin, says]) => {
      const r = await pt(args, stdin);
      return [args, r.code, r.err.includes(says) ? says : r.err, (r.out + r.err).includes('DUMMY')];
    }));
    expect(got).toEqual(refused.map(([args, , says]) => [args, 1, says, false]));
    expect(seen).toEqual([]);
  }, 30_000);

  test('an origin or a login URL the API would refuse is refused here, not repeated, and nothing is sent', async () => {
    const origins = ['https://user:DUMMY@a.example', 'https://DUMMY@a.example', 'http://a.example', 'https://a.example/DUMMY', 'https://a.example?DUMMY', 'https://a.example#DUMMY', 'https://*.DUMMY.example', 'https://a.example.', 'DUMMY', 'https://a.example,https://user:DUMMY@b.example'];
    const urls = ['https://user:DUMMY@a.example/in', 'http://a.example/DUMMY', 'DUMMY'];
    const lines = [
      ...origins.flatMap((o) => [[['create', 'shop', '--origin', o], '--origin takes https origins only'], [['update', 'shop', '--origin', o], '--origin takes https origins only']]),
      ...urls.flatMap((u) => [[['create', 'shop', '--origin', 'https://a.example', '--login-url', u], '--login-url must be'], [['update', 'shop', '--login-url', u], '--login-url must be']]),
    ] as [string[], string][];
    const got = await Promise.all(lines.map(async ([args, says]) => { const r = await pt(args, PASSWORD); return [args, r.code, r.err.includes(says), /DUMMY/i.test(r.out + r.err)]; }));
    expect(got).toEqual(lines.map(([args]) => [args, 1, true, false]));
    expect(seen).toEqual([]);
    expect((await pt(['update', 'shop', '--origin', 'https://A.example:8443/', '--login-url', 'https://a.example:8443/in?next=/x#y'])).code).toBe(0);
    expect(seen.at(-1)?.body).toEqual({ origins: ['https://A.example:8443/'], login_url: 'https://a.example:8443/in?next=/x#y' });
  }, 30_000);

  test('update sends only what is named', async () => {
    const runs: [string[], string, object][] = [
      [['--name', 'shop2', '--origin', 'https://c.example', '--username', 'u'], '', { name: 'shop2', origins: ['https://c.example'], username: 'u' }],
      [['--password'], PASSWORD, { password: PASSWORD }], [['--totp'], `${TOTP}\n`, { totp_secret: TOTP }],
      [['--password', '--totp'], `${PASSWORD}\n${TOTP}`, { password: PASSWORD, totp_secret: TOTP }],
      [['--clear-login-url', '--clear-totp', '--clear-username'], '', { username: '', login_url: null, totp_secret: null }],
    ];
    for (const [args, stdin] of runs) expect((await pt(['update', 'shop', ...args], stdin)).code).toBe(0);
    expect(seen.filter((s) => s.method !== 'GET')).toEqual(runs.map(([, , body]) => ({ method: 'PATCH', path: `${ROOT}/${BCR}`, body })));
  });

  test('list, get and rm take a name or an id', async () => {
    const l = await pt(['list', '--limit', '1']);
    expect(l.out).toMatch(new RegExp(`^${OTHER} +blog +https://a.example,https://b.example +yes +logged_in`, 'm'));
    expect(l.err).toContain('showing 1 of 2; next page: --offset 1');
    expect((await pt(['get', 'shop'])).out).toContain('has_totp');
    expect((await pt(['rm', BCR, '--yes'])).err).toContain(`deleted shop (${BCR})`);
    expect(JSON.parse((await pt(['rm', 'shop', '--yes', '-o', 'json'])).out)).toEqual({ id: BCR, deleted: true });
    const looked = [`GET ${ROOT}?limit=200&offset=0`, `GET ${ROOT}?limit=200&offset=1`];
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([`GET ${ROOT}?limit=1`, `GET ${ROOT}/shop`, ...looked, `DELETE ${ROOT}/${BCR}`, ...looked, `DELETE ${ROOT}/${BCR}`]);
  });

  test('a write that is retried stays with the login it was for, when its name passes to another', async () => {
    for (const args of [['update', 'shop', '--clear-totp'], ['rm', 'shop', '--yes']]) {
      seen.length = 0; busy = 1; rows = [VIEW];
      expect((await pt(args)).code).toBe(0);
      expect(seen.filter((s) => s.method !== 'GET').map((s) => s.path)).toEqual([`${ROOT}/${BCR}`, `${ROOT}/${BCR}`]);
    }
  });

  test('a word that is no login, or two of them, changes nothing', async () => {
    rows.push({ ...VIEW, id: 'bcr_01JQXY7Z8Q0000000000000007', name: BCR });
    for (const [ref, says] of [['nosuch', 'no saved login has that name or id'], [BCR, 'the id of one saved login and the name of another']] as const) {
      for (const args of [['update', ref, '--clear-totp'], ['rm', ref, '--yes']]) expect(await pt(args)).toMatchObject({ code: 1, err: expect.stringContaining(says) });
    }
    expect(seen.filter((s) => s.method !== 'GET')).toEqual([]);
  });

  test('rm says what the delete does and asks', async () => {
    const said = 'No browser can sign in with it any more';
    const no = await typed(['rm', 'shop'], [['[y/N]', 'n\r']]);
    expect([no.includes(`Delete the saved login shop (${BCR})? ${said}`), no.includes('nothing changed'), seen.some((s) => s.method === 'DELETE')]).toEqual([true, true, false]);
    expect(await typed(['rm', 'shop'], [['[y/N]', 'y\r']])).toContain(`deleted shop (${BCR})`);
    expect(seen.at(-1)).toEqual({ method: 'DELETE', path: `${ROOT}/${BCR}` });
  }, 30_000);

  test('a word in the wrong place of a pt browser line is not repeated, whatever is in front of it, and nothing is sent', async () => {
    const typed = [
      ...['--password', '--totp', '--top', '--zzz', '-p'].flatMap((f) => [[f, 'DUMMY'], [`${f}=DUMMY`], [f, '--DUMMY']]), ['DUMMY'], ['--DUMMY'], ['-DUMMY'],
    ];
    const commands = [['browser', 'credential', 'update', 'shop'], ['browser', 'create'], ['browser', 'get', 'x']];
    // At every place on the line, and with --help first too. A bare word before `browser` makes it another command's line.
    const lines = commands.flatMap((c) => typed.flatMap((t) => [...c.keys(), c.length].filter((at) => at > 0 || t[0] !== 'DUMMY').flatMap((at) => {
      const words = [...c.slice(0, at), ...t, ...c.slice(at), '--debug'], b = words.indexOf('browser') + 1;
      return [words, [...words.slice(0, b), '--help', ...words.slice(b)]];
    })));
    const got: unknown[] = [];
    for (let i = 0; i < lines.length; i += 12) got.push(...await Promise.all(lines.slice(i, i + 12).map(async (words) => { const r = await any(words); return [words, words.includes('--help') || r.code, r.all.includes('DUMMY')]; })));
    expect(got).toEqual(lines.map((words) => [words, words.includes('--help') || 1, false]));
    expect(seen).toEqual([]);
  }, 120_000);

  test('an unknown pt browser command is answered with the ones there are', async () => {
    expect((await any(['browser', 'DUMMY'])).all).toMatch(/unknown pt browser command\n.*one of list, ls, create, get, .*credential/);
    expect((await any(['browser', 'credential', 'updat'])).all).toMatch(/unknown pt browser credential command\n.*did you mean pt browser credential update\?/);
  });

  test('flags every command has go beside --password in either order, and --metadata repeats', async () => {
    for (const args of [['--password', '--no-debug'], ['--no-debug', '--password']]) expect((await pt(['update', 'shop', ...args], PASSWORD)).code).toBe(0);
    expect(seen.filter((s) => s.method === 'PATCH').map((s) => s.body)).toEqual([{ password: PASSWORD }, { password: PASSWORD }]);
    seen.length = 0;
    await any(['browser', 'list', '--metadata', 'a=1', '--metadata', 'b=2']);
    expect(seen[0]?.path).toBe('/v1/browsers?metadata%5Ba%5D=1&metadata%5Bb%5D=2');
  });

  test('an empty value is read as not given where a script can have nothing to pass, and refused everywhere else', async () => {
    /** What one line sends, to an API of its own. */
    const sends = async (words: string[]) => {
      const got: string[] = [];
      const api = Bun.serve({ port: 0, async fetch(req) { const u = new URL(req.url); got.push(`${req.method} ${u.pathname}${u.search} ${await req.text()}`.trim()); return Response.json({ ...VIEW, rows: [], handoff: { id: 'h', status: 'done' } }); } });
      try { const r = await any(['browser', ...words, '--api-url', `http://127.0.0.1:${api.port}`]); return { got, all: r.all }; } finally { api.stop(true); }
    };
    const B = '/v1/browsers', taken: [string[], string, string[]][] = [
      [['events'], `GET ${B}/events`, ['cursor', 'limit']], [['events', 'brw_1'], `GET ${B}/brw_1/events`, ['cursor', 'limit']],
      [['list'], `GET ${B}`, ['limit', 'offset']], [['profile', 'list'], `GET ${B}/profiles`, ['limit', 'offset']], [['signing-key', 'list'], `GET ${B}/signing-keys`, ['limit', 'offset']],
      [['extension', 'list'], `GET ${B}/extensions`, ['limit', 'offset']], [['credential', 'list'], `GET ${ROOT}`, ['limit', 'offset']],
      [['recording', 'list', 'brw_1'], `GET ${B}/brw_1/recordings`, ['before', 'limit']], [['captcha', 'show', 'brw_1'], `GET ${B}/brw_1/captcha`, ['limit']],
      [['cdp-url', 'brw_1'], `POST ${B}/brw_1/cdp-url {}`, ['ttl']], [['live-url', 'brw_1'], `POST ${B}/brw_1/live-url {}`, ['ttl']],
      [['handoff', 'start', 'brw_1'], `POST ${B}/brw_1/handoff {}`, ['timeout', 'instructions']], [['handoff', 'complete', 'brw_1'], `POST ${B}/brw_1/handoff/complete {"result":"done"}`, ['note']],
    ];
    const refused: [string[], string[]][] = [
      [['create'], ['browser-profile', 'web-bot-auth-key', 'name', 'region', 'idle-timeout', 'max-duration', 'on-expire']], [['events'], ['since']],
      [['captcha', 'solve', 'brw_1'], ['type', 'action']], [['live-url', 'brw_1'], ['allowed-origins']], [['save-profile', 'brw_1', 'bpf_1'], ['require-origins']],
      [['recording', 'download', 'brw_1', 'brec_1'], ['out']], [['signing-key', 'create'], ['name', 'private-key-file', 'signature-agent']], [['signing-key', 'rotate', 'wba_1'], ['overlap', 'private-key-file']],
      ...[['list'], ['profile', 'list'], ['recording', 'list', 'brw_1'], ['signing-key', 'list']].map((c): [string[], string[]] => [c, ['output', 'profile']]),
    ];
    const lines = [
      ...taken.flatMap(([c, request, flags]) => [...flags.map((f) => [...c, `--${f}`, '']), [...c, ...flags.map((f) => `--${f}=`)]].map((words) => ({ words, want: [request], says: '' }))),
      ...refused.flatMap(([c, flags]) => flags.map((f) => ({ words: [...c, `--${f}`, ''], want: [] as string[], says: `--${f} needs a value` }))),
    ];
    const got: unknown[] = [];
    for (let i = 0; i < lines.length; i += 8) got.push(...await Promise.all(lines.slice(i, i + 8).map(async ({ words, says }) => { const r = await sends(words); return [words.join(' '), r.got, r.all.includes(says) ? says : r.all]; })));
    expect(got).toEqual(lines.map(({ words, want, says }) => [words.join(' '), want, says]));
    // A page that is named is still sent.
    expect((await sends(['events', '--cursor', 'c1', '--limit', '2'])).got).toEqual([`GET ${B}/events?limit=2&cursor=c1`]);
  }, 60_000);

  test('an argument, a list or a number with nothing in it is refused, and nothing is sent', async () => {
    const lines: [string[], string][] = [
      [['events', ''], 'ID is empty'], [['events', '--limit', '5', ''], 'ID is empty'], [['get', ''], 'ID is empty'], [['profile', 'download', 'bpf_1', ''], 'FILE is empty'],
      ...['https://a.example,', ',https://a.example', 'https://a.example,,https://b.example', ' ', ','].flatMap((v): [string[], string][] => [
        [['save-profile', 'brw_1', 'bpf_1', '--require-origins', v], '--require-origins has an empty place'], [['live-url', 'brw_1', '--mode', 'control', '--allowed-origins', v], '--allowed-origins has an empty place']]),
      ...[' ', '0x10', '1e2', '-1', 'soon'].map((v): [string[], string] => [['signing-key', 'rotate', 'wba_1', `--overlap=${v}`], '--overlap must be a whole number']),
    ];
    const got = await Promise.all(lines.map(async ([words, says]) => { const r = await any(['browser', ...words]); return [words, r.code, r.all.includes(says) ? says : r.all]; }));
    expect(got).toEqual(lines.map(([words, says]) => [words, 1, says]));
    expect(seen).toEqual([]);
    await any(['browser', 'signing-key', 'rotate', 'wba_1', '--overlap', '0']);
    expect(seen.map((r) => r.body)).toEqual([{ overlap_seconds: 0 }]);
  }, 30_000);

  test('no flag of pt browser, and no other command, is taken for a secret', async () => {
    const said = 'never typed on the command line';
    const lines = [
      ['browser', 'credential', 'get', '--', '--password=DUMMY'], ['browser', 'create', '--name', 'password', '--help'], ['browser', 'list', '--metadata', 'password=x'], ['browser', 'profile', 'list', '--limit', '2'],
      ['browser', 'credential', 'update', 'shop', '--password', '--totp', '--help'], ['browser', 'credential', 'update', 'shop', '--password', '-o', 'json', '--help'], ['browser', 'credential', 'update', 'shop', '--clear-totp=false', '--clear-login-url'],
      ['browser', 'profile', 'create', 'x', '--persist', '--help'], ['browser', 'signing-key', 'create', '--private-key-file', 'x', '--help'], ['app', 'create', 'browser', '--password', 'x', '--help'], ['secret', 'create', 'browser', '--value', 'x'], ['key', 'list', '--password', 'x', '--help'],
    ];
    const got = await Promise.all(lines.map(async (words) => [words, (await any(words)).all.includes(said)]));
    expect(got).toEqual(lines.map((words) => [words, false]));
  }, 30_000);

  test('a list that says there is more and gives none stops a write', async () => {
    stuck = true;
    for (const args of [['update', 'shop', '--clear-totp'], ['rm', 'shop', '--yes']]) expect(await pt(args)).toMatchObject({ code: 1, err: expect.stringContaining('came back incomplete') });
    expect(seen.filter((s) => s.method !== 'GET')).toEqual([]);
  });

  test('a refusal of the API has no secret in it, with --debug too', async () => {
    off = true;
    const c = await pt(['create', 'shop', '--origin', 'https://a.example', '--username', USERNAME, '--totp', '--debug'], `${PASSWORD}\n${TOTP}`);
    const u = await pt(['update', 'shop', '--password', '--totp', '--debug'], `${PASSWORD}\n${TOTP}`);
    for (const r of [c, u]) { expect([r.code, r.err.includes('[credentials_not_enabled]')]).toEqual([1, true]); expect(r.out + r.err).not.toMatch(/dummy/i); }
  });

  test('an organization without saved logins is told so', async () => {
    off = true;
    const r = await pt(['list']);
    expect([r.code, r.out]).toEqual([1, '']);
    expect(r.err).toContain('(404) saved logins are not enabled for this organization [credentials_not_enabled]');
  });
});
