// `pt browser live-url`, `revoke-live-url` and `handoff start|status|complete`: what each sends,
// what it prints (the page URL alone, so it pipes), and bad values refused before any request.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BRW = 'brw_01JQXY7Z8Q0000000000000001';
const HEADFUL = 'brw_01JQXY7Z8Q0000000000000002';
let server: ReturnType<typeof Bun.serve>;
const seen: Array<[string, string, unknown]> = [];
const handoff = { id: 'hnd_1', status: 'active', block: 'input', instructions: null, started_at: 's', expires_at: 'e', ended_at: null, note: null };
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      seen.push([req.method, path, req.method === 'GET' || req.method === 'DELETE' ? undefined : await req.json()]);
      if (path.endsWith('/handoff/complete')) return Response.json({ handoff: { ...handoff, status: 'done' } });
      if (req.method === 'GET') return Response.json({ id: BRW, handoff });
      if (req.method === 'DELETE') return Response.json({ id: 'lvl_1', revoked: true });
      const screen_url = path.includes(HEADFUL) ? 'wss://x/.pt/screen?t=lv1.a.b' : null;
      return Response.json({ id: 'lvl_1', mode: 'view', url: 'https://platinum.dev/live#wss://x', cdp_url: 'wss://x', screen_url, expires_at: 'z', handoff });
    },
  });
});
afterAll(() => server?.stop(true));

async function pt(args: string[]) {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', `http://127.0.0.1:${server.port}`], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

test('live-url --allowed-origins repeats', async () => {
  seen.length = 0;
  await pt(['browser', 'live-url', BRW, '--mode', 'control', '--allowed-origins', 'https://a.example', '--allowed-origins', 'https://b.example,https://c.example']);
  expect(seen.at(-1)).toEqual(['POST', `/v1/browsers/${BRW}/live-url`, { mode: 'control', allowed_origins: ['https://a.example', 'https://b.example', 'https://c.example'] }]);
});

test('live-url prints the page (or the CDP URL with --cdp); a bad mode is refused before any request', async () => {
  seen.length = 0;
  const v = await pt(['browser', 'live-url', BRW, '--mode', 'view']);
  expect(v.code).toBe(0);
  expect(v.out.trim()).toBe('https://platinum.dev/live#wss://x');
  const c = await pt(['browser', 'live-url', BRW, '--mode', 'control', '--ttl', '600', '--cdp']);
  expect(c.out.trim()).toBe('wss://x');
  expect(seen).toEqual([
    ['POST', `/v1/browsers/${BRW}/live-url`, { mode: 'view' }],
    ['POST', `/v1/browsers/${BRW}/live-url`, { mode: 'control', ttl_seconds: 600 }],
  ]);
  const bad = await pt(['browser', 'live-url', BRW, '--mode', 'admin']);
  expect(bad.code).not.toBe(0);
  expect(bad.err).toContain('--mode must be view or control');
  expect(seen).toHaveLength(2);
});

test('revoke-live-url and the handoff: start, status, complete', async () => {
  seen.length = 0;
  expect((await pt(['browser', 'revoke-live-url', BRW, 'lvl_1'])).code).toBe(0);
  const s = await pt(['browser', 'handoff', 'start', BRW, '--instructions', 'Enter the code', '--timeout', '300', '--block', 'all', '--mode', 'drive']);
  expect(s.out.trim()).toBe('https://platinum.dev/live#wss://x');
  expect((await pt(['browser', 'handoff', 'status', BRW])).out).toContain('hnd_1  active  block=input');
  expect((await pt(['browser', 'handoff', 'complete', BRW, '--failed', '--note', 'no code'])).code).toBe(0);
  expect(seen).toEqual([
    ['DELETE', `/v1/browsers/${BRW}/live-url/lvl_1`, undefined],
    ['POST', `/v1/browsers/${BRW}/handoff`, { instructions: 'Enter the code', timeout_seconds: 300, block: 'all', mode: 'drive' }],
    ['GET', `/v1/browsers/${BRW}`, undefined],
    ['POST', `/v1/browsers/${BRW}/handoff/complete`, { result: 'failed', note: 'no code' }],
  ]);
  expect((await pt(['browser', 'handoff', 'start', BRW, '--block', 'some'])).err).toContain('--block must be input or all');
  expect((await pt(['browser', 'handoff', 'start', BRW, '--mode', 'view'])).err).toContain('--mode must be control or drive');
});

test('live-url limited to origins sends allowed_origins and allow_subdomains', async () => {
  seen.length = 0;
  const r = await pt(['browser', 'live-url', BRW, '--mode', 'drive', '--allowed-origins', 'https://www.linkedin.com, https://accounts.google.com', '--allow-subdomains']);
  expect(r.code).toBe(0);
  expect(seen).toEqual([
    ['POST', `/v1/browsers/${BRW}/live-url`, { mode: 'drive', allowed_origins: ['https://www.linkedin.com', 'https://accounts.google.com'], allow_subdomains: true }],
  ]);
});

test('live-url --screen prints a headful browser\'s display stream; a headless one has none, said plainly', async () => {
  seen.length = 0;
  const h = await pt(['browser', 'live-url', HEADFUL, '--mode', 'control', '--screen']);
  expect(h.code).toBe(0);
  expect(h.out.trim()).toBe('wss://x/.pt/screen?t=lv1.a.b');
  const n = await pt(['browser', 'live-url', BRW, '--screen']);
  expect(n.code).not.toBe(0);
  expect(n.err).toContain('this link has no display stream: the browser is headless, display streaming is off for your organization, or it is a drive link');
  expect(n.out).toBe('');
});
