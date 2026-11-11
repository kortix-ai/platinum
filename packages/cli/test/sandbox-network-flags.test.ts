// `pt sandbox network --no-internet` must send allow_internet_access:false.
//
// citty parses `--no-X` as the negation of an `X` flag, so a command reading
// only args['no-internet'] never saw it and sent an empty body, which the API
// takes as "replace the policy with an open one": --no-internet opened a
// locked-down sandbox (prod, CLI 0.6.0, 2026-10-30). Same trap as --no-wait.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SBX = 'sbx_01JQXY7Z8Q0000000000000000';
let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let posted: Array<{ path: string; body: any }> = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      if (req.method === 'POST') posted.push({ path: p, body: await req.json().catch(() => ({})) });
      if (p === `/v1/sandboxes/${SBX}/network`) return Response.json({ allow_internet_access: false, allow_out: [], deny_out: ['0.0.0.0/0'], rules: {} });
      if (p === `/v1/sandboxes/${SBX}`) return Response.json({ id: SBX, state: 'running' });
      return Response.json({ error: 'no route', path: p }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

async function pt(args: string[]) {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

test('--no-internet sends allow_internet_access:false, never an empty (open) policy', async () => {
  posted = [];
  const r = await pt(['sandbox', 'network', SBX, '--no-internet']);
  expect(r.code).toBe(0);
  const sent = posted.find((x) => x.path === `/v1/sandboxes/${SBX}/network`);
  expect(sent?.body).toEqual({ allow_internet_access: false });
});

test('no flags still sends the empty body that clears the policy (REPLACE semantics)', async () => {
  posted = [];
  await pt(['sandbox', 'network', SBX]);
  expect(posted.find((x) => x.path === `/v1/sandboxes/${SBX}/network`)?.body).toEqual({});
});
