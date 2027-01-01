// `pt sandbox network`: the pending note for a policy stored on a stopped
// sandbox, and `--blocked` (GET /v1/sandboxes/:id/network/blocked) in table
// and JSON form, against a stub control plane, as a real CLI process.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const RUNNING = 'sbx_01JQXY7Z8Q0000000000000001';
const STOPPED = 'sbx_01JQXY7Z8Q0000000000000002';
const BLOCKED = {
  sandbox_id: RUNNING, live: true, state: 'running', capacity: 200, evicted: 4,
  entries: [
    { destination: '203.0.113.7', port: 5432, protocol: 'tcp', via: 'firewall', count: 9, first_seen: '2026-11-30T00:00:00.000Z', last_seen: '2026-11-30T00:00:05.000Z' },
    { destination: 'blocked.example', port: 443, protocol: 'tcp', via: 'proxy', count: 2, first_seen: '2026-11-30T00:00:00.000Z', last_seen: '2026-11-30T00:00:01.000Z' },
  ],
};
const PENDING = { ok: true, allow_internet_access: false, allow_out: [], deny_out: ['0.0.0.0/0'], rules: {}, proxy: false, applied_at: null, pending: true };

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const seen: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      seen.push(`${req.method} ${p}`);
      if (p === `/v1/sandboxes/${RUNNING}/network/blocked`) return Response.json(BLOCKED);
      if (p === `/v1/sandboxes/${STOPPED}/network/blocked`) {
        return Response.json({ sandbox_id: STOPPED, live: false, state: 'stopped', reason: 'sandbox_not_running', capacity: 200, evicted: 0, entries: [] });
      }
      if (p === `/v1/sandboxes/${STOPPED}/network`) return Response.json(PENDING);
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
  return { code, out, err };
}

describe('pt sandbox network --blocked', () => {
  test('a table of destination, port, protocol, via, count, last_seen', async () => {
    const r = await pt(['sandbox', 'network', RUNNING, '--blocked']);
    expect(r.code, r.err).toBe(0);
    expect(r.out.split('\n')[0]).toMatch(/DESTINATION\s+PORT\s+PROTOCOL\s+VIA\s+COUNT\s+LAST_SEEN/);
    expect(r.out).toContain('203.0.113.7');
    expect(r.out).toContain('blocked.example');
    expect(r.err).toContain('4 older entries evicted (capacity 200)');
    expect(seen).toContain(`GET /v1/sandboxes/${RUNNING}/network/blocked`);
  });

  test('--output json prints the API answer as is', async () => {
    const r = await pt(['sandbox', 'network', RUNNING, '--blocked', '-o', 'json']);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toEqual(BLOCKED);
  });

  test('a stopped sandbox says why there is nothing', async () => {
    const r = await pt(['sandbox', 'network', STOPPED, '--blocked']);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain('not running (stopped)');
  });
});

describe('pt sandbox network on a stopped sandbox', () => {
  test('a stored policy says it applies at the next start', async () => {
    const r = await pt(['sandbox', 'network', STOPPED, '--no-internet']);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain('pending: applies at next start');
    expect(seen).toContain(`POST /v1/sandboxes/${STOPPED}/network`);
  });
});
