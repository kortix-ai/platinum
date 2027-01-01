// citty reads `--no-x` as `x: false` and never sets `'no-x'`. Flags read only
// as args['no-x'] were silently ignored. The worst: `pt sandbox network <id>
// --no-internet` sent `{}`, which clears the policy, so the sandbox stayed open
// while the docs said it was blocked (prod, 2026-11-16: https://1.1.1.1/ -> 200).
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { pickGlobalFrom } from '../src/context';
import { noFlag } from '../src/util';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const SBX = 'sbx_01JQXY7Z8Q0000000000000002';
let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
let bodies: any[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === `/v1/sandboxes/${SBX}/network` && req.method === 'POST') {
        bodies.push(await req.json());
        return Response.json({ ok: true });
      }
      return Response.json({ error: 'no route', path: p }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

async function pt(args: string[]): Promise<void> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'json' },
  });
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`pt exited ${code}: ${err}`);
}

describe('--no-* flags', () => {
  test('pt sandbox network --no-internet blocks outbound, never sends an empty policy', async () => {
    bodies = [];
    await pt(['sandbox', 'network', SBX, '--no-internet']);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toEqual({ allow_internet_access: false });
  });

  test('--no-internet with an allow-list keeps both', async () => {
    bodies = [];
    await pt(['sandbox', 'network', SBX, '--no-internet', '--allow-out', 'pypi.org']);
    expect(bodies[0]).toEqual({ allow_out: ['pypi.org'], allow_internet_access: false });
  });

  test('--no-input reaches the global options', () => {
    expect(pickGlobalFrom({ input: false })['no-input']).toBe(true);
    expect(pickGlobalFrom({ 'no-input': true })['no-input']).toBe(true);
    expect(pickGlobalFrom({})['no-input']).toBeUndefined();
  });

  test('noFlag reads both spellings', () => {
    expect(noFlag({ browser: false }, 'browser')).toBe(true);
    expect(noFlag({ 'no-browser': true }, 'browser')).toBe(true);
    expect(noFlag({}, 'browser')).toBe(false);
    expect(noFlag({ browser: true }, 'browser')).toBe(false);
  });
});
