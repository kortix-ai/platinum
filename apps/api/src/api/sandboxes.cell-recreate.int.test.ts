// A STOPPED CELL BOOTS THE RUNNER TEMPLATE A NEW CELL WOULD GET, AND STAYS THE SAME CELL.
//
// A cell keeps the template it was created from for good: a stop is disk-only
// and a start boots that same disk again. So the celld it runs was fixed at
// create. Prod 2026-11-14: its one cell still ran stock celld 0.6.2 after the
// fork that gates celld's operator API (#3333) was pinned, and the only way
// onto it was a new sandbox: new id, new preview URLs, new tokens.
//
// POST /:id/recreate boots the cell fresh from the template POST /v1/sandboxes
// would give a new cell of its org: the org's own pt-celld ahead of the global
// one, even when the global one is newer. Same id, same Worker, same env. It goes where
// its Worker's live cells run, refuses anything that is not a stopped cell, and
// applies the template's minimum shape as create does.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { K, setConfig, loadConfig, cfgJson } from '../config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', OWN = '', HOME = '', FLEET = '', SPARE = '';
let OLD = '', NEW = '';
let CELL = '', SIBLING = '', JOINER = '', RUNNING = '', VM = '', SMALL = '';
let wasEnabled: unknown = false;
// The runner is chunked to S3, as every built template is: a host that does
// not have it fetches it from this manifest.
const MANIFEST = { key: 'templates/pt-celld/manifest-new.json', bucket: 'pt-int-templates', size: 2_147_483_648 };

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_cell_recreate' }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => e instanceof ZodError ? c.json({ error: 'invalid body', issues: e.issues }, 400) : c.json({ error: String(e) }, 500));
const recreate = (id: string) => app.request(`/v1/sandboxes/${id}/recreate`, { method: 'POST' });

const readyHost = (id: string, ramTotal: number) => pg!`
  UPDATE hosts SET cpu_total = 40, ram_total_mb = ${ramTotal}, disk_total_gb = 500,
         ram_allocated_mb = 0, cpu_allocated = 0, disk_allocated_gb = 0, last_heartbeat = now(),
         metadata = ${pg!.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true', runnerKinds: ['microvm', 'isolate'] })}
   WHERE id = ${id}`;

const cell = async (hostId: string, worker: string, state: string, tpl = OLD) => {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: tpl, hostId }, { state, runtime: 'cell' });
  await pg!`UPDATE sandboxes SET worker = ${worker}, ram_mb = 2048, cpu = 1, disk_gb = 2, internal_ip = NULL,
            stopped_at = CASE WHEN ${state} = 'running' THEN NULL ELSE now() END,
            env_vars = ${pg!.json({ CELLD_IDLE_EVICT_S: '120', SHOP_MODE: 'demo' })} WHERE id = ${id}`;
  return id;
};

const createCommand = async (id: string) =>
  (await pg!`SELECT host_id, payload FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.create'
              ORDER BY created_at DESC LIMIT 1`)[0] as { host_id: string; payload: any } | undefined;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  OWN = await makeOrg(pg);
  HOME = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  FLEET = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  SPARE = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  // SPARE is the roomiest: a free placement would prefer it, so landing
  // anywhere else is the placement rule at work, not luck.
  await readyHost(HOME, 16384);
  await readyHost(FLEET, 16384);
  await readyHost(SPARE, 65536);

  // OLD: the global runner every cell here was created from (stock celld). It
  // is the NEWER row: the org's own still wins, as it does for a create
  // (templateLookup.ts). One live global row per name is all the schema allows
  // (templates_global_name_live_idx), which is why a fixed runner reaches an
  // org through its own template first.
  OLD = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET name = 'pt-celld', org_id = NULL, rootfs_path = '/t/pt-celld/rootfs.ext4',
           default_ram_mb = 2048, created_at = now() WHERE id = ${OLD}`;
  // NEW: this org's own runner (the patched celld), older than the global.
  NEW = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET name = 'pt-celld', org_id = ${ORG}, rootfs_path = ${`/t/${ORG.toLowerCase()}__pt-celld/rootfs.ext4`},
           default_ram_mb = 2048, created_at = now() - interval '2 days',
           manifest_s3_key = ${MANIFEST.key}, manifest_s3_bucket = ${MANIFEST.bucket}, total_size_bytes = ${MANIFEST.size} WHERE id = ${NEW}`;

  CELL = await cell(HOME, 'demo', 'stopped');
  SIBLING = await cell(FLEET, 'shop', 'running');
  JOINER = await cell(HOME, 'shop', 'stopped');
  RUNNING = await cell(HOME, 'blog', 'running');
  SMALL = await cell(HOME, 'tiny', 'stopped');
  await pg`UPDATE sandboxes SET ram_mb = 1024 WHERE id = ${SMALL}`;
  VM = await makeSandbox(pg, { orgId: ORG, templateId: OLD, hostId: HOME }, { state: 'stopped', runtime: 'microvm' });

  await loadConfig();
  const [row] = await pg`SELECT value FROM app_config WHERE key = ${K.CELL_RUNTIME}`;
  wasEnabled = row?.value ?? false;
  await setConfig(K.CELL_RUNTIME, true, 'sandboxes.cell-recreate.int.test');
});

afterAll(async () => {
  if (!pg) return;
  await setConfig(K.CELL_RUNTIME, wasEnabled, 'sandboxes.cell-recreate.int.test');
  await pg`DELETE FROM host_commands WHERE host_id IN (${HOME}, ${FLEET}, ${SPARE})`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id IN (${OLD}, ${NEW})`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id IN (${HOME}, ${FLEET}, ${SPARE})`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await cleanupOrg(pg, OWN).catch(() => {});
  await pg.end();
});

dbTest('a stopped cell boots its org\'s current runner template under the same id, with its Worker and env', async () => {
  const res = await recreate(CELL);
  const body = await res.json() as any;
  expect(res.status, JSON.stringify(body)).toBeLessThan(300);
  expect(body.id).toBe(CELL);
  expect(body.template_id, 'the org\'s own pt-celld, ahead of the newer global one').toBe(NEW);
  expect(body.previous_template_id).toBe(OLD);

  const [row] = await pg!`SELECT state, host_id, prev_host_id, template_id, worker FROM sandboxes WHERE id = ${CELL}`;
  expect(row.state).toBe('provisioning');
  expect(row.template_id).toBe(NEW);
  expect(row.worker).toBe('demo');
  expect(row.host_id, 'no live sibling: back onto its own host, over its own disk').toBe(HOME);
  expect(row.prev_host_id).toBe(HOME);

  const cmd = await createCommand(CELL);
  expect(cmd?.host_id).toBe(HOME);
  expect(cmd?.payload?.sandboxId).toBe(CELL);
  expect(cmd?.payload?.templateId).toBe(NEW);
  expect(cmd?.payload?.rootfsPath).toBe(`/t/${ORG.toLowerCase()}__pt-celld/rootfs.ext4`);
  // The storage fence comes from these three; the host refuses a cell without a worker.
  expect(cmd?.payload?.runtime).toBe('cell');
  expect(cmd?.payload?.orgId).toBe(ORG);
  expect(cmd?.payload?.worker).toBe('demo');
  // Unlike the reconciler's recreate, the creator's env comes along.
  expect(cmd?.payload?.envVars).toEqual({ CELLD_IDLE_EVICT_S: '120', SHOP_MODE: 'demo' });
  // What the host needs to FETCH a runner it does not have. Without these the
  // boot failed "template rootfs ... missing on this host" (Dev 2026-11-15).
  expect(cmd?.payload?.manifestS3Key).toBe(MANIFEST.key);
  expect(cmd?.payload?.manifestS3Bucket).toBe(MANIFEST.bucket);
  expect(cmd?.payload?.totalSizeBytes).toBe(MANIFEST.size);

  const [audit] = await pg!`SELECT action, metadata FROM audit_events WHERE resource_id = ${CELL} AND action = 'sandbox.recreate'`;
  expect(audit?.metadata?.template_id).toBe(NEW);
  expect(audit?.metadata?.previous_template_id).toBe(OLD);
});

dbTest('a cell whose Worker has a live cell is recreated on that cell\'s host', async () => {
  const res = await recreate(JOINER);
  expect(res.status, JSON.stringify(await res.clone().json())).toBeLessThan(300);
  const [row] = await pg!`SELECT state, host_id FROM sandboxes WHERE id = ${JOINER}`;
  expect(row.state).toBe('provisioning');
  expect(row.host_id, 'with its fleet, not on its own last host or the roomiest one').toBe(FLEET);
  expect((await createCommand(JOINER))?.host_id).toBe(FLEET);
});

// A runner never chunked to S3 exists only on the host that built it. Create
// pins to that host; so must a recreate, or the boot fails "rootfs missing".
dbTest('a runner with no S3 manifest boots only on the host that built it', async () => {
  await pg!`UPDATE templates SET manifest_s3_key = NULL, manifest_s3_bucket = NULL, host_id = ${FLEET} WHERE id = ${NEW}`;
  try {
    // No live sibling: free placement would pick SPARE (roomiest) or its own HOME.
    const lone = await cell(HOME, 'pinned-lone', 'stopped');
    const res = await recreate(lone);
    expect(res.status, JSON.stringify(await res.clone().json())).toBeLessThan(300);
    const [row] = await pg!`SELECT host_id FROM sandboxes WHERE id = ${lone}`;
    expect(row.host_id, 'on the build host').toBe(FLEET);
    expect((await createCommand(lone))?.payload?.manifestS3Key).toBeUndefined();

    // Its Worker's live cells are elsewhere: refused, nothing written.
    await pg!`UPDATE templates SET host_id = ${SPARE} WHERE id = ${NEW}`;
    const joiner = await cell(HOME, 'shop', 'stopped');   // shop's live cell runs on FLEET
    const r2 = await recreate(joiner);
    const b2 = await r2.json() as any;
    expect(r2.status, JSON.stringify(b2)).toBe(409);
    expect(b2.code).toBe('runner_template_host_mismatch');
    expect(b2.template_host).toBe(SPARE);
    expect(b2.worker_host).toBe(FLEET);
    const [j] = await pg!`SELECT state, template_id FROM sandboxes WHERE id = ${joiner}`;
    expect(j.state).toBe('stopped');
    expect(j.template_id).toBe(OLD);
    expect(await createCommand(joiner)).toBeUndefined();
  } finally {
    await pg!`UPDATE templates SET manifest_s3_key = ${MANIFEST.key}, manifest_s3_bucket = ${MANIFEST.bucket}, host_id = NULL WHERE id = ${NEW}`;
  }
});

dbTest('a running cell is refused, and nothing is written', async () => {
  const res = await recreate(RUNNING);
  expect(res.status).toBe(409);
  expect((await res.json() as any).code).toBe('sandbox_not_stopped');
  const [row] = await pg!`SELECT state, template_id FROM sandboxes WHERE id = ${RUNNING}`;
  expect(row.state).toBe('running');
  expect(row.template_id).toBe(OLD);
  expect(await createCommand(RUNNING)).toBeUndefined();
});

// A recreate boots a stopped cell into the org's running pool, as /start does.
// A stopped cell holds no pool, so without the check create -> stop -> recreate
// grew an org past any limit (found by the 2026-11-15 abuse audit).
dbTest('a recreate past the org\'s resource pool is refused like /start, and nothing is written', async () => {
  const pooled = await cell(HOME, 'pooled', 'stopped');
  const cur = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...cur, [ORG]: { tier: 'enterprise', inflight: 1000, maxTotalCpu: 1 } }, 'sandboxes.cell-recreate.int.test');
  try {
    const res = await recreate(pooled);
    const body = await res.json() as any;
    expect(res.status, JSON.stringify(body)).toBe(429);
    expect(body.code).toBe('pool_exceeded');
    expect(body.resource).toBe('cpu');
    const [row] = await pg!`SELECT state, template_id FROM sandboxes WHERE id = ${pooled}`;
    expect(row.state).toBe('stopped');
    expect(row.template_id).toBe(OLD);
    expect(await createCommand(pooled)).toBeUndefined();
  } finally {
    await setConfig(K.ORG_OVERRIDES, cur, 'sandboxes.cell-recreate.int.test');
  }
});

dbTest('a microVM is refused: its disk is its data, not a cache', async () => {
  const res = await recreate(VM);
  expect(res.status).toBe(501);
  const body = await res.json() as any;
  expect(body.code).toBe('runtime_capability_unsupported');
  expect(body.capability).toBe('recreate');
  expect(await createCommand(VM)).toBeUndefined();
});

dbTest('a cell below the template\'s minimum is refused as create would refuse it', async () => {
  await pg!`UPDATE templates SET default_ram_mb = 2048 WHERE id = ${NEW}`;
  const res = await recreate(SMALL);
  expect(res.status).toBe(400);
  const body = await res.json() as any;
  expect(body.code).toBe('below_template_minimum');
  expect(body.field).toBe('ram_mb');
  expect(body.minimum).toBe(2048);
  const [row] = await pg!`SELECT state, template_id FROM sandboxes WHERE id = ${SMALL}`;
  expect(row.state).toBe('stopped');
  expect(row.template_id).toBe(OLD);
});

dbTest('no runner template to boot from is a refusal, not a guess', async () => {
  const before = process.env.PT_CELL_TEMPLATES;
  process.env.PT_CELL_TEMPLATES = 'pt-celld-that-does-not-exist';
  try {
    const res = await recreate(SMALL);
    expect(res.status).toBe(409);
    expect((await res.json() as any).code).toBe('cell_runner_template_missing');
  } finally {
    if (before === undefined) delete process.env.PT_CELL_TEMPLATES; else process.env.PT_CELL_TEMPLATES = before;
  }
});

dbTest('an org switched off from cells boots none, as create', async () => {
  await setConfig(K.CELL_RUNTIME, false, 'sandboxes.cell-recreate.int.test');
  try {
    const res = await recreate(SMALL);
    expect(res.status).toBe(501);
    expect((await res.json() as any).code).toBe('runtime_not_enabled');
  } finally {
    await setConfig(K.CELL_RUNTIME, true, 'sandboxes.cell-recreate.int.test');
  }
});

dbTest('another org\'s cell is not found', async () => {
  const theirs = await makeSandbox(pg!, { orgId: OWN, templateId: OLD, hostId: HOME }, { state: 'stopped', runtime: 'cell' });
  await pg!`UPDATE sandboxes SET worker = 'theirs' WHERE id = ${theirs}`;
  const res = await recreate(theirs);
  expect(res.status).toBe(404);
  const [row] = await pg!`SELECT state FROM sandboxes WHERE id = ${theirs}`;
  expect(row.state).toBe('stopped');
  await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${theirs}`.catch(() => {});
  await pg!`DELETE FROM sandboxes WHERE id = ${theirs}`.catch(() => {});
});
