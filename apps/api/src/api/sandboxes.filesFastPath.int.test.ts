// flags.files_fast_path: the files routes' guard (loadRunning) reads the sandbox
// row from the exec row cache (loadSbxCached, 1 s, org-scoped) and, through
// prefetchFilesRow, starts that read as the request arrives.
//
// What these pin:
//   - flag off: the per-request read is untouched (a DB change shows at once);
//   - flag on: the same scope as the fresh read for every kind of caller, and a
//     cached row is never served across org buckets;
//   - flag on: a lifecycle write in this process (invalidateSbx) is seen at once,
//     a write the process did not see is seen within the cache's second;
//   - the prefetch is what the handler uses, and only for the files routes;
//   - x-pt-timing: 1 gets a Server-Timing breakdown that says where the row came from.
//
// No guest is involved: every request stops at the handler's own 400 for a
// missing path, which it reaches only after the guard has passed.
import { expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute, prefetchFilesRow, invalidateSbx } from './sandboxes';
import { __setConfigValueForTest, K } from '../config';
import { filesTimingStart, filesTimingValue } from '../filesTiming';
import type { AuthCtx } from '../auth';

let pg: ReturnType<typeof postgres> | null = null;
let A = '', B = '', TPL = '', HOST = '';
let SA = '', SB = '';
const ids: string[] = [];

const orgA = (): AuthCtx => ({ role: 'org', orgId: A, apiKeyId: 'key_a' });
const orgB = (): AuthCtx => ({ role: 'org', orgId: B, apiKeyId: 'key_b' });
const sessionAdminB = (): AuthCtx => ({ role: 'admin', orgId: B, apiKeyId: null, sessionId: 'sess_b' });
const hostKeyB = (): AuthCtx => ({ role: 'admin', orgId: B, apiKeyId: 'key_h', hostId: 'host_x' });
const bareAdmin = (): AuthCtx => ({ role: 'admin', orgId: B, apiKeyId: null });

let as: AuthCtx = { role: 'org', orgId: '', apiKeyId: null };
// The server's order: auth, then the org gates (where prefetchFilesRow runs), then the routes;
// the timing wraps them all, as the request log middleware does.
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  filesTimingStart(c, performance.now());
  await next();
  const t = filesTimingValue(c);
  if (t) c.res.headers.set('server-timing', t);
});
app.use('*', async (c, next) => { c.set('auth', as); await next(); });
app.use('/v1/*', async (c, next) => { prefetchFilesRow(c); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);

const flag = (orgs: Record<string, boolean>) =>
  __setConfigValueForTest(K.ORG_OVERRIDES, Object.fromEntries(Object.entries(orgs).map(([o, on]) => [o, { filesFastPath: on }])));

async function call(auth: AuthCtx, id: string, route = 'files', timing = false) {
  as = auth;
  const r = await app.request(`/v1/sandboxes/${id}/${route}`, timing ? { headers: { 'x-pt-timing': '1' } } : undefined);
  const body = await r.json().catch(() => ({})) as any;
  return { status: r.status, code: body?.code as string | undefined, timing: r.headers.get('server-timing') };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  A = await makeOrg(pg); B = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  for (const org of [A, B]) {
    const id = await makeSandbox(pg, { orgId: org, templateId: TPL, hostId: HOST }, { state: 'running' });
    await pg`UPDATE sandboxes SET internal_ip = '10.77.0.2' WHERE id = ${id}`;
    ids.push(id);
  }
  [SA, SB] = ids;
});

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  for (const id of ids) invalidateSbx(id);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of ids) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE id = ${id}`.catch(() => {});
  }
  for (const o of [A, B]) {
    await pg`DELETE FROM audit_events WHERE org_id = ${o}`.catch(() => {});
    await cleanupOrg(pg, o).catch(() => {});
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await pg.end();
});

const setRow = (id: string, state: string, deleted = false) =>
  pg!`UPDATE sandboxes SET state = ${state}, deleted_at = ${deleted ? new Date() : null} WHERE id = ${id}`;

dbTest('flag off: every request reads the row, so a change shows at once', async () => {
  flag({ [A]: false });
  try {
    expect((await call(orgA(), SA, 'files', true))).toMatchObject({ status: 400 });
    await setRow(SA, 'stopped');
    expect(await call(orgA(), SA)).toMatchObject({ status: 409, code: 'sandbox_not_running' });
    const t = await call(orgA(), SA, 'files', true);
    expect(t.timing).toContain('row;dur=');
    expect(t.timing).toContain('desc=db');
  } finally { await setRow(SA, 'running'); }
});

dbTest('flag on: the same scope as the fresh read, for every kind of caller', async () => {
  flag({ [A]: true, [B]: true });
  const cases: Array<[string, AuthCtx, string, number, string?]> = [
    ['org A, own box', orgA(), SA, 400],
    ['org A, org B\'s box', orgA(), SB, 404, 'sandbox_not_found'],
    ['org B, org A\'s box', orgB(), SA, 404, 'sandbox_not_found'],
    ['session super-admin browsing B, A\'s box', sessionAdminB(), SA, 404, 'sandbox_not_found'],
    ['host credential of org B, A\'s box', hostKeyB(), SA, 404, 'sandbox_not_found'],
    ['bare ADMIN_TOKEN, A\'s box (the cross-org bucket)', bareAdmin(), SA, 400],
    ['org A, an id that does not exist', orgA(), 'sbx_does_not_exist', 404, 'sandbox_not_found'],
  ];
  // Twice: the second pass is answered from whatever the first one cached.
  for (const pass of [1, 2]) {
    for (const [name, auth, id, status, code] of cases) {
      const r = await call(auth, id);
      expect(r.status, `${name} (pass ${pass})`).toBe(status);
      if (code) expect(r.code, `${name} (pass ${pass})`).toBe(code);
    }
  }
  // Org A's cached row is never what org B is answered from.
  expect((await call(orgA(), SA)).status).toBe(400);
  expect((await call(orgB(), SA)).status).toBe(404);
});

dbTest('flag on: a lifecycle write in this process is seen at once, any other within the cache second', async () => {
  flag({ [A]: true });
  try {
    expect((await call(orgA(), SA)).status).toBe(400);
    // A stop this process did not write: the cached running row answers for up to its second, as for /exec.
    await setRow(SA, 'stopped');
    expect((await call(orgA(), SA)).status).toBe(400);
    // A lifecycle write here drops the row (invalidateSbx): the next request reads it.
    invalidateSbx(SA);
    expect(await call(orgA(), SA)).toMatchObject({ status: 409, code: 'sandbox_not_running' });
    // A delete nobody here saw is seen once the second is up.
    await setRow(SA, 'running');
    invalidateSbx(SA);
    expect((await call(orgA(), SA)).status).toBe(400);
    await setRow(SA, 'running', true);
    await Bun.sleep(1_100);
    expect(await call(orgA(), SA)).toMatchObject({ status: 404, code: 'sandbox_not_found' });
  } finally { await setRow(SA, 'running'); invalidateSbx(SA); }
});

dbTest('flag on: a refusal is never answered from the cache; a sandbox started or created elsewhere is served', async () => {
  flag({ [A]: true });
  try {
    await setRow(SA, 'stopped');
    invalidateSbx(SA);
    const stopped = await call(orgA(), SA, 'files', true);
    expect(stopped).toMatchObject({ status: 409, code: 'sandbox_not_running' });
    expect(stopped.timing).toContain('desc=recheck');
    // Another control plane process starts it: nothing here drops the cached 'stopped' row.
    await setRow(SA, 'running');
    expect((await call(orgA(), SA)).status).toBe(400);
    // The same for a row cached as missing: the next request reads it again.
    const ghost = `${SA}_x`;
    expect(await call(orgA(), ghost)).toMatchObject({ status: 404, code: 'sandbox_not_found' });
  } finally { await setRow(SA, 'running'); invalidateSbx(SA); }
});

dbTest('flag on: a refusal of another org\'s sandbox says nothing about its host address', async () => {
  flag({ [A]: true, [B]: true });
  // Org A's own request caches the host address of its sandbox.
  expect((await call(orgA(), SA, 'files', true)).timing).toMatch(/desc=route-(hit|miss)$/);
  const probe = await call(orgB(), SA, 'files', true);
  expect(probe).toMatchObject({ status: 404, code: 'sandbox_not_found' });
  expect(probe.timing).not.toContain('route-');
});

dbTest('flag on: the request arriving reads the row once; the next one in the second is a cache hit', async () => {
  flag({ [A]: true });
  const first = await call(orgA(), SA, 'files/stat', true);
  expect(first.status).toBe(400);
  expect(first.timing).toMatch(/row;dur=[\d.]+;desc=prefetch/);
  const second = await call(orgA(), SA, 'files', true);
  expect(second.status).toBe(400);
  expect(second.timing).toMatch(/row;dur=[\d.]+;desc=hit/);
  expect(second.timing).toMatch(/^mw;dur=[\d.]+, row;dur=[\d.]+;desc=hit, op;dur=[\d.]+;desc=route-(hit|miss)$/);
});

dbTest('flag on: routes outside /files keep their own reads, and no timing is sent unasked', async () => {
  flag({ [A]: true });
  const r = await call(orgA(), SA, 'files');
  expect(r.timing).toBeNull();
  // An SSH key POST without a body is refused after its guard; its guard is the fresh read.
  as = orgA();
  await setRow(SA, 'stopped');
  try {
    const ssh = await app.request(`/v1/sandboxes/${SA}/ssh-keys`, { method: 'POST', headers: { 'x-pt-timing': '1' } });
    expect(ssh.status).toBe(409);
    expect(ssh.headers.get('server-timing')).toContain('desc=db');
  } finally { await setRow(SA, 'running'); invalidateSbx(SA); }
});
