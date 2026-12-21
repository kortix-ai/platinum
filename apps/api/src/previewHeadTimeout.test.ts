// How long a preview may take to start answering, hop by hop.
//
// Dev, 2026-11-16: a microVM app that slept N s before answering came back
// through its preview URL as 200 for N <= 33 and as `502
// upstream-closed-before-headers` ("This sandbox URL is not active") at 33.95 s
// for N = 40..100. The chain is Caddy (sandbox block) -> this CP -> the host
// edge -> the guest, and every hop's wait for a response head was an accident of
// an idle timer: the edge's Bun idleTimeout (35 s), this process's (61 s),
// Caddy's response_header_timeout (90 s). The shortest one won.
//
// Now the edge gives the app 100 s from its last request byte and answers 504
// itself; each hop in front of it waits longer than the hop behind it, so the
// answer a caller reads is the edge's, never a closed socket.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROXY_RESPONSE_HEAD_TIMEOUT_S, PROXY_UPSTREAM_IDLE_MS } from './sandboxProxy';
import { bindServerRequest, setServerRequestTimeout, DRAIN_IDLE_TIMEOUT_S } from './responseStream';

const ROOT = join(import.meta.dir, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const num = (src: string, re: RegExp, what: string) => {
  const m = re.exec(src);
  expect(m, `${what} is gone`).toBeTruthy();
  return Number(m![1].replace(/_/g, ''));
};

test('FENCE: each hop waits longer for a response head than the hop behind it', () => {
  const edgeHeadMs = num(read('apps/edge/src/rawHttpForward.ts'), /export const EDGE_RESPONSE_HEAD_TIMEOUT_MS = ([0-9_]+);/, 'the edge head limit');
  const resumeMs = num(read('apps/edge/src/autoResume.ts'), /export const DEFAULT_RESUME_MS = ([0-9_]+);/, 'the edge auto-resume default');
  const caddyS = num(read('infra/caddy/install-sbx-edge.sh'), /response_header_timeout\s+(\d+)s/, "Caddy's sandbox response_header_timeout");
  // The edge: the app's 100 s, after up to 30 s of waking a paused sandbox.
  expect(edgeHeadMs).toBe(100_000);
  expect(PROXY_RESPONSE_HEAD_TIMEOUT_S * 1000, 'the CP must outlast the edge (resume + head limit), or callers get a 502 instead of its 504')
    .toBeGreaterThan(resumeMs + edgeHeadMs);
  expect(caddyS, 'Caddy must outlast the CP, or it answers its own empty 504').toBeGreaterThan(PROXY_RESPONSE_HEAD_TIMEOUT_S);
  // Bun's per-request timeout is capped at 255 s: a larger hold silently clamps.
  expect(PROXY_RESPONSE_HEAD_TIMEOUT_S).toBeLessThanOrEqual(DRAIN_IDLE_TIMEOUT_S);
  expect(Math.ceil(edgeHeadMs / 1000) + 10).toBeLessThanOrEqual(DRAIN_IDLE_TIMEOUT_S);
});

test('FENCE: a started body may be silent 100 s at the edge, and the CP waits longer than the edge', () => {
  // Dev 2026-11-16: headers, then nothing for 45/70/110 s, was cut at 35.06 s
  // (the edge's server idle timer). A reasoning model's stream looks like that.
  const edgeIdleMs = num(read('apps/edge/src/rawHttpForward.ts'), /export const EDGE_RESPONSE_IDLE_MS = ([0-9_]+);/, 'the edge body idle limit');
  expect(edgeIdleMs).toBe(100_000);
  expect(PROXY_UPSTREAM_IDLE_MS, 'the CP must not close a body the edge still carries').toBeGreaterThan(edgeIdleMs);
  expect(read('apps/edge/src/server.ts')).toContain('upstreamIdleMs: EDGE_RESPONSE_IDLE_MS');
  expect(read('apps/api/src/sandboxProxy.ts')).toContain('upstreamIdleMs: PROXY_UPSTREAM_IDLE_MS');
  // Body silence is checked against the server's drain hold (255 s), never past it.
  expect(PROXY_UPSTREAM_IDLE_MS / 1000).toBeLessThan(DRAIN_IDLE_TIMEOUT_S);
});

test('FENCE: the CP holds its timer before it forwards, at every preview entry', () => {
  // From the visitor's entry on: an app's health probe forwards too, with no visitor's timer to hold.
  const proxy = read('apps/api/src/sandboxProxy.ts').split('export async function proxySandboxRequest(')[1] ?? '';
  const hold = proxy.indexOf('holdServerTimeout?.(PROXY_RESPONSE_HEAD_TIMEOUT_S)');
  const fwd = proxy.indexOf('await forwardOverTcp({');
  expect(hold, 'proxySandboxRequest no longer holds the server timer').toBeGreaterThan(0);
  expect(hold, 'the hold must come before the forward').toBeLessThan(fwd);
  const server = read('apps/api/src/server.ts');
  const calls = server.match(/proxySandboxRequest\([^\n]*\);/g) ?? [];
  expect(calls.length).toBeGreaterThan(0);
  for (const c of calls) expect(c, 'every preview entry passes the hold').toContain('setServerRequestTimeout(srv, req,');
});

test('FENCE: the edge holds its own timer above the head limit for every forward', () => {
  const src = read('apps/edge/src/server.ts');
  expect(src).toContain('srv.timeout(req, EDGE_HEAD_HOLD_S)');
  expect(src).toContain('headTimeoutMs: EDGE_RESPONSE_HEAD_TIMEOUT_MS');
  expect(src.indexOf('srv.timeout(req, EDGE_HEAD_HOLD_S)')).toBeLessThan(src.indexOf('forwardWithWakeRetry(() => forwardViaRawSocket({'));
});

test('setServerRequestTimeout clamps to Bun\'s 1..255 and is a no-op off Bun', () => {
  const seen: number[] = [];
  const fake = { timeout: (_r: Request, s: number) => { seen.push(s); } };
  const req = new Request('http://x/');
  setServerRequestTimeout(fake, req, 150);
  setServerRequestTimeout(fake, req, 0);
  setServerRequestTimeout(fake, req, 10_000);
  setServerRequestTimeout(fake, req, 1.2);
  expect(seen).toEqual([150, 1, 255, 2]);
  expect(() => setServerRequestTimeout({}, req, 5)).not.toThrow();
  expect(() => setServerRequestTimeout(null, req, 5)).not.toThrow();
});

test('setServerRequestTimeout acts on the Request Bun handed fetch(), even through a reconstruction', () => {
  const targets: Request[] = [];
  const fake = { timeout: (r: Request) => { targets.push(r); } };
  const original = new Request('http://x/');
  const rebuilt = new Request(original, { headers: { 'x-a': '1' } });
  bindServerRequest(rebuilt, original);
  setServerRequestTimeout(fake, rebuilt, 30);
  expect(targets[0]).toBe(original);
});

// The mechanism, on a short clock: Bun.serve with a 4 s idleTimeout, a handler
// that answers after 9 s. Unheld, Bun closes the connection on its idle tick
// (the 61 s cut, scaled down); held, the answer arrives.
test('a held request outlives the server idle timer; an unheld one is cut by it', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 4,
    async fetch(req, srv) {
      if (new URL(req.url).searchParams.get('held') === '1') setServerRequestTimeout(srv, req, 14);
      await new Promise((r) => setTimeout(r, 9_000));
      return new Response('late');
    },
  });
  const ask = async (q: string) => {
    const t0 = performance.now();
    try {
      const r = await fetch(`http://127.0.0.1:${server.port}/?${q}`);
      return { status: r.status, body: await r.text(), ms: performance.now() - t0 };
    } catch (e) {
      return { status: 0, body: String((e as Error)?.message ?? e), ms: performance.now() - t0 };
    }
  };
  try {
    const [held, unheld] = await Promise.all([ask('held=1'), ask('held=0')]);
    expect(held, JSON.stringify(held)).toMatchObject({ status: 200, body: 'late' });
    expect(unheld.status, JSON.stringify(unheld)).not.toBe(200);
    expect(unheld.ms).toBeLessThan(9_000);
  } finally { server.stop(true); }
}, 30_000);
