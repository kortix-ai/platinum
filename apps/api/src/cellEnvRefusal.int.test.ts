import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';
import { K, setConfig, loadConfig } from './config';
import { egressMeter } from './db/egressMeter';

// A CELL'S ENV IS REFUSED WHERE ITS celld WOULD REFUSE IT — and only there.
//
// celld 0.5+ exits at startup with any CELLD_VAR_* set, so a create that
// carries one onto a 0.6.2 template would boot a cell that never serves. A
// v0.3.0 template reads the same name as env.X, and dev's kortix-pi-cell
// creates cells with ~33 of them; refusing there would break a working
// integration on the day the control plane deploys. The template's own pin
// (`V=vX.Y.Z` in its build spec) decides.
let pg: ReturnType<typeof postgres> | null = null;
let oldOrg = '', newOrg = '', oldTpl = '', newTpl = '', bigOrg = '', bigTpl = '';
let wasEnabled: unknown = false;
const appFor = (org: () => string) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', { orgId: org(), apiKeyId: null, role: 'org' }); await next(); });
  app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));
  app.route('/', sandboxesRoute);
  return app;
};
const oldApp = appFor(() => oldOrg), newApp = appFor(() => newOrg), bigApp = appFor(() => bigOrg);
const SPEC_PAD = 200_000;
const spec = (v: string) => ({ steps: [{ op: 'run', cmd: `set -eu; V=v${v}; SHA=x; curl -fsSL …; celld --version | grep -qx "celld ${v}"` }] });
const create = (app: Hono, envVars: Record<string, string>) => app.request('/', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: 'pt-celld', runtime: 'cell', worker: 'shop', envVars }),
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  oldOrg = await makeOrg(pg); newOrg = await makeOrg(pg);
  oldTpl = await makeTemplate(pg); newTpl = await makeTemplate(pg);
  await pg`UPDATE templates SET name = 'pt-celld', org_id = ${oldOrg}, build_spec = ${pg.json(spec('0.3.0'))} WHERE id = ${oldTpl}`;
  await pg`UPDATE templates SET name = 'pt-celld', org_id = ${newOrg}, build_spec = ${pg.json(spec('0.6.2'))} WHERE id = ${newTpl}`;
  bigOrg = await makeOrg(pg); bigTpl = await makeTemplate(pg);
  await pg`UPDATE templates SET name = 'pt-celld', org_id = ${bigOrg}, build_spec = ${pg.json({ ...spec('0.6.2'), pad: 'x'.repeat(SPEC_PAD) })} WHERE id = ${bigTpl}`;
  await loadConfig();
  const [row] = await pg`SELECT value FROM app_config WHERE key = ${K.CELL_RUNTIME}`;
  wasEnabled = row?.value ?? false;
  await setConfig(K.CELL_RUNTIME, true, 'cellEnvRefusal.int.test');
});
afterAll(async () => {
  if (!pg) return;
  await setConfig(K.CELL_RUNTIME, wasEnabled, 'cellEnvRefusal.int.test');
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id IN (${bigOrg}))`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${bigOrg}`;
  await pg`DELETE FROM templates WHERE id = ${bigTpl}`;
  await cleanupOrg(pg, bigOrg);
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id IN (${oldOrg}, ${newOrg}))`;
  await pg`DELETE FROM sandboxes WHERE org_id IN (${oldOrg}, ${newOrg})`;
  await pg`DELETE FROM templates WHERE id IN (${oldTpl}, ${newTpl})`;
  await cleanupOrg(pg, oldOrg); await cleanupOrg(pg, newOrg);
  await pg.end();
});

dbTest('a 0.6.2 template refuses CELLD_VAR_* and the removed names at create, naming what to do instead', async () => {
  const res = await create(newApp, { CELLD_VAR_KORTIX_SESSION_ID: 's1', CELLD_OUTPUT_GATE: '0', PLAIN: 'ok' });
  expect(res.status).toBe(400);
  const body = await res.json() as any;
  expect(body.code).toBe('runtime_env_removed');
  expect(body.keys).toEqual(['CELLD_OUTPUT_GATE', 'CELLD_VAR_KORTIX_SESSION_ID']);
  expect(body.instead.CELLD_VAR_KORTIX_SESSION_ID).toContain('env.KORTIX_SESSION_ID');
});

dbTest('a v0.3.0 template still takes CELLD_VAR_* — its celld reads them', async () => {
  const res = await create(oldApp, { CELLD_VAR_KORTIX_SESSION_ID: 's1' });
  const body = await res.json().catch(() => ({})) as any;
  // Whatever stops it further down (placement, quota) is not this rule — and it
  // got past every check that runs before this one, so the pass is not vacuous.
  expect(body.code).not.toBe('runtime_env_removed');
  for (const earlier of ['worker_required', 'runtime_not_enabled', 'runtime_manages_storage', 'runtime_template_mismatch']) {
    expect(body.code, JSON.stringify(body)).not.toBe(earlier);
  }
});

dbTest('a 0.6.2 template with no removed name is not refused by this rule', async () => {
  const res = await create(newApp, { PLAIN: 'ok' });
  const body = await res.json().catch(() => ({})) as any;
  expect(body.code).not.toBe('runtime_env_removed');
});

// A VULCAN runner template carries a 119 KB build spec, and every create that
// missed the 5 s template cache read all of it: 75 ms at p50 against 17-29 ms for
// a template with no spec (prod 2026-11-06). The order below matters: the plain
// create runs first, so this org's lookup is a real cache miss and goes to the
// database, and the refusal after it proves the spec is still read when needed.
dbTest('a create names no removed env: the template read does not carry the build spec, and a removed name still reads it', async () => {
  egressMeter.roll(1_000); // start a clean window
  const res = await create(bigApp, { PLAIN: 'ok' });
  const window = egressMeter.roll(1_000);
  const body = await res.json().catch(() => ({})) as any;
  for (const earlier of ['worker_required', 'runtime_not_enabled', 'runtime_manages_storage', 'runtime_template_mismatch', 'runtime_env_removed']) {
    expect(body.code, JSON.stringify(body)).not.toBe(earlier);
  }
  const tplReads = window.top.filter((s) => s.text.includes('"templates"'));
  expect(tplReads.length, 'the lookup missed the cache and reached the database').toBeGreaterThan(0);
  for (const s of tplReads) expect(s.bytes, s.text).toBeLessThan(SPEC_PAD / 2);

  const refused = await create(bigApp, { CELLD_VAR_X: '1' });
  expect(refused.status).toBe(400);
  expect((await refused.json() as any).code).toBe('runtime_env_removed');
});
