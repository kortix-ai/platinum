import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
process.env.PT_SBX_DOMAIN = 'sbx-test.example';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { proxySandboxRequest } from './sandboxProxy';
import { pendingRequests } from './requestMeter';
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
const hit = (host: string) => proxySandboxRequest(new Request(`http://${host}/`, { headers: { host } }));

dbTest('one proxied request counts one, even when the sandbox refuses it', async () => {
  const res = await hit(hostOf(sbxId));
  expect(res.status).toBeGreaterThanOrEqual(500);          // nothing listens on loopback :80 — the upstream refused
  expect(pendingRequests().get(sbxId)).toBe(1);
  await hit(hostOf(sbxId));
  expect(pendingRequests().get(sbxId)).toBe(2);
});

dbTest('a hostname that routes to no sandbox counts nothing', async () => {
  const res = await hit('8080-01zzzzzzzzzzzzzzzzzzzzzzzz.eu-west.sbx-test.example');
  expect(res.status).toBe(404);
  expect([...pendingRequests().keys()].some((k) => /zzzz/i.test(k))).toBe(false);
});
