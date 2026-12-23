// `pt browser credential …` against a stub API: what is sent, that the password and the TOTP secret come only from a
// pipe or a hidden prompt, and that nothing the command prints has them.
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BCR = 'bcr_01JQXY7Z8Q0000000000000005';
const VIEW = {
  id: BCR, name: 'shop', origins: ['https://a.example', 'https://b.example'], login_url: null, has_totp: true,
  last_used_at: null, last_outcome: 'logged_in', created_at: '2026-12-23T00:00:00.000Z', updated_at: '2026-12-23T00:00:00.000Z',
};
const PASSWORD = ' DUMMY,pw== ', TOTP = 'DUMMYSEEDDUMMYSEED', USERNAME = 'dummy-user@a.example';
const ROOT = '/v1/browsers/credentials';

let server: ReturnType<typeof Bun.serve>, off = false;
const seen: { method: string; path: string; body?: any }[] = [];
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      seen.push({ method: req.method, path: u.pathname + u.search, ...(req.method === 'POST' || req.method === 'PATCH' ? { body: await req.json() } : {}) });
      if (off) return Response.json({ error: 'saved logins are not enabled for this organization', code: 'credentials_not_enabled' }, { status: 404 });
      if (req.method === 'DELETE') return Response.json({ id: BCR, deleted: true });
      if (u.pathname === ROOT && req.method === 'GET') return Response.json({ rows: [VIEW], total: 2, has_more: true });
      return Response.json(VIEW, { status: req.method === 'POST' ? 201 : 200 });
    },
  });
});
afterAll(() => server?.stop(true));
beforeEach(() => { seen.length = 0; off = false; });

const line = (args: string[]) => [process.execPath, MAIN, 'browser', 'credential', ...args, '--api-url', `http://127.0.0.1:${server.port}`];
const env = { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' };
async function pt(args: string[], stdin = ''): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(line(args), { stdin: new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe', env });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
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
      ...[['--password', 'DUMMY'], ['--password=DUMMY'], ['--totp', 'DUMMY'], ['--totp=DUMMY'], ['--totp-secret', 'DUMMY'], ['--totpSecret=DUMMY'], ['-password', 'DUMMY']].map((f): [string[], string, string] => [[...create, ...f], 'DUMMY', 'never typed on the command line']),
      ...[['--password', 'DUMMY'], ['--password=DUMMY'], ['--totp', 'DUMMY'], ['--totp-secret=DUMMY']].map((f): [string[], string, string] => [['update', 'shop', ...f], 'DUMMY', 'never typed on the command line']),
      [create, '', 'the value is empty'], [[...create, '--totp'], 'DUMMY\n', 'must hold two lines'],
      [[...create, '--username', '--totp'], 'DUMMY', '--username needs a value'], [['create', 'shop', '--origin', ','], 'DUMMY', '--origin needs a value'],
      [['update', '--password', 'DUMMY'], '', 'never typed on the command line'], [['create', 'shop', 'DUMMY', '--origin', 'https://a.example'], 'DUMMY', 'too many words'],
      [['create', 'shop'], 'DUMMY', '--origin is missing'], [[...create, '--user', 'DUMMY'], 'DUMMY', 'unknown flag --user'], [[...create, '--username', 'a', '--username', 'DUMMY'], 'DUMMY', 'more than once'],
      [['rm', 'shop', '-dry-run'], '', 'unknown flag -d'], [['rm', 'shop', '--dry-run'], '', 'unknown flag --dry-run'], [['rm', 'shop', 'shop2'], '', 'too many words'], [['rm', 'shop', '-o', 'xml'], '', 'not table, json or yaml'],
      [['update', 'shop', '--clear-totp=maybe'], '', '--clear-totp is on or off'], [['update', 'shop', '--clear-login'], '', 'unknown flag --clear-login'],
      [['list', '--limit', '0x10'], '', '--limit must be a whole number'], [['list', '--limt', '5'], '', 'unknown flag --limt'],
      [['update', 'shop'], 'DUMMY', 'nothing to update'], [['update', 'shop', '--totp', '--clear-totp'], 'DUMMY', 'cannot be used together'],
    ];
    const got = await Promise.all(refused.map(async ([args, stdin, says]) => {
      const r = await pt(args, stdin);
      return [args, r.code, r.err.includes(says) ? says : r.err, (r.out + r.err).includes('DUMMY')];
    }));
    expect(got).toEqual(refused.map(([args, , says]) => [args, 1, says, false]));
    expect(seen).toEqual([]);
  }, 30_000);

  test('update sends only what is named', async () => {
    const runs: [string[], string, object][] = [
      [['--name', 'shop2', '--origin', 'https://c.example', '--username', 'u'], '', { name: 'shop2', origins: ['https://c.example'], username: 'u' }],
      [['--password'], PASSWORD, { password: PASSWORD }], [['--totp'], `${TOTP}\n`, { totp_secret: TOTP }],
      [['--password', '--totp'], `${PASSWORD}\n${TOTP}`, { password: PASSWORD, totp_secret: TOTP }],
      [['--clear-login-url', '--clear-totp'], '', { login_url: null, totp_secret: null }],
    ];
    for (const [args, stdin] of runs) expect((await pt(['update', 'shop', ...args], stdin)).code).toBe(0);
    expect(seen).toEqual(runs.map(([, , body]) => ({ method: 'PATCH', path: `${ROOT}/shop`, body })));
  });

  test('list, get and rm take a name or an id', async () => {
    const l = await pt(['list', '--limit', '1']);
    expect(l.out).toMatch(new RegExp(`^${BCR} +shop +https://a.example,https://b.example +yes +logged_in`, 'm'));
    expect(l.err).toContain('showing 1 of 2; next page: --offset 1');
    expect((await pt(['get', 'shop'])).out).toContain('has_totp');
    expect((await pt(['rm', BCR])).err).toContain(`deleted ${BCR}`);
    expect(JSON.parse((await pt(['rm', 'shop', '-o', 'json'])).out)).toEqual({ id: BCR, deleted: true });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([`GET ${ROOT}?limit=1`, `GET ${ROOT}/shop`, `DELETE ${ROOT}/${BCR}`, `DELETE ${ROOT}/shop`]);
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
