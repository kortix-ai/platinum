// Browser cost guardrails in the CLI: `pt browser create --max-duration/--on-expire` send the
// policy, and `pt browser get` prints the usage estimate and the expiry under its table
// (JSON output carries them as they are).
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const GIB = 1024 ** 3;
const BROWSER = {
  id: 'brw_01JQXY7Z8Q0000000000000001', name: 'capped', status: 'running', region: 'eu-west',
  max_duration_minutes: 90, on_expire: 'pause', expires_at: '2026-12-03T11:30:00.000Z',
  usage: {
    estimate: true, since: '2026-12-03T08:00:00.000Z', running_seconds: 5430, egress_bytes: 1.5 * GIB, residential_bytes: GIB / 4,
    estimated_cost_usd: 2.1464, breakdown_usd: { compute: 0.0864, storage: 0, requests: 0, egress: 0.06, residential: 2 },
  },
};

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const posted: any[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (req.method === 'POST' && u.pathname === '/v1/browsers') {
        posted.push(await req.json());
        return Response.json({ ...BROWSER, cdp_url: 'wss://3000-x.example/?t=tok', cdp_url_expires_at: '2026-12-03T12:00:00.000Z' }, { status: 201 });
      }
      if (req.method === 'GET' && u.pathname === `/v1/browsers/${BROWSER.id}`) return Response.json(BROWSER);
      return Response.json({ error: 'no route' }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

async function pt(args: string[], output = 'table'): Promise<{ out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: output },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`pt exited ${code}: ${err}`);
  return { out, err };
}

describe('pt browser cost guardrails', () => {
  test('create --max-duration and --on-expire send the policy', async () => {
    posted.length = 0;
    await pt(['browser', 'create', '--max-duration', '90', '--on-expire', 'delete']);
    expect(posted).toEqual([{ max_duration_minutes: 90, on_expire: 'delete' }]);
    posted.length = 0;
    await pt(['browser', 'create', '--name', 'plain']);
    expect(posted).toEqual([{ name: 'plain' }]);
  });

  test('get prints the usage estimate and the expiry on stderr, under the table', async () => {
    const { out, err } = await pt(['browser', 'get', BROWSER.id]);
    expect(out).toContain(BROWSER.id);
    expect(err).toContain('usage (estimate since 2026-12-03T08:00:00.000Z): ran 1h 30m, egress 1.5 GiB, residential 256.0 MiB, about $2.1464');
    expect(err).toContain('expires 2026-12-03T11:30:00.000Z: paused then (max 90 min in one go)');
  });

  test('JSON output is the read as it is, with no note', async () => {
    const { out, err } = await pt(['browser', 'get', BROWSER.id], 'json');
    expect(JSON.parse(out).usage.estimated_cost_usd).toBe(2.1464);
    expect(err).not.toContain('usage (estimate');
  });
});
