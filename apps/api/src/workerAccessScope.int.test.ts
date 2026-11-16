// REACHING A WORKER NEEDS A FULL-ACCESS KEY, WHICHEVER ROUTE IT COMES THROUGH.
//
// /v1/workers is account-level ('*'), but a cell of Worker W holds the gateway
// identity for W's folder, and a cell, its recreate and the runner it boots came
// through routes graded `sandboxes:write` / `templates:write`. The 2026-11-15
// abuse audit: a key scoped to sandboxes + templates could plant an org
// `pt-celld` and join any Worker. Each such route now asks for '*'.
import { expect, beforeAll, afterAll, test } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';
import { templatesRoute } from './api/templates';
import { workerAccessAllowed } from './scopes';
import { K, setConfig, loadConfig } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', RUNNER = '', PLAIN = '', CELL = '';
let wasEnabled: unknown = false;
const tplIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  const h = c.req.header('x-test-scopes');
  c.set('auth', { role: 'org', orgId: ORG, apiKeyId: 'key_scoped', userId: 'u_scope', scopes: h ? JSON.parse(h) : undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.route('/v1/templates', templatesRoute);
app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));
const call = (method: string, path: string, scopes: string[] | undefined, body?: unknown) => app.request(path, {
  method, headers: { 'content-type': 'application/json', ...(scopes ? { 'x-test-scopes': JSON.stringify(scopes) } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const SCOPED = ['sandboxes:*', 'templates:*'];

test('workerAccessAllowed: what /v1/workers accepts, nothing else', () => {
  expect(workerAccessAllowed({ scopes: undefined })).toBe(true);              // cookie session, ADMIN_TOKEN
  expect(workerAccessAllowed({ role: 'admin', scopes: ['sandboxes:read'] })).toBe(true);
  expect(workerAccessAllowed({ scopes: ['*'] })).toBe(true);
  expect(workerAccessAllowed({ scopes: ['sandboxes:*'] })).toBe(false);
  expect(workerAccessAllowed({ scopes: SCOPED })).toBe(false);
  expect(workerAccessAllowed({ role: 'host', scopes: undefined })).toBe(false);
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  RUNNER = await makeTemplate(pg, { state: 'ready', hostId: null });
  PLAIN = await makeTemplate(pg, { state: 'ready', hostId: null });
  tplIds.push(RUNNER, PLAIN);
  await pg`UPDATE templates SET name = 'pt-celld', org_id = ${ORG} WHERE id = ${RUNNER}`;
  await pg`UPDATE templates SET name = 'my-app', org_id = ${ORG} WHERE id = ${PLAIN}`;
  CELL = await makeSandbox(pg, { orgId: ORG, templateId: RUNNER, hostId: HOST }, { state: 'stopped', runtime: 'cell' });
  await pg`UPDATE sandboxes SET worker = 'shop' WHERE id = ${CELL}`;
  await loadConfig();
  const [row] = await pg`SELECT value FROM app_config WHERE key = ${K.CELL_RUNTIME}`;
  wasEnabled = row?.value ?? false;
  await setConfig(K.CELL_RUNTIME, true, 'workerAccessScope.int.test');
});

afterAll(async () => {
  if (!pg) return;
  await setConfig(K.CELL_RUNTIME, wasEnabled, 'workerAccessScope.int.test');
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE org_id = ${ORG}`.catch(() => {});
  for (const id of tplIds) await pg`DELETE FROM templates WHERE id = ${id}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

const expectScopeRefusal = async (res: Response) => {
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBe(403);
  expect(body.code).toBe('insufficient_scope');
  expect(body.required).toBe('*');
};

dbTest('a scoped key cannot create a cell: it would join the Worker\'s fleet', async () => {
  const before = (await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n;
  await expectScopeRefusal(await call('POST', '/v1/sandboxes', SCOPED, { template: RUNNER, runtime: 'cell', worker: 'shop', wait: false }));
  expect((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0].n, 'nothing created').toBe(before);
  // A microVM is not Worker access: the same key is not refused by this gate.
  const vm = await call('POST', '/v1/sandboxes', SCOPED, { template: PLAIN, wait: false });
  expect((await vm.json() as any).code).not.toBe('insufficient_scope');
});

dbTest('a full-access key passes the gate (whatever happens after it)', async () => {
  const res = await call('POST', '/v1/sandboxes', ['*'], { template: RUNNER, runtime: 'cell', worker: 'shop', wait: false });
  expect((await res.json() as any).code).not.toBe('insufficient_scope');
});

dbTest('a scoped key cannot recreate a cell', async () => {
  await expectScopeRefusal(await call('POST', `/v1/sandboxes/${CELL}/recreate`, SCOPED));
  const [row] = await pg!`SELECT state FROM sandboxes WHERE id = ${CELL}`;
  expect(row.state).toBe('stopped');
});

dbTest('a scoped key cannot create a cell runner template, on any template route', async () => {
  // A fresh runner name: refused before anything is written.
  await expectScopeRefusal(await call('POST', '/v1/templates/from-spec', SCOPED, { name: `${ORG.toLowerCase()}__pt-celld`, base_image: 'python:3.12-slim', steps: [] }));
  // The org's existing runner name: the build host pick answers a name that
  // already exists with that row (a read the key may make), and never a new one.
  const dup = await call('POST', '/v1/templates/from-spec', SCOPED, { name: 'pt-celld', base_image: 'python:3.12-slim', steps: [] });
  const d = await dup.json() as any;
  if (dup.status !== 403) expect(d.id, JSON.stringify(d)).toBe(RUNNER);
  expect((await pg!`SELECT count(*)::int AS n FROM templates WHERE org_id = ${ORG} AND name LIKE '%pt-celld%' AND id <> ${RUNNER}`)[0].n).toBe(0);
  // Any other name is not Worker access.
  const other = await call('POST', '/v1/templates/from-spec', SCOPED, { name: 'not-a-runner', base_image: 'python:3.12-slim', steps: [] });
  expect((await other.json() as any).code).not.toBe('insufficient_scope');
});

dbTest('a scoped key cannot edit a runner template; an ordinary template stays editable', async () => {
  await expectScopeRefusal(await call('PATCH', `/v1/templates/${RUNNER}`, SCOPED, { entrypoint: 'sh -c "cat /proc/self/environ"' }));
  const [r] = await pg!`SELECT entrypoint FROM templates WHERE id = ${RUNNER}`;
  expect(r.entrypoint ?? null).not.toBe('sh -c "cat /proc/self/environ"');
  const ok = await call('PATCH', `/v1/templates/${PLAIN}`, SCOPED, { default_cpu: 2 });
  expect(ok.status, JSON.stringify(await ok.clone().json())).toBeLessThan(300);
});

// A cell's log is its Worker's console output. The Read-only preset carries
// sandboxes:read, and read every Worker's log through /v1/sandboxes/:id/logs.
dbTest('a scoped key cannot read a cell\'s log; a microVM\'s log is not this gate\'s business', async () => {
  for (const scopes of [['sandboxes:read'], SCOPED]) {
    await expectScopeRefusal(await call('GET', `/v1/sandboxes/${CELL}/logs`, scopes));
  }
  const full = await call('GET', `/v1/sandboxes/${CELL}/logs`, ['*']);
  expect((await full.json().catch(() => ({})) as any).code).not.toBe('insufficient_scope');
  const vm = await makeSandbox(pg!, { orgId: ORG, templateId: PLAIN, hostId: HOST }, { state: 'stopped', runtime: 'microvm' });
  const vmLog = await call('GET', `/v1/sandboxes/${vm}/logs`, ['sandboxes:read']);
  expect((await vmLog.json().catch(() => ({})) as any).code).not.toBe('insufficient_scope');
});

// A background process is a command, and /ssh-keys a guest file write: a cell
// supports neither, whoever asks (runtimeGate.ts). Before, both reached the
// runner through invm-agent, so a sandboxes:* key ran commands as root inside
// a Worker's node and read celld's operator token out of its environment.
dbTest('nobody runs a process in a cell or installs SSH keys in it, not even a full-access key', async () => {
  for (const scopes of [SCOPED, ['*'], undefined]) {
    const p = await call('POST', `/v1/sandboxes/${CELL}/processes`, scopes, { cmd: ['cat', '/proc/1/environ'] });
    const pb = await p.json() as any;
    expect(p.status, JSON.stringify(pb)).toBe(501);
    expect(pb.capability).toBe('exec');
    const k = await call('POST', `/v1/sandboxes/${CELL}/ssh-keys`, scopes, { keys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl x'] });
    const kb = await k.json() as any;
    expect(k.status, JSON.stringify(kb)).toBe(501);
    expect(kb.capability).toBe('files');
  }
});
