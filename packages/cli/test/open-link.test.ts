// Opening a link: what is started on each system, what is refused, and the commands that do it, run for real with a
// stand-in for the browser.
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import * as browser from '../src/browser';

const { launch, openUrl, shownLink } = browser;
const LINK = 'https://app.test/a?x=1&calc.exe&y=%22^|<>#z';
/** What openUrl starts and prints, with a stand-in for spawn. */
async function opened(url: string, platform: NodeJS.Platform, ends: 'throws' | 'error' | number = 0, more: Record<string, unknown> = {}) {
  const ran: unknown[] = [];
  const err = spyOn(process.stderr, 'write').mockImplementation(() => true);
  const run: any = (cmd: string, args: string[], opts: any) => {
    ran.push([cmd, args, !!opts.shell]);
    if (ends === 'throws') throw new Error('ENOENT');
    const child: any = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => (ends === 'error' ? child.emit('error', new Error('ENOENT')) : child.emit('exit', ends)));
    return child;
  };
  try {
    openUrl(url, { run, platform, ...more } as any);
    await Bun.sleep(5);
    return { ran, said: err.mock.calls.map((c) => String(c[0])).join('') };
  } finally { err.mockRestore(); }
}

test('the link is one argument on every system, and no shell reads it', async () => {
  const link = new URL(LINK).href;   // a quote, < and > are escaped there
  expect(await opened(LINK, 'darwin')).toEqual({ ran: [['open', [link], false]], said: '' });
  expect(await opened(LINK, 'linux')).toEqual({ ran: [['xdg-open', [link], false]], said: '' });
  const [[cmd, args, shell]] = (await opened(LINK, 'win32')).ran as any;
  expect([cmd.endsWith('\\System32\\rundll32.exe'), args, shell]).toEqual([true, ['url.dll,FileProtocolHandler', link], false]);
  expect(link).not.toMatch(/["\s]/);
});

test('with no opener, or one that fails, the link is printed, on every system', async () => {
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    for (const ends of ['throws', 'error', 1, 3] as const) expect((await opened('https://app.test/x', platform, ends)).said).toBe('https://app.test/x\n');
  }
});

test('only https opens, and http on this computer; anything else is printed, safe for a terminal', async () => {
  for (const url of ['http://localhost:3000/a', 'http://3000-x.sbx.localhost:8080/', 'http://127.0.0.1:3000/', 'http://[::1]:3000/']) expect([url, (await opened(url, 'linux')).ran.length]).toEqual([url, 1]);
  for (const url of ['http://app.test/', 'http://localhost.evil.test/', 'http://127.0.0.1.evil.test/', 'file:///etc/passwd', 'javascript:alert(1)', 'blob:https://app.test/x', '-a', 'calc.exe', '', 'https://user:pw@app.test/', 'https://good.test@evil.test/',
    'https://app.test/\u001b]0;x\u0007', 'https://app.test/\na', 'https://app.test/a b', 'https://app.test/\u202egpj', undefined as any]) {
    const r = await opened(url, 'win32');
    expect([url, r.ran, r.said.startsWith('not opened, because'), /[\u001b\u0007\u202e]|\n./.test(r.said)]).toEqual([url, [], true, false]);
  }
});

test('a link is never printed with the name or password in it, however it is written', async () => {
  for (const url of ['https://bob:hunter2@app.test/a?b=1', 'http://bob:hunter2@app.test/', 'HTTPS:\\\\bob:hunter2@app.test/', 'https:bob:hunter2@app.test/', 'https://bob:hun/hunter2@app.test/', 'https://bob:hunter2@app test/', 'blob:https://bob:hunter2@app.test/', 'ftp://bob:hunter2@app.test/', 'bob:hunter2@app.test', '//bob:hunter2@app.test/']) {
    const r = await opened(url, 'linux');
    expect([url, r.ran, /hunter2|bob/.test(r.said + shownLink(url)), r.said.includes('app')]).toEqual([url, [], false, true]);
  }
  for (const url of ['https://app.test/@bob', 'mailto:bob@app.test']) expect(shownLink(url)).toBe(url);
  expect([shownLink('https://app.test/@bob?to=a@b.test'), (shownLink as any)('https://app.test/@bob?to=a@b.test', true)]).toEqual(['https://app.test/@bob', 'https://app.test/@bob?to=a@b.test']);
});

test('what follows ? or # is not printed, since a token can be in it, unless the user has to open the link by hand', async () => {
  const rest = '  the rest of the link is not shown, because it can hold an access token';
  for (const tail of ['?t=s3cret', '#s3cret', '?', '?a=1#s3cret', '/x?t=s3cret/#a']) {
    for (const ends of ['throws', 'error', 3] as const) {
      const link = `https://app.test/a${tail}`, base = tail.startsWith('/x') ? 'https://app.test/a/x' : 'https://app.test/a';
      expect([link, (await opened(link, 'linux', ends, { hint: 'do this' })).said]).toEqual([link, `${base}\n${rest}; do this\n`]);
      expect([link, (await opened(link, 'linux', ends, { whole: true })).said]).toEqual([link, `${link}\n`]);
    }
    const refused = await opened(`http://app.test/a${tail}`, 'linux');
    expect([tail, refused.ran, refused.said.includes('s3cret'), refused.said.endsWith(`${rest}\n`)]).toEqual([tail, [], false, true]);
  }
});

test('--quiet says nothing about an opener that fails, and still names the link when there is none', async () => {
  expect((await opened('https://app.test/x', 'linux', 3, { quiet: true })).said).toBe('');
  for (const ends of ['throws', 'error'] as const) expect((await opened('https://app.test/x', 'linux', ends, { quiet: true })).said).toBe('https://app.test/x\n');
});

test('an opener that keeps running is not waited for, and what it ends with later says nothing', async () => {
  const child: any = Object.assign(new EventEmitter(), { left: false, unref() { child.left = true; } });
  expect([await launch('https://app.test/', (() => child) as any, 'linux', 20), child.left]).toEqual(['opened', true]);
  child.emit('exit', 1);
});

let server: ReturnType<typeof Bun.serve>, dir = '', appUrl = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pt-open-'));
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'none')); mkdirSync(join(dir, 'fails')); mkdirSync(join(dir, 'stays'));
  for (const name of ['xdg-open', 'open']) {
    writeFileSync(join(dir, 'bin', name), '#!/bin/sh\nprintf %s "$1" > "$OPENED.part" && /bin/mv "$OPENED.part" "$OPENED"\n');
    chmodSync(join(dir, 'bin', name), 0o755);
    writeFileSync(join(dir, 'fails', name), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    writeFileSync(join(dir, 'stays', name), '#!/bin/sh\nexec /bin/sleep 20\n', { mode: 0o755 });
  }
  server = Bun.serve({ port: 0, fetch(req) {
    const p = new URL(req.url).pathname;
    const key = req.headers.get('authorization');
    if (p === '/v1/sandboxes/sbx_3/expose' && key === 'Bearer pt_live_work') return Response.json({ url: 'https://3000-3.sbx.test/?t=s3cret' });
    if (p === '/v1/auth/me') return Response.json({ orgId: 'org_1', features: { ptxpEnabled: true } });   // `box` asks
    if (p === '/v1/apps/app_1') return Response.json({ id: 'app_1', url: appUrl });
    if (p === '/v1/sandboxes/sbx_1/expose') return Response.json({ url: LINK });
    if (p === '/v1/sandboxes/sbx_2/expose') return Response.json({ url: 'https://3000-2.sbx.test/?t=s3cret' });
    return new Response(null, { status: 404 });
  } });
});
afterAll(() => { server?.stop(true); rmSync(dir, { recursive: true, force: true }); });

async function pt(name: string, args: string[], extra: Record<string, string> = {}, path = join(dir, 'bin')) {
  const { SSH_CONNECTION: _, ...rest } = process.env;
  const OPENED = join(dir, name);
  const p = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'main.ts'), ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { ...rest, HOME: dir, PATH: path, OPENED, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PLATINUM_WEB_URL: 'https://web.test', ...extra } });
  return { p, OPENED, async link() { for (let i = 0; i < 200 && !existsSync(OPENED); i++) await Bun.sleep(50); return existsSync(OPENED) ? readFileSync(OPENED, 'utf8') : null; } };
}

test('app open, sandbox open, box open, open and login all open their link', async () => {
  appUrl = LINK;
  const link = new URL(LINK).href;
  const [app, sandbox, open, box, local, login] = await Promise.all([pt('app', ['app', 'open', 'app_1']), pt('sandbox', ['sandbox', 'open', 'sbx_1', '3000']), pt('open', ['open']), pt('box', ['box', 'open']),
    pt('local', ['open'], { PLATINUM_WEB_URL: 'http://localhost:3000' }), pt('login', ['login'])]);
  expect(await Promise.all([app.link(), sandbox.link(), open.link(), box.link(), local.link()])).toEqual([link, link, 'https://web.test/', 'https://web.test/experience', 'http://localhost:3000/']);
  expect(await Promise.all([app.p.exited, sandbox.p.exited, open.p.exited])).toEqual([0, 0, 0]);
  // login waits for the browser to come back to it, with the port and the state that are in the link.
  const auth = new URL((await login.link())!);
  expect([auth.origin, auth.pathname, new URL(auth.searchParams.get('callback')!).hostname]).toEqual(['https://web.test', '/cli-auth', '127.0.0.1']);
  login.p.kill();
}, 30_000);

test('a command goes on when no browser starts or its link is refused, and says the link', async () => {
  const none = await pt('none-opened', ['open', '--quiet'], {}, join(dir, 'none'));
  expect([await new Response(none.p.stderr).text(), await none.p.exited]).toEqual(['https://web.test/\n', 0]);
  for (const [args, said] of [[['open'], 'opening https://web.test\nhttps://web.test/\n'], [['open', '--quiet'], '']] as const) {
    const failed = await pt('failed', [...args], {}, join(dir, 'fails'));
    expect([args, await new Response(failed.p.stderr).text(), await failed.p.exited]).toEqual([args, said, 0]);
  }
  const from = Date.now(), stays = await pt('stays-open', ['open', '--quiet'], {}, join(dir, 'stays'));
  expect([await new Response(stays.p.stderr).text(), await stays.p.exited, Date.now() - from < 10_000]).toEqual(['', 0, true]);
  const secret = { PLATINUM_WEB_URL: 'https://bob:hunter2@web.test' };
  for (const args of [['open'], ['open', '--quiet'], ['box', 'open'], ['login', '--no-browser']]) {
    const r = await pt('secret', args, secret);
    const [out, err] = await Promise.all([new Response(r.p.stdout).text(), new Response(r.p.stderr).text()]);
    expect([args, /hunter2|bob/.test(out + err), (out + err).includes('https://web.test')]).toEqual([args, false, true]);
  }
  appUrl = 'https://app.test/\u001b]0;x\u0007\n✓ deleted';
  const bad = await pt('bad', ['app', 'open', 'app_1']);
  expect([await new Response(bad.p.stderr).text(), await bad.p.exited]).toEqual(['opening https://app.test/?]0;x??✓ deleted\nnot opened, because it is not a plain https link: https://app.test/?]0;x??✓ deleted\n', 0]);
  // login has said where to go before it opens anything, so with no opener it waits as before.
  const login = await pt('login-none', ['login'], {}, join(dir, 'none'));
  await Bun.sleep(1500);
  expect(login.p.exitCode).toBeNull();
  login.p.kill();
}, 30_000);

test('sandbox open never prints the token of a private preview, and says how to get a link that works', async () => {
  const fallback = 'https://3000-2.sbx.test/\n  the rest of the link is not shown, because it can hold an access token; `pt sandbox expose sbx_2 3000` prints one that works\n';
  for (const [browser, quiet, said] of [['none', false, `opening https://3000-2.sbx.test/\n${fallback}`], ['none', true, fallback], ['fails', false, `opening https://3000-2.sbx.test/\n${fallback}`], ['fails', true, '']] as const) {
    const r = await pt('preview', ['sandbox', 'open', 'sbx_2', '3000', ...(quiet ? ['--quiet'] : [])], {}, join(dir, browser));
    const [out, err] = await Promise.all([new Response(r.p.stdout).text(), new Response(r.p.stderr).text()]);
    expect([browser, quiet, out, err, await r.p.exited]).toEqual([browser, quiet, '', said, 0]);
  }
  const works = await pt('preview-opened', ['sandbox', 'open', 'sbx_2', '3000']);
  expect([await works.link(), (await new Response(works.p.stderr).text()).includes('s3cret')]).toEqual(['https://3000-2.sbx.test/?t=s3cret', false]);
}, 30_000);

test('the command that sandbox open suggests is for the same account and API, and never holds a key', async () => {
  const conf = join(dir, 'conf', 'platinum'), api = `http://127.0.0.1:${server.port}`;
  mkdirSync(conf, { recursive: true });
  writeFileSync(join(conf, 'config.toml'), `default_profile = "home"\n[profile.home]\napi_url = "${api}"\n[profile.work]\napi_url = "http://127.0.0.1:1"\n`);
  writeFileSync(join(conf, 'credentials'), 'home = pt_live_home\nwork = pt_live_work\n', { mode: 0o600 });
  writeFileSync(join(dir, 'pt'), `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, '..', 'src', 'main.ts')}' "$@"\n`, { mode: 0o755 });
  const env = { XDG_CONFIG_HOME: join(dir, 'conf'), PLATINUM_API_KEY: '', PLATINUM_API_URL: '', PT_TOKEN: '', PT_API_URL: '', PLATINUM_PROFILE: '' };
  const open = async (args: string[], more = {}) => { const r = await pt('accounts', args, { ...env, ...more }, join(dir, 'none')); return new Response(r.p.stderr).text(); };
  // Run as it is suggested, the command gets the link; for the default profile the sandbox does not exist.
  for (const args of [['--profile', 'work', '--api-url', api, 'sandbox', 'open', 'sbx_3', '3000'], ['sandbox', 'open', 'sbx_3', '3000', '--profile=work', `--api-url=${api}`]]) {
    const said = await open(args), command = /`(pt sandbox expose [^`]*)`/.exec(said)?.[1] ?? 'false';
    const run = Bun.spawn(['/bin/sh', '-c', `"${join(dir, 'pt')}"${command.slice(2)}`], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env, NO_COLOR: '1', HOME: dir } });
    expect([command, await new Response(run.stdout).text(), await run.exited]).toEqual([`pt sandbox expose sbx_3 3000 --profile work --api-url ${api}`, 'https://3000-3.sbx.test/?t=s3cret\n', 0]);
  }
  expect(await open(['sandbox', 'open', 'sbx_3', '3000', '--profile', 'home'])).toContain('(404)');
  // With the key from the environment any name goes: one that needs quotes gets them, and what holds a secret is only named.
  const suggested = async (...args: string[]) => /`(pt sandbox expose [^`]*)`/.exec(await open(['sandbox', 'open', 'sbx_3', '3000', ...args], { PLATINUM_API_KEY: 'pt_live_work', PLATINUM_API_URL: api }))?.[1];
  expect(await Promise.all([suggested(), suggested('--profile', "my work's; id"), suggested('--profile', 'pt_live_work'), suggested('--api-url', api.replace('//', '//bob:hunter2@'))]))
    .toEqual(['', ` --profile 'my work'\\''s; id'`, ' --profile <the same>', ' --api-url <the same>'].map((more) => `pt sandbox expose sbx_3 3000${more}`));
}, 30_000);

test('the sign-in link is printed whole, since the user may have to open it by hand', async () => {
  const r = await pt('sign-in', ['login'], {}, join(dir, 'none'));
  let said = '';
  for await (const b of r.p.stderr) { said += new TextDecoder().decode(b); if (/state=[0-9a-f]{32}[^\n]*\n/.test(said)) break; }
  r.p.kill();
  expect(said).toMatch(/https:\/\/web\.test\/cli-auth\?callback=[^\n]*&state=[0-9a-f]{32}/);
}, 30_000);

test('login only prints the link with --no-browser and over SSH', async () => {
  for (const [name, args, env] of [['flag', ['--no-browser'], {}], ['ssh', [], { SSH_CONNECTION: '1 2 3 4' }]] as const) {
    const r = await pt(`login-${name}`, ['login', ...args], env as Record<string, string>);
    expect(await new Response(r.p.stderr).text()).toContain('https://web.test/dashboard#apikeys');
    await r.p.exited;
    await Bun.sleep(300);
    expect([name, existsSync(r.OPENED)]).toEqual([name, false]);
  }
}, 30_000);

test('what a box asks to open passes the same check, and a link that did not open is an error with no token in it', async () => {
  const ask = async (url: string, path: string, name = 'link') => {
    const p = Bun.spawn([process.execPath, '-e', `const { answer } = await import(${JSON.stringify(join(import.meta.dir, '..', 'src', 'commands', 'box', 'link', 'daemon.ts'))});
      const policy = { open: true, files: [] }, q = { id: 1, op: 'open', args: { url: ${JSON.stringify(url)} } };
      console.log(JSON.stringify(await answer(policy, q, new Map([[3000, 3001]])).catch((e) => ({ refused: e.message }))));`],
    { stdout: 'pipe', stderr: 'ignore', env: { ...process.env, PATH: join(dir, path), OPENED: join(dir, name) } });
    return JSON.parse(await new Response(p.stdout).text());
  };
  expect(await Promise.all([ask('http://localhost:3000/a', 'bin'), ask('http://plain.test/', 'bin', 'link2'), ask('mailto:a@b.test', 'bin', 'link3')]))
    .toEqual([{ url: 'http://localhost:3001/a' }, { url: 'http://plain.test/' }, { url: 'mailto:a@b.test' }]);
  for (const path of ['none', 'fails']) expect(await ask('https://app.test/?t=s3cret', path)).toEqual({ refused: 'no browser on your computer opened the link: https://app.test/' });
  expect((await ask('file:///x?t=s3cret', 'bin', 'never')).refused).not.toContain('s3cret');
  for (const url of ['file:///etc/passwd', 'https://bob:hunter2@app.test/', 'https://app.test/\u001b]0;x', 'https://app.test/\u202egpj']) {
    const r = await ask(url, 'bin', 'never');
    expect([url, r.refused?.startsWith('only http(s) and mailto links open'), /hunter2|[\u001b\u202e]/.test(r.refused)]).toEqual([url, true, false]);
  }
  expect(existsSync(join(dir, 'never'))).toBe(false);
}, 30_000);
