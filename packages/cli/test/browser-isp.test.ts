// `pt browser create --proxy isp --country us` against a stub API: the proxy the create sends, and
// the refusals made before any request (no country for isp, an unknown kind, a malformed country).
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { proxyArg } from '../src/commands/browser';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const BPF = 'bpf_01JQXY7Z8Q0000000000000001';
let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const seen: { method: string; path: string; body: any }[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      seen.push({ method: req.method, path: p, body: req.method === 'POST' ? await req.json() : undefined });
      if (p === '/v1/browsers' && req.method === 'POST') return Response.json({ id: 'brw_1', cdp_url: 'wss://x' }, { status: 201 });
      return Response.json({ error: 'no route', path: p }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

async function pt(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: 'table' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

describe('pt browser create --proxy', () => {
  test('--proxy isp --country us sends a static ISP proxy, with the profile', async () => {
    seen.length = 0;
    const r = await pt(['browser', 'create', '--proxy', 'isp', '--country', 'us', '--browser-profile', BPF]);
    expect(r.code).toBe(0);
    expect(seen[0].body).toEqual({ profile_id: BPF, proxy: { type: 'isp', country: 'US' } });
  });

  test('--proxy managed, with or without a country', async () => {
    seen.length = 0;
    expect((await pt(['browser', 'create', '--proxy', 'managed'])).code).toBe(0);
    expect((await pt(['browser', 'create', '--proxy', 'managed', '--country', 'de'])).code).toBe(0);
    expect(seen.map((s) => s.body)).toEqual([{ proxy: { type: 'managed' } }, { proxy: { type: 'managed', country: 'DE' } }]);
  });

  test('refused before any request: isp without a country, an unknown kind, a malformed country', async () => {
    seen.length = 0;
    for (const args of [['--proxy', 'isp'], ['--proxy', 'custom', '--country', 'us'], ['--proxy', 'isp', '--country', 'usa']]) {
      const r = await pt(['browser', 'create', ...args]);
      expect(r.code).not.toBe(0);
    }
    expect(seen).toEqual([]);
    expect(() => proxyArg('isp', undefined)).toThrow('--proxy isp needs --country');
    expect(proxyArg(undefined, 'fr')).toEqual({ type: 'managed', country: 'FR' });
  });
});
