// A stop must reach the route hint of the very next preview request.
//
// Prod 2026-11-16, docs verification: an `auto_resume: false` sandbox with a
// server behind a preview URL was stopped, and the first preview request after
// the stop hung ~36 s and answered `502 upstream-closed-before-headers`; every
// later one was `404 auto-resume-disabled` at once. The stop committed
// `stopping`, but this process's 1 s route cache still held `running` from the
// request before it, so it signed `running` into the hint and the host edge
// forwarded the request to the guest the stop was freezing.
//
// These drive the real proxySandboxRequest and the real stop claim against a
// fake host edge that records the hint it was sent. The database is a mutable
// row: what `state` says when a read begins is what that read returns.
//
// Run on its own (CI does: xargs -n1 bun test): the env and module mocks are process-global.
import { afterAll, expect, mock, test } from 'bun:test';

process.env.PT_SBX_DOMAIN = 'sbx-forget.example';
process.env.EDGE_HINT_SECRET = 'route-forget-test-hint-secret';
const seen: Array<{ state: string; autoResume: boolean }> = [];
const edge = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(req) {
    // Only the proxy's requests: a PTXP machine probes local ports on its own.
    const raw = req.headers.get('x-pt-route');
    if (!raw) return new Response('not a proxied request', { status: 400 });
    const hint = JSON.parse(atob(raw));
    seen.push({ state: hint.state, autoResume: hint.autoResume });
    // What the host edge answers for each, so the test reads like the incident.
    return hint.state === 'running'
      ? new Response('guest', { status: 200, headers: { 'x-pt-edge-served': '1' } })
      : new Response('auto-resume-disabled', { status: 404, headers: { 'x-pt-edge-verdict': 'auto-resume-disabled' } });
  },
});
process.env.PT_EDGE_PORT = String(edge.port);
afterAll(() => edge.stop(true));

const SHORT = '01k9f0rget0000000000000000';
const SBX = 'sbx_' + SHORT.toUpperCase();
let state = 'running';
let readDelayMs = 0;
let reads = 0;
const real = await import('./db/client');
mock.module('./db/client', () => ({
  ...real,
  sql: async (strings: TemplateStringsArray) => {
    if (!strings.join('').includes('FROM sandboxes s')) return [];
    reads++;
    const atStart = state;   // the snapshot this read sees
    if (readDelayMs) await Bun.sleep(readDelayMs);
    return [{
      sbx_id: SBX, public_ip: '127.0.0.1', state: atStart, internal_ip: '10.42.7.9', org_id: 'org_f', user_id: null,
      exposed_ports: [8080], metadata: { exposures: { '8080': { public: true } } }, internal_org: false,
      deleted_at: null, auto_resume: false,
    }];
  },
  db: { execute: () => Promise.resolve([]) },
}));
const { proxySandboxRequest, ROUTE_CACHE_TTL_MS } = await import('./sandboxProxy');
const { claimAndEnqueueSandboxStop } = await import('./sandboxStopAdmission');

const host = `8080-${SHORT}.eu-west.sbx-forget.example`;
const preview = async () => {
  const res = await proxySandboxRequest(new Request(`http://${host}/`, { headers: { host, 'x-pt-peer-ip': '198.51.100.9' } }));
  await res.arrayBuffer();
  return { status: res.status, hinted: seen[seen.length - 1]?.state };
};
/** POST /stop's claim, against a database that commits it: the row reads `stopping` from here on. */
const stop = async () => {
  const database = { execute: async () => { state = 'stopping'; return [{ id: 'cmd_forget' }]; } };
  expect(await claimAndEnqueueSandboxStop(database, { sandboxId: SBX, hostId: 'host_f' })).toBe('cmd_forget');
};
const reset = async () => { state = 'running'; readDelayMs = 0; await Bun.sleep(ROUTE_CACHE_TTL_MS + 50); };

test('THE INCIDENT: the first preview request after a stop is signed `stopping`, not the cached `running`', async () => {
  await reset();
  expect(await preview()).toEqual({ status: 200, hinted: 'running' });   // caches the route
  const before = reads;
  await stop();
  // Well inside the cache's second. Before the fix: hinted 'running', and the
  // host edge forwarded the request to the guest the stop was freezing.
  expect(await preview()).toEqual({ status: 404, hinted: 'stopping' });
  expect(reads - before).toBe(1);   // it read the row again
  // And the answer after that is cached as usual: the same, with no new read.
  expect(await preview()).toEqual({ status: 404, hinted: 'stopping' });
  expect(reads - before).toBe(1);
});

test('a route read that began before the stop does not cache its `running` over it', async () => {
  await reset();
  readDelayMs = 40;
  const inFlight = preview();               // reads `running`, answers after the stop
  await Bun.sleep(10);
  await stop();
  expect(await inFlight).toEqual({ status: 200, hinted: 'running' });   // it was running when that read began
  readDelayMs = 0;
  expect(await preview()).toEqual({ status: 404, hinted: 'stopping' });
});

test('a stop that claims nothing (already stopping) forgets nothing and changes nothing', async () => {
  await reset();
  expect(await preview()).toEqual({ status: 200, hinted: 'running' });
  const before = reads;
  const noClaim = { execute: async () => [] };
  expect(await claimAndEnqueueSandboxStop(noClaim, { sandboxId: SBX, hostId: 'host_f' })).toBeNull();
  expect(await preview()).toEqual({ status: 200, hinted: 'running' });
  expect(reads - before).toBe(0);   // still served from the cache
});
