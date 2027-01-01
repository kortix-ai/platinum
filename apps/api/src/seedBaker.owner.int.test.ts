// A warm bake is a builder VM the platform runs for a template's owner, outside
// that owner's bill: under BUILDER_ORG_ID, at the template's size, running the
// tenant's image and capture command for up to 30 minutes per condition. The
// baker asked nothing about the owner, so an org with no credit got builders
// for free, and one org's stateful templates (derive allows 200) could hold all
// four shared builder slots. What it now asks:
//
//   - credit: an owner the credit gate refuses new compute gets no builder; the
//     bake waits, and runs once the org has credit again;
//   - one builder at a time per owner org, except internal orgs;
//   - plan: a builder bigger than the owner's plan (cpu or memory) is not baked.
//     PATCH and the build routes take 16 vCPU / 32 GiB defaults whatever the
//     plan, and a builder runs at the template's size off the owner's bill.
//
// Driven through captureStatefulTemplate, the entry point a rebuild's
// re-capture and an admin capture use, against real Postgres. The maintain
// loop, which is not exported, applies the same two checks; its shape is pinned
// at the end. The "host" here is the test: it fails each builder's boot and
// completes the cleanup delete, so a capture that boots a builder returns
// promptly instead of waiting for a VM.
//
// Run:
//   DATABASE_URL=... bun test src/seedBaker.owner.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeCreditAccount, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig } from './config';
import { BUILDER_ORG_ID, captureStatefulTemplate, ensurePoolOrg, __resetBakeOwnersForTests } from './seedBaker';

const ACTOR = 'seedBaker.owner.int';
const CFG_KEYS = [K.BILLING_ENFORCED, K.ENFORCE_ORG_ALLOWLIST];
let pg: ReturnType<typeof postgres> | null = null;
let snapshot: any[] = [];
let BROKE = '', PAYING = '', INTERNAL = '', HOST = '';
const templateIds: string[] = [];
let fakeHost: ReturnType<typeof setInterval> | undefined;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);   // empty list = every org enforced
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  await loadConfig();
  await ensurePoolOrg();
  BROKE = await makeOrg(pg);
  await makeCreditAccount(pg, BROKE, 0);
  PAYING = await makeOrg(pg);
  await makeCreditAccount(pg, PAYING, 100_000_000);
  INTERNAL = await makeOrg(pg, { internal: true });
  await makeCreditAccount(pg, INTERNAL, 0);              // internal: never refused for credit
  HOST = await makeHost(pg, { id: `host_bakeowner_${process.pid}_${Date.now().toString(36)}`, state: 'ready' });
  await pg`UPDATE hosts
              SET state = 'ready', proxy_reachable = true,
                  cpu_total = 1000000, cpu_allocated = 0, ram_total_mb = 386303, ram_allocated_mb = 0,
                  disk_total_gb = 6000, disk_allocated_gb = 0, gpu_total = 0, gpu_allocated = 0,
                  last_heartbeat = NOW(),
                  metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 5, load1: 1,
                    diskUsage: { fsTotalBytes: 7_450_000_000_000, fsAvailBytes: 4_000_000_000_000 } })}::jsonb
            WHERE id = ${HOST}`;
  // The fake host completes every cleanup delete the baker sends it.
  fakeHost = setInterval(() => {
    void pg!`UPDATE host_commands SET status = 'done', finished_at = now()
              WHERE host_id = ${HOST} AND op = 'sandbox.delete' AND status IN ('pending', 'in_progress')`.catch(() => {});
  }, 50);
  __resetBakeOwnersForTests();
});

afterAll(async () => {
  if (!pg) return;
  if (fakeHost) clearInterval(fakeHost);
  if (templateIds.length) await pg`DELETE FROM sandboxes WHERE template_id = ANY(${templateIds})`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
  if (templateIds.length) await pg`DELETE FROM templates WHERE id = ANY(${templateIds})`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  for (const org of [BROKE, PAYING, INTERNAL]) await cleanupOrg(pg, org);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

/** A ready stateful template owned by `orgId`, at a size every plan allows. */
async function seed(orgId: string): Promise<string> {
  const id = await makeTemplate(pg!, { state: 'ready' });
  templateIds.push(id);
  await pg!`UPDATE templates SET org_id = ${orgId}, capture = 'stateful' WHERE id = ${id}`;
  return id;
}
const builders = async (tpl: string) => Number((await pg!`
  SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${BUILDER_ORG_ID} AND template_id = ${tpl}`)[0].n);
/** The fake host: the builder never boots, so the bake fails fast and cleans up. */
const failBuilders = (tpl: string) => pg!`
  UPDATE sandboxes SET state = 'failed-start', error_message = 'test: no host agent'
   WHERE org_id = ${BUILDER_ORG_ID} AND template_id = ${tpl} AND deleted_at IS NULL`;
async function until(what: () => Promise<boolean>, ms = 5_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (await what()) return true;
  return what();
}

// Other suites share this database and some park every host (state 'lost');
// placement on HOST must not depend on when they ran.
const hostReady = () => pg!`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${HOST}`;

/** Run a capture to its end. `booted`: whether it put a builder VM on the host. */
async function capture(tpl: string): Promise<{ booted: boolean; ok: boolean }> {
  await hostReady();
  let done = false;
  const run = captureStatefulTemplate(tpl, HOST).finally(() => { done = true; });
  const booted = await until(async () => done || (await builders(tpl)) > 0, 3_000) && (await builders(tpl)) > 0;
  if (booted) await failBuilders(tpl);
  return { booted, ok: await run };
}

dbTest('an owner with no credit gets no builder', async () => {
  __resetBakeOwnersForTests();
  const tpl = await seed(BROKE);
  expect(await capture(tpl)).toEqual({ booted: false, ok: false });
});

dbTest('the bake is deferred, not failed: it runs once the owner has credit', async () => {
  __resetBakeOwnersForTests();
  const tpl = await seed(BROKE);
  expect((await capture(tpl)).booted).toBe(false);
  // Nothing about the template changed while it waited: still a stateful seed.
  const [t] = await pg!`SELECT capture, state FROM templates WHERE id = ${tpl}`;
  expect([t.capture, t.state]).toEqual(['stateful', 'ready']);
  await pg!`UPDATE credit_accounts SET balance_micros = 100000000 WHERE org_id = ${BROKE}`;
  __resetBakeOwnersForTests();                           // the 30 s owner cache, skipped
  try {
    expect((await capture(tpl)).booted).toBe(true);
  } finally {
    await pg!`UPDATE credit_accounts SET balance_micros = 0 WHERE org_id = ${BROKE}`;
    __resetBakeOwnersForTests();
  }
});

dbTest('an org has one builder at a time; an internal org is not capped and not held for credit', async () => {
  __resetBakeOwnersForTests();
  const [a, b, internal] = [await seed(PAYING), await seed(PAYING), await seed(INTERNAL)];
  // A's builder is up and has not finished.
  await hostReady();
  const first = captureStatefulTemplate(a, HOST);
  expect(await until(async () => (await builders(a)) > 0)).toBe(true);
  try {
    expect(await capture(b)).toEqual({ booted: false, ok: false });   // PAYING already has its builder
    expect((await capture(internal)).booted).toBe(true);             // $0 and a builder of its own
  } finally {
    await failBuilders(a);
    expect(await first).toBe(false);
  }
  // A's builder is gone, so B gets one.
  expect((await capture(b)).booted).toBe(true);
});

// The maintain loop (not exported) fans every stateful template out to every
// host. It must ask the same two questions, and ask them before it takes a
// shared builder slot, or a held org still queues in front of everyone else.
dbTest('the maintain loop checks the owner before any builder', async () => {
  const src = readFileSync(join(import.meta.dir, 'seedBaker.ts'), 'utf8');
  const loop = src.slice(src.indexOf('const maintainCfg = async'), src.indexOf('// Garbage-collect pool failed-start leftovers'));
  const at = (s: string) => { const i = loop.indexOf(s); expect(i, s).toBeGreaterThan(0); return i; };
  expect(at('bakeHeld(cfg, owner)')).toBeLessThan(at('bakeHostIdsFor(cfg, poolOfHost)'));
  expect(at('takeOrgBuilder(cfg.ownerOrgId')).toBeLessThan(at('await acquireBuilderSlot()'));
  expect(at('if (!releaseOrg) return;')).toBeLessThan(at('await acquireBuilderSlot()'));
});

dbTest('a builder bigger than the owner\'s plan is not baked; an internal org\'s is', async () => {
  __resetBakeOwnersForTests();
  const big = await seed(PAYING);
  await pg!`UPDATE templates SET default_cpu = 16, default_ram_mb = 32768 WHERE id = ${big}`;
  expect(await capture(big)).toEqual({ booted: false, ok: false });
  // Back within the plan (the default caps: 2 vCPU, 2 GiB) it bakes.
  await pg!`UPDATE templates SET default_cpu = 1, default_ram_mb = 1024 WHERE id = ${big}`;
  expect((await capture(big)).booted).toBe(true);
  const internalBig = await seed(INTERNAL);
  await pg!`UPDATE templates SET default_cpu = 16, default_ram_mb = 32768 WHERE id = ${internalBig}`;
  expect((await capture(internalBig)).booted).toBe(true);
});
