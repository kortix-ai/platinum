// THE REAL EDGE (src/server.ts), spawned, taking the first preview request
// after its sandbox stopped.
//
// Prod 2026-11-16, docs verification: a sandbox with `auto_resume: false` and a
// server behind a preview URL, stopped. The first preview request after the
// stop hung ~36 s and answered `502 upstream-closed-before-headers`; every
// later one answered `404 auto-resume-disabled` at once. The first carried a
// route hint that still said `running`, and the guest it named never answered.
//
// Here the CP-signed hint says `running` at 10.42.0.2, a guest address the
// host never hands out (allocIP starts at 10.42.1.1): nothing ever answers
// there, as nothing answered from the frozen guest. A fake control plane says
// what the sandbox is now. No guest is dialled successfully.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';

const HINT_KEY = 'stale-test-hint-key';
const HMAC_KEY = 'stale-test-edge-hmac-key-0123456789abcdef';
const NOBODY = '10.42.0.2';
// One sandbox per test: the edge shares a control-plane answer per sandbox briefly.
let n = 0;
const sandbox = () => {
  const short = `01m9st0pped${String(++n).padStart(15, '0')}`;
  return { short, id: `sbx_${short.toUpperCase()}`, host: `8080-${short}.sbx.example.com` };
};
type Sbx = ReturnType<typeof sandbox>;

type Edge = { port: number; proc: ReturnType<typeof Bun.spawn>; logs: () => string };
let edge: Edge, off: Edge;
let cp: ReturnType<typeof Bun.serve>;
/** What GET /v1/sandboxes/:id answers, per sandbox: a row, or an HTTP status. */
const now = new Map<string, Record<string, unknown> | number>();
const asked: string[] = [];

async function freePort(): Promise<number> {
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const p = l.port; l.stop(true); return p;
}

async function spawnEdge(extra: Record<string, string>): Promise<Edge> {
  const port = await freePort();
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp',
      EDGE_PORT: String(port),
      DATABASE_URL: `postgres://edge:edge@127.0.0.1:${await freePort()}/none`,
      EDGE_HINT_SECRET: HINT_KEY, EDGE_HMAC_SECRET: HMAC_KEY,
      CONTROL_PLANE_URL: `http://127.0.0.1:${cp.port}`, ADMIN_TOKEN: 'stale-test-admin',
      PT_DIRECT_TCP: '0', AUTO_RESUME_MS: '1000', EDGE_GUEST_RECHECK_MS: '200',
      ...extra,
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  let out = '';
  for (const stream of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => { const d = new TextDecoder(); for await (const c of stream) out += d.decode(c); })();
  }
  for (let i = 0; i < 200 && !out.includes('[edge-proxy] listening on'); i++) await Bun.sleep(25);
  if (!out.includes('[edge-proxy] listening on')) throw new Error(`edge did not start:\n${out}`);
  return { port, proc, logs: () => out };
}

beforeAll(async () => {
  cp = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
    const p = new URL(req.url).pathname;
    asked.push(`${req.method} ${p}`);
    if (p.endsWith('/resume')) return new Response('no', { status: 403 });
    const answer = now.get(p.split('/')[3] ?? '') ?? 404;
    return typeof answer === 'number' ? new Response('{}', { status: answer }) : Response.json(answer);
  } });
  edge = await spawnEdge({});
  off = await spawnEdge({ EDGE_GUEST_RECHECK_MS: '0' });
});
afterAll(() => { edge?.proc.kill(); off?.proc.kill(); cp?.stop(true); });

const toB64u = (u: Uint8Array) => {
  let s = ''; for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
/** The hint the CP signed from its cached row: running at NOBODY, a public port. */
async function hint(sbx: Sbx, autoResume: boolean): Promise<Record<string, string>> {
  const payload = btoa(JSON.stringify({
    id: sbx.id, internalIp: NOBODY, ports: [8080], orgId: 'org_t', state: 'running', deleted: false,
    exposures: { '8080': { public: true } }, autoResume, iat: Math.floor(Date.now() / 1000),
  }));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(HINT_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = toB64u(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))));
  return { host: sbx.host, 'x-pt-route': payload, 'x-pt-route-sig': sig };
}
/** The sandbox as the control plane has it now. */
const row = (sbx: Sbx, state: string, autoResume: boolean) => ({
  id: sbx.id, state, internal_ip: NOBODY, exposed_ports: [8080], org_id: 'org_t', metadata: { exposures: { '8080': { public: true } } }, auto_resume: autoResume,
});
const WS = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };

/** One raw request: the status, the edge's verdict and the time, or null if nothing came back within `ms`. */
function send(port: number, headers: Record<string, string>, ms: number, method = 'GET'):
  Promise<{ status: number; verdict: string | null; ms: number } | null> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    let buf = '';
    let sock: any;
    const timer = setTimeout(() => { try { sock?.end(); } catch {} resolve(null); }, ms);
    Bun.connect({ hostname: '127.0.0.1', port, socket: {
      open(s) {
        sock = s;
        const body = method === 'GET' ? '' : 'payload';
        s.write(`${method} / HTTP/1.1\r\n${Object.entries({ ...headers, ...(body ? { 'content-length': String(body.length) } : {}) }).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n${body}`);
      },
      data(s, b) {
        buf += new TextDecoder().decode(b);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        clearTimeout(timer);
        const head = buf.slice(0, end);
        resolve({ status: Number(head.split(' ')[1]), verdict: head.match(/^x-pt-edge-verdict:\s*(.*)$/im)?.[1]?.trim() ?? null, ms: performance.now() - t0 });
        s.end();
      },
      error(_s, e) { clearTimeout(timer); reject(e); },
    } }).catch(reject);
  });
}
const strip = (r: Awaited<ReturnType<typeof send>>) => r && { status: r.status, verdict: r.verdict };

test('THE INCIDENT: the first request after the stop gets `404 auto-resume-disabled` in about a second, not a 502 at 36 s', async () => {
  const sbx = sandbox();
  now.set(sbx.id, row(sbx, 'stopping', false));
  const r = await send(edge.port, await hint(sbx, false), 5_000);
  expect(strip(r)).toEqual({ status: 404, verdict: 'auto-resume-disabled' });
  expect(r!.ms).toBeLessThan(2_000);
  expect(asked).toContain(`GET /v1/sandboxes/${sbx.id}`);
  expect(edge.logs()).toContain(`→ ${NOBODY}:8080 stale after`);
});

test('the same for a WebSocket upgrade', async () => {
  const sbx = sandbox();
  now.set(sbx.id, row(sbx, 'stopped', false));
  expect(strip(await send(edge.port, { ...(await hint(sbx, false)), ...WS }, 5_000))).toEqual({ status: 404, verdict: 'auto-resume-disabled' });
});

test('auto-resume on: the request goes down the wake path (here the control plane refuses the resume)', async () => {
  const sbx = sandbox();
  now.set(sbx.id, row(sbx, 'stopped', true));
  expect(strip(await send(edge.port, await hint(sbx, true), 5_000))).toEqual({ status: 404, verdict: 'not-running' });
  expect(asked).toContain(`POST /v1/sandboxes/${sbx.id}/resume`);
});

test('a hint that forbade a wake (a plumbing connection) still forbids it, whatever the sandbox says now', async () => {
  const sbx = sandbox();
  now.set(sbx.id, row(sbx, 'stopped', true));
  expect(strip(await send(edge.port, await hint(sbx, false), 5_000))).toEqual({ status: 404, verdict: 'auto-resume-disabled' });
  await Bun.sleep(100);
  expect(asked).not.toContain(`POST /v1/sandboxes/${sbx.id}/resume`);
});

test('a deleted sandbox (the control plane answers 404) is `no-such-sandbox`', async () => {
  const sbx = sandbox();
  now.set(sbx.id, 404);
  expect(strip(await send(edge.port, await hint(sbx, false), 5_000))).toEqual({ status: 404, verdict: 'no-such-sandbox' });
});

test('a sandbox that is still running at that address is waited on, as before: asked about, never refused', async () => {
  const sbx = sandbox();
  now.set(sbx.id, row(sbx, 'running', false));
  const r = await send(edge.port, await hint(sbx, false), 1_200);
  expect(r === null || r.verdict === 'upstream-unreachable').toBe(true);   // nobody at NOBODY: no answer, or the kernel's own unreachable
  expect(asked).toContain(`GET /v1/sandboxes/${sbx.id}`);
});

test('EDGE_GUEST_RECHECK_MS=0 turns it off: the request waits on the guest, as before this fix', async () => {
  const sbx = sandbox();
  now.set(sbx.id, row(sbx, 'stopping', false));
  const r = await send(off.port, await hint(sbx, false), 1_200);
  expect(r?.verdict).not.toBe('auto-resume-disabled');
  expect(asked).not.toContain(`GET /v1/sandboxes/${sbx.id}`);
  expect(off.logs()).toContain('[edge] silent-guest route recheck OFF (EDGE_GUEST_RECHECK_MS=0)');
  expect(edge.logs()).toContain('[edge] silent-guest route recheck after 200 ms');
});

test('a request with a body that cannot be replayed is told to send it again once the sandbox runs elsewhere', async () => {
  const sbx = sandbox();
  now.set(sbx.id, { ...row(sbx, 'running', false), internal_ip: '10.42.0.3' });
  expect(strip(await send(edge.port, await hint(sbx, false), 5_000, 'POST'))).toEqual({ status: 503, verdict: 'guest-changed' });
});

test('the address the control plane gives after a recheck is pinned like any other: never the host itself', async () => {
  const sbx = sandbox();
  now.set(sbx.id, { ...row(sbx, 'running', false), internal_ip: '127.0.0.1' });
  expect(strip(await send(edge.port, await hint(sbx, false), 5_000))).toEqual({ status: 502, verdict: 'upstream-not-guest' });
  expect(edge.logs()).toContain('refused after recheck: upstream 127.0.0.1 is not a guest address');
});
