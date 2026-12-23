// Opening a link: what is started on each system, what is refused, and the commands that do it, run for real with a
// stand-in for the browser.
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUrl } from '../src/browser';

const LINK = 'https://app.test/a?x=1&calc.exe&y=%22^|<>#z';
/** What openUrl starts and prints, with a stand-in for spawn. */
function opened(url: string, platform: NodeJS.Platform, missing?: 'throws' | 'errors') {
  const ran: unknown[] = [];
  const err = spyOn(process.stderr, 'write').mockImplementation(() => true);
  const run: any = (cmd: string, args: string[], opts: any) => {
    ran.push([cmd, args, !!opts.shell]);
    if (missing === 'throws') throw new Error('ENOENT');
    const child = { on: (_: string, f: () => void) => { if (missing) f(); return child; }, unref() {} };
    return child;
  };
  try {
    openUrl(url, run, platform);
    return { ran, said: err.mock.calls.map((c) => String(c[0])).join('') };
  } finally { err.mockRestore(); }
}

test('the link is one argument on every system, and no shell reads it', () => {
  const link = new URL(LINK).href;   // a quote, < and > are escaped there
  expect(opened(LINK, 'darwin')).toEqual({ ran: [['open', [link], false]], said: '' });
  expect(opened(LINK, 'linux')).toEqual({ ran: [['xdg-open', [link], false]], said: '' });
  const [[cmd, args, shell]] = opened(LINK, 'win32').ran as any;
  expect([cmd.endsWith('\\System32\\rundll32.exe'), args, shell]).toEqual([true, ['url.dll,FileProtocolHandler', link], false]);
  expect(link).not.toMatch(/["\s]/);
});

test('with no opener the link is printed, on every system', () => {
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    for (const missing of ['throws', 'errors'] as const) expect(opened('https://app.test/x', platform, missing).said).toBe('https://app.test/x\n');
  }
});

test('only https opens, and http on this computer; anything else is printed, safe for a terminal', () => {
  for (const url of ['http://localhost:3000/a', 'http://3000-x.sbx.localhost:8080/', 'http://127.0.0.1:3000/', 'http://[::1]:3000/']) expect([url, opened(url, 'linux').ran.length]).toEqual([url, 1]);
  for (const url of ['http://app.test/', 'http://localhost.evil.test/', 'http://127.0.0.1.evil.test/', 'file:///etc/passwd', 'javascript:alert(1)', 'blob:https://app.test/x', '-a', 'calc.exe', '', 'https://user:pw@app.test/', 'https://good.test@evil.test/',
    'https://app.test/\u001b]0;x\u0007', 'https://app.test/\na', 'https://app.test/a b', 'https://app.test/\u202egpj', undefined as any]) {
    const r = opened(url, 'win32');
    expect([url, r.ran, r.said.startsWith('not opened, because'), /[\u001b\u0007\u202e]|\n./.test(r.said)]).toEqual([url, [], true, false]);
  }
});

let server: ReturnType<typeof Bun.serve>, dir = '', appUrl = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pt-open-'));
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'none'));
  for (const name of ['xdg-open', 'open']) {
    writeFileSync(join(dir, 'bin', name), '#!/bin/sh\nprintf %s "$1" > "$OPENED.part" && /bin/mv "$OPENED.part" "$OPENED"\n');
    chmodSync(join(dir, 'bin', name), 0o755);
  }
  server = Bun.serve({ port: 0, fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === '/v1/auth/me') return Response.json({ orgId: 'org_1', features: { ptxpEnabled: true } });   // `box` asks
    if (p === '/v1/apps/app_1') return Response.json({ id: 'app_1', url: appUrl });
    if (p === '/v1/sandboxes/sbx_1/expose') return Response.json({ url: LINK });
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
  appUrl = 'https://app.test/\u001b]0;x\u0007\n✓ deleted';
  const bad = await pt('bad', ['app', 'open', 'app_1']);
  expect([await new Response(bad.p.stderr).text(), await bad.p.exited]).toEqual(['opening https://app.test/?]0;x??✓ deleted\nnot opened, because it is not a plain https link: https://app.test/?]0;x??✓ deleted\n', 0]);
  // login has said where to go before it opens anything, so with no opener it waits as before.
  const login = await pt('login-none', ['login'], {}, join(dir, 'none'));
  await Bun.sleep(1500);
  expect(login.p.exitCode).toBeNull();
  login.p.kill();
}, 30_000);
