import { test, expect, beforeAll, afterAll } from 'bun:test';
import { ulid } from 'ulid';
import { Hono } from 'hono';
import type postgres from 'postgres';
process.env.PT_SBX_DOMAIN = 'sbx-test.example';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { tlsAsk } from './tlsAsk';

// A CERTIFICATE ONLY FOR A HOSTNAME OF OURS. Caddy asks this endpoint before
// on-demand issuance; a yes for anything else hands Let's Encrypt quota — and a
// certificate carrying our domain — to whoever can point a name at the edge.
let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', templateId = '', sbxId = '';
const app = new Hono().get('/internal/tls-ask', tlsAsk);
const ask = async (domain?: string) => (await app.request('/internal/tls-ask' + (domain === undefined ? '' : `?domain=${encodeURIComponent(domain)}`))).status;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  // A real id: a preview host's id must be a ULID (sandboxProxy isSandboxShortId),
  // and the factory's default `sbx_test_…` is not one.
  sbxId = await makeSandbox(pg, { orgId, templateId }, { state: 'stopped', id: `sbx_${ulid()}` });
  // A certificate is only for a port the sandbox exposes (sandboxProxy tlsPortServable).
  await pg`UPDATE sandboxes SET exposed_ports = ${pg.json([8080, 3000])} WHERE id = ${sbxId}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a preview hostname of an existing sandbox is allowed, with or without the region label, whatever its state', async () => {
  const short = sbxId.replace(/^sbx_/, '').toLowerCase();
  expect(await ask(`8080-${short}.eu-west.sbx-test.example`)).toBe(200);
  expect(await ask(`3000-${short}.sbx-test.example`)).toBe(200);
  expect(await ask(`8080-${short.toUpperCase()}.us-east.sbx-test.example`)).toBe(200);
});

dbTest('a port the sandbox does not expose is refused', async () => {
  const short = sbxId.replace(/^sbx_/, '').toLowerCase();
  expect(await ask(`8081-${short}.eu-west.sbx-test.example`)).toBe(403);
  expect(await ask(`1-${short}.sbx-test.example`)).toBe(403);
});

dbTest('a hostname of a sandbox that does not exist is refused', async () => {
  expect(await ask('8080-01zzzzzzzzzzzzzzzzzzzzzzzz.eu-west.sbx-test.example')).toBe(403);
});

dbTest('a deleted sandbox\'s hostname is refused — measured 200 on dev for a sandbox deleted seconds earlier', async () => {
  const short = sbxId.replace(/^sbx_/, '').toLowerCase();
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${sbxId}`;
  try { expect(await ask(`8080-${short}.eu-west.sbx-test.example`)).toBe(403); }
  finally { await pg!`UPDATE sandboxes SET deleted_at = NULL WHERE id = ${sbxId}`; }
});

dbTest('anything that is not a preview hostname is refused — another domain, a bare name, no name', async () => {
  const short = sbxId.replace(/^sbx_/, '').toLowerCase();
  expect(await ask(`8080-${short}.eu-west.sbx-other.example`)).toBe(403);
  expect(await ask('sbx-test.example')).toBe(403);
  expect(await ask('evil.example')).toBe(403);
  expect(await ask('')).toBe(403);
  expect(await ask()).toBe(403);
});
