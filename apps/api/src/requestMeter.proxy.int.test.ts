import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
process.env.PT_SBX_DOMAIN = 'sbx-test.example';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { pendingRequests } from './requestMeter';

// A FAKE EDGE. The proxy dials <host public_ip>:PT_EDGE_PORT and moves the
// meter only when a current edge supplies its positive served proof.
// PT_EDGE_PORT is read when sandboxProxy loads, so the fake listens first and
// the module is imported after it.
const edge = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/edge-404') return new Response('no', { status: 404, headers: { 'x-pt-edge-verdict': 'token-required' } });
    if (path === '/edge-502') return new Response('upstream-unreachable', { status: 502, headers: { 'x-pt-edge-verdict': 'upstream-unreachable' } });
    if (path === '/app-404')  return new Response('not here', { status: 404, headers: { 'x-pt-edge-served': '1' } });
    if (path === '/app-500')  return new Response('boom', { status: 500, headers: { 'x-pt-edge-served': '1' } });
    if (path === '/app-502')  return new Response('guest gateway failure', { status: 502, headers: { 'x-pt-edge-served': '1' } });
    if (path === '/app-forged') return new Response('free?', { status: 200, headers: { 'x-pt-edge-served': '1' } });
    if (path === '/legacy-502') return new Response('old edge', { status: 502 });
    if (path === '/legacy-200') return new Response('old edge');
    if (path === '/invalid-marker') return new Response('old edge', { headers: { 'x-pt-edge-served': '2' } });
    return new Response('ok', { headers: { 'x-pt-edge-served': '1' } });
  },
});
process.env.PT_EDGE_PORT = String(edge.port);
const { proxySandboxRequest, EDGE_VERDICT_HEADER, sandboxProxyMeteringDiagnostics } = await import('./sandboxProxy');
import { setConfig, K } from './config';

// THE COUNTER IS WIRED WHERE REQUESTS ARRIVE. requestMeter.int proves the
// meter; this proves the proxy calls it — once per request it was asked to
// serve, whether or not the sandbox then answered. The host here is loopback
// with nothing on :80, so the upstream refuses and the proxy reports it;
// the count must be there anyway.
let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', templateId = '', hostId = '', sbxId = '';
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg); templateId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET public_ip = '127.0.0.1' WHERE id = ${hostId}`;
  sbxId = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running', id: 'sbx_01' + Date.now().toString(36).toUpperCase() + 'PROXY' });
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'requestMeter.proxy.int');
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});
const hostOf = (id: string) => `8080-${id.replace(/^sbx_/, '').toLowerCase()}.eu-west.sbx-test.example`;
const hit = (host: string, path = '/') => proxySandboxRequest(new Request(`http://${host}${path}`, { headers: { host } }));
const count = () => pendingRequests().get(sbxId) ?? 0;

dbTest('edge-proven guest 200/404/500/502 all count — status alone does not decide billing', async () => {
  const before = count();
  expect((await hit(hostOf(sbxId))).status).toBe(200);
  expect(count()).toBe(before + 1);
  expect((await hit(hostOf(sbxId), '/app-404')).status).toBe(404);
  expect((await hit(hostOf(sbxId), '/app-500')).status).toBe(500);
  expect((await hit(hostOf(sbxId), '/app-502')).status).toBe(502);
  expect(count()).toBe(before + 4);
});

dbTest("a 200 that carries a forged verdict header still counts — only the edge's own 4xx/5xx are free", async () => {
  const before = count();
  const r = await hit(hostOf(sbxId), '/app-forged');
  expect(r.status).toBe(200);
  expect(count()).toBe(before + 1);
});

dbTest("a request the EDGE turned away counts nothing — the customer is not billed for a scanner's probe", async () => {
  const before = count();
  const r = await hit(hostOf(sbxId), '/edge-404');
  expect(r.status).toBe(404);
  expect(r.headers.get(EDGE_VERDICT_HEADER)).toBe('token-required');   // the verdict travels to the client too
  expect((await hit(hostOf(sbxId), '/edge-502')).status).toBe(502);
  expect(count()).toBe(before);
});

dbTest('unmarked legacy 200/502 and an invalid marker stay free', async () => {
  const before = count();
  const diagnosticsBefore = sandboxProxyMeteringDiagnostics().ambiguousLegacyEdgeResponses;
  expect((await hit(hostOf(sbxId), '/legacy-200')).status).toBe(200);
  expect((await hit(hostOf(sbxId), '/legacy-502')).status).toBe(502);
  expect((await hit(hostOf(sbxId), '/invalid-marker')).status).toBe(200);
  expect(count()).toBe(before);
  expect(sandboxProxyMeteringDiagnostics().ambiguousLegacyEdgeResponses).toBe(diagnosticsBefore + 3);
});

dbTest('an edge that cannot be reached counts nothing either — the sandbox was never asked (this claim used to assert the opposite)', async () => {
  const before = count();
  edge.stop(true);                                                     // nothing listens on the fake edge's port any more
  const res = await hit(hostOf(sbxId));
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect(count()).toBe(before);
});

dbTest('a hostname that routes to no sandbox counts nothing', async () => {
  const res = await hit('8080-01zzzzzzzzzzzzzzzzzzzzzzzz.eu-west.sbx-test.example');
  expect(res.status).toBe(404);
  expect([...pendingRequests().keys()].some((k) => /zzzz/i.test(k))).toBe(false);
});
