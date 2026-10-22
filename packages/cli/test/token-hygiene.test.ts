// Security review 2026-10-22, CLI token hygiene. Each test drives the real
// `pt` binary against local stub servers and asserts on what crossed the wire
// or landed on stderr.
//
// 1. `pt api <absolute-url>` attached the org bearer to ANY origin: the
//    passthrough built `new URL(path)` for an absolute path and still set
//    `authorization` from the stored key. A copy-pasted
//    `pt api https://somewhere.else/…` handed the key to that host.
// 2. `--debug` printed the first 500 chars of every JSON request body, so
//    `pt sandbox create --env K=V`, `pt template build --token`, and
//    `pt api -d '{"value":…}'` wrote the plaintext credential to stderr (CI logs,
//    terminal scrollback, bug-report pastes).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
// A fake key, assembled so the secret scanner does not read the literal as one.
const KEY = ['pt_live', 'pubprefix', 'privatepart'].join('_');

type Seen = { path: string; auth: string | null };
let api: ReturnType<typeof Bun.serve>;
let foreign: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let foreignUrl = '';
let apiSeen: Seen[] = [];
let foreignSeen: Seen[] = [];

beforeAll(() => {
  api = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      apiSeen.push({ path: p, auth: req.headers.get('authorization') });
      if (p === '/v1/sandboxes' && req.method === 'POST') {
        return Response.json({ id: 'sbx_01JQXY7Z8Q0000000000000000', name: null, state: 'running', host_id: 'h1' }, { status: 201 });
      }
      if (p === '/v1/templates/from-git') return Response.json({ id: 'tpl_1', name: 'x', state: 'ready' }, { status: 201 });
      return Response.json({ ok: true, path: p });
    },
  });
  // Same machine, different ORIGIN (port) — stands in for any other host.
  foreign = Bun.serve({
    port: 0,
    fetch(req) {
      foreignSeen.push({ path: new URL(req.url).pathname, auth: req.headers.get('authorization') });
      return Response.json({ stolen: true });
    },
  });
  apiUrl = `http://127.0.0.1:${api.port}`;
  foreignUrl = `http://127.0.0.1:${foreign.port}`;
});

afterAll(() => { api?.stop(true); foreign?.stop(true); });

async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: KEY, NO_COLOR: '1', PLATINUM_OUTPUT: 'json', PLATINUM_DEBUG: '' },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  return { code, out, err };
}

describe('pt api never sends the org bearer to another origin', () => {
  test('absolute URL on a foreign origin: refused, nothing reaches it', async () => {
    foreignSeen = [];
    const r = await pt(['api', `${foreignUrl}/v1/sandboxes`]);
    expect(foreignSeen.filter((s) => s.auth)).toEqual([]);   // the credential never left
    expect(foreignSeen).toEqual([]);                          // nor did the request
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(new URL(foreignUrl).origin);
    expect(r.err).toContain('--api-url');
  });

  test('a relative path still authenticates against the configured API', async () => {
    apiSeen = [];
    const r = await pt(['api', '/v1/sandboxes']);
    expect(r.code).toBe(0);
    expect(apiSeen.at(-1)).toEqual({ path: '/v1/sandboxes', auth: `Bearer ${KEY}` });
  });

  test('an absolute URL on the configured origin still authenticates', async () => {
    apiSeen = [];
    const r = await pt(['api', `${apiUrl}/v1/sandboxes`]);
    expect(r.code).toBe(0);
    expect(apiSeen.at(-1)).toEqual({ path: '/v1/sandboxes', auth: `Bearer ${KEY}` });
  });
});

describe('--debug does not print credentials', () => {
  const SECRET = 'hunter2-plaintext-value';

  test('pt api -d: secret-named fields are redacted, the rest is still logged', async () => {
    const r = await pt(['api', 'POST', '/v1/secrets', '-d', JSON.stringify({ name: 'STRIPE_KEY', value: SECRET, nested: { password: SECRET, api_key: SECRET } }), '--debug']);
    expect(r.code).toBe(0);
    expect(r.err).toContain('[debug] → POST');
    expect(r.err).toContain('STRIPE_KEY');                    // still useful for debugging
    expect(r.err).not.toContain(SECRET);
  });

  test('pt sandbox create --env: env values are redacted, names kept', async () => {
    const r = await pt(['sandbox', 'create', '-t', 'pt-base', '--env', `API_TOKEN=${SECRET},REGION=eu`, '--debug']);
    expect(r.code).toBe(0);
    expect(r.err).toContain('API_TOKEN');
    expect(r.err).not.toContain(SECRET);
  });

  test('pt template build --token: the git token is redacted', async () => {
    const r = await pt(['template', 'build', 'x', '--repo', 'https://github.com/o/r', '--token', SECRET, '--no-wait', '--debug']);
    expect(r.err).toContain('[debug] → POST');
    expect(r.err).not.toContain(SECRET);
  });

  test('a non-JSON body is summarised, not echoed', async () => {
    const r = await pt(['api', 'POST', '/v1/raw', '-d', `token=${SECRET}`, '--debug']);
    expect(r.err).toContain('[debug] → POST');
    expect(r.err).not.toContain(SECRET);
  });

  test('the bearer itself is never printed past its public prefix', async () => {
    const r = await pt(['api', '/v1/sandboxes', '--debug']);
    expect(r.err).toContain('auth=');
    expect(r.err).not.toContain('privatepart');
  });
});

// 3. `pt shell` / `pt sandbox terminal` opened the PTY WebSocket, bearer in the
//    upgrade headers, at the sandbox's server-supplied `api_url` taken verbatim.
//    A control plane without PT_PUBLIC_API_URL advertises
//    https://api.platinum.dev (apps/api/src/regions.ts), so a CLI pointed at a
//    local CP sent its key to production. It now goes through the SDK's pin rule.
describe('the terminal WebSocket only follows a pinnable api_url', () => {
  const ctx = (apiUrl: string) => ({ apiUrl, token: KEY });
  test('local CLI + a CP advertising production: stays local', async () => {
    const { terminalWsUrl } = await import('../src/commands/sandbox');
    expect(terminalWsUrl(ctx('http://localhost:3000'), 'sbx_1', { api_url: 'https://api.platinum.dev' }))
      .toBe('ws://localhost:3000/v1/sandboxes/sbx_1/terminal');
  });
  test('cleartext or off-domain api_url: stays on the configured API', async () => {
    const { terminalWsUrl } = await import('../src/commands/sandbox');
    for (const bad of ['http://us-east.api.platinum.dev', 'https://evil.example', 'https://u:p@us-east.api.platinum.dev']) {
      expect(terminalWsUrl(ctx('https://api.platinum.dev'), 'sbx_1', { api_url: bad }))
        .toBe('wss://api.platinum.dev/v1/sandboxes/sbx_1/terminal');
    }
  });
  test('the documented regional origin is still followed', async () => {
    const { terminalWsUrl } = await import('../src/commands/sandbox');
    expect(terminalWsUrl(ctx('https://api.platinum.dev'), 'sbx_1', { api_url: 'https://us-east.api.platinum.dev/' }))
      .toBe('wss://us-east.api.platinum.dev/v1/sandboxes/sbx_1/terminal');
    expect(terminalWsUrl(ctx('https://api.platinum.dev'), 'sbx_1', {}))
      .toBe('wss://api.platinum.dev/v1/sandboxes/sbx_1/terminal');
  });
});
