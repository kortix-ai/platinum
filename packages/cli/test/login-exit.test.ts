// pt login ends when the browser has come back to it, and not when its two minutes are over.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let server: ReturnType<typeof Bun.serve>, dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'pt-login-exit-'));
  // The browser: it goes back to the callback in the link, with a key, and keeps a connection open that it never uses.
  for (const name of ['xdg-open', 'open']) writeFileSync(join(dir, name), `#!${process.execPath}
const u = new URL(process.argv[2]);
import { connect } from 'node:net';
const cb = new URL(u.searchParams.get('callback'));
connect(Number(cb.port), cb.hostname).on('error', () => {});
setTimeout(() => process.exit(), 18_000);
await fetch(cb + '?token=pt_live_test&state=' + (process.env.BAD_STATE ?? u.searchParams.get('state')));
`, { mode: 0o755 });
  server = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === '/v1/auth/me' ? Response.json({ userId: 'u1', orgId: 'org_1' }) : new Response(null, { status: 404 })) });
});
afterAll(() => { server?.stop(true); rmSync(dir, { recursive: true, force: true }); });

test('pt login exits right after it is done, logged in or refused', async () => {
  const { SSH_CONNECTION: _, ...rest } = process.env;
  const login = async (home: string, more: Record<string, string> = {}) => {
    const from = Date.now();
    const p = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'main.ts'), 'login'], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: 20_000,
      env: { ...rest, HOME: join(dir, home), XDG_CONFIG_HOME: join(dir, home), PATH: `${dir}:${process.env.PATH}`, NO_COLOR: '1', PLATINUM_API_URL: `http://127.0.0.1:${server.port}`, PLATINUM_WEB_URL: 'https://web.test', ...more } });
    const said = await new Response(p.stderr).text();
    return { said, code: await p.exited, prompt: Date.now() - from < 15_000, key: join(dir, home, 'platinum', 'credentials') };
  };
  const [ok, refused] = await Promise.all([login('ok'), login('refused', { BAD_STATE: 'other' })]);
  expect([ok.said.includes('logged in as u1'), ok.code, ok.prompt, readFileSync(ok.key, 'utf8').includes('pt_live_test')]).toEqual([true, 0, true, true]);
  expect([refused.said.includes('state mismatch'), refused.code, refused.prompt, existsSync(refused.key)]).toEqual([true, 1, true, false]);
}, 40_000);
