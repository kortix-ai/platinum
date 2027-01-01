// `pt browser create --captcha`, `pt browser captcha solve|show`: the requests sent.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let server: ReturnType<typeof Bun.serve>;
const seen: string[] = [];
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      seen.push(`${req.method} ${u.pathname}${u.search} ${req.method === 'GET' ? '' : await req.text()}`.trim());
      if (u.pathname.endsWith('/captcha/solve')) return Response.json({ captchas: [{ type: 'turnstile', outcome: 'solved', ms: 900 }] });
      if (u.pathname.endsWith('/captcha')) return Response.json({ settings: { solve: 'auto' }, totals: { solved: 1, passed: 0, failed: 0, pending: 0, spend_usd: 0.0012 }, solves: [] });
      return Response.json({ id: 'brw_01JQXY7Z8Q0000000000000001', cdp_url: 'wss://x' }, { status: 201 });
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

test('create --captcha sends the object with its caps; a bad value is refused before any request', async () => {
  seen.length = 0;
  expect((await pt(['browser', 'create', '--captcha', 'auto', '--captcha-max-solves', '10', '--captcha-max-spend', '0.05'])).code).toBe(0);
  expect(seen).toEqual(['POST /v1/browsers {"captcha":{"solve":"auto","max_solves":10,"max_spend_usd":0.05}}']);
  const bad = await pt(['browser', 'create', '--captcha', 'sometimes']);
  expect(bad.code).not.toBe(0);
  expect(bad.err).toContain('--captcha must be auto, manual or off');
  expect(seen).toHaveLength(1);
});

test('captcha solve and show hit their routes', async () => {
  seen.length = 0;
  const r = await pt(['browser', 'captcha', 'solve', 'brw_01JQXY7Z8Q0000000000000001', '--type', 'turnstile']);
  expect(r.code).toBe(0);
  expect(r.out).toContain('solved');
  const s = await pt(['browser', 'captcha', 'show', 'brw_01JQXY7Z8Q0000000000000001']);
  expect(s.code).toBe(0);
  expect(s.out + s.err).toContain('1 solved');
  expect(seen[0]).toBe('POST /v1/browsers/brw_01JQXY7Z8Q0000000000000001/captcha/solve {"type":"turnstile"}');
  expect(seen[1]).toStartWith('GET /v1/browsers/brw_01JQXY7Z8Q0000000000000001/captcha');
});
