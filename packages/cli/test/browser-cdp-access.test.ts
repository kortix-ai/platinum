// `pt browser create --cdp-access`: the body sent, and a bad value refused before any request.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
let server: ReturnType<typeof Bun.serve>;
const seen: unknown[] = [];
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      seen.push(await req.json());
      return Response.json({ id: 'brw_01JQXY7Z8Q0000000000000001', cdp_url: 'wss://x', cdp_access: 'restricted' }, { status: 201 });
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

test('create --cdp-access restricted asks for it; a bad value is refused before any request', async () => {
  seen.length = 0;
  const ok = await pt(['browser', 'create', '--cdp-access', 'restricted']);
  expect(ok.code).toBe(0);
  expect(ok.out.trim()).toBe('wss://x');
  expect(seen).toEqual([{ cdp_access: 'restricted' }]);
  const bad = await pt(['browser', 'create', '--cdp-access', 'open']);
  expect(bad.code).not.toBe(0);
  expect(bad.err).toContain('--cdp-access must be full or restricted');
  expect(seen).toHaveLength(1);
});

test('create --solve-captchas asks the browser to click Turnstile itself; without it, nothing is sent', async () => {
  seen.length = 0;
  expect((await pt(['browser', 'create', '--solve-captchas'])).code).toBe(0);
  expect((await pt(['browser', 'create'])).code).toBe(0);
  expect(seen).toEqual([{ solve_captchas: true }, {}]);
});
