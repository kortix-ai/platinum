import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { makeHost, makeHostCommand } from './test/factories';
import { schedule } from './scheduler';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
const commandIds: string[] = [];
let policyV = 2_700_000;
let currentPolicyV = policyV;
const TEMPLATE_ID = 'tpl_materialize_locality_test';
const TEMPLATE_DIR = 'org_test__kortix-exact';

beforeAll(() => {
  if (DB_READY) pg = intPg(4);
});

afterAll(async () => {
  if (!pg) return;
  if (commandIds.length) await pg`DELETE FROM host_commands WHERE id = ANY(${commandIds})`;
  if (hostIds.length) await pg`DELETE FROM hosts WHERE id = ANY(${hostIds})`;
  await pg.end();
});

async function host(
  name: string,
  opts: {
    hasRootfs?: boolean;
    recentMaterializations?: Record<string, number | string>;
  } = {},
): Promise<string> {
  const id = await makeHost(pg!, { id: `host_materialize_${name}_${process.pid}`, state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts
               SET state = 'ready', proxy_reachable = true,
                   cpu_total = 1000000, cpu_allocated = 0,
                   ram_total_mb = 386303, ram_allocated_mb = 0,
                   disk_total_gb = 6000, disk_allocated_gb = 0,
                   gpu_total = 0, gpu_allocated = 0,
                   secret_policy_v = ${currentPolicyV}, last_heartbeat = NOW(),
                   metadata = ${pg!.json({
                     cpu_used_pct: 5,
                     mem_used_pct: 5,
                     load1: 1,
                     diskUsage: { fsTotalBytes: 7_450_000_000_000, fsAvailBytes: 4_000_000_000_000 },
                     templatePresence: {
                       templates: opts.hasRootfs ? [{ name: TEMPLATE_DIR, hasRootfs: true }] : [],
                     },
                     ...(opts.recentMaterializations
                       ? { recentMaterializations: opts.recentMaterializations }
                       : {}),
                   })}::jsonb
             WHERE id = ${id}`;
  return id;
}

async function command(
  hostId: string,
  templateId: string | null,
  status: string,
  finishedAt: Date | null = null,
  op = 'template.materialize',
): Promise<string> {
  const id = await makeHostCommand(pg!, { hostId, templateId }, {
    op,
    status,
    createdAt: new Date(),
    finishedAt,
  });
  commandIds.push(id);
  return id;
}

async function resetCapacity(): Promise<void> {
  await pg!`UPDATE hosts
               SET cpu_allocated = 0, ram_allocated_mb = 0,
                   disk_allocated_gb = 0, gpu_allocated = 0,
                   last_heartbeat = NOW()
             WHERE id = ANY(${hostIds})`;
}

async function place(): Promise<string | undefined> {
  const result = await schedule({
    // A unique large shape prevents unrelated ready fixtures from entering the
    // candidate set even when they advertise a higher secret policy version.
    cpu: 900_000,
    ramMb: 4096,
    diskGb: 20,
    gpus: 0,
    preferTemplateDir: TEMPLATE_DIR,
    preferTemplateId: TEMPLATE_ID,
    minSecretPolicyV: currentPolicyV,
  });
  return result?.hostId;
}

dbTest('recent exact materialization outranks a shallower remote host', async () => {
  currentPolicyV = ++policyV;
  const local = await host('local', {
    recentMaterializations: { [TEMPLATE_ID]: Date.now() },
  });
  await host('remote');
  // Locality must outrank queue depth. Without the bridge this command makes
  // the local host lose to the depth-zero remote host.
  await command(local, null, 'pending', null, 'sandbox.backup');

  expect(await place()).toBe(local);
});

dbTest('only recent successful exact materialization grants locality', async () => {
  currentPolicyV = ++policyV;
  const local = await host('cases_local', {
    recentMaterializations: { tpl_wrong: Date.now() },
  });
  const remote = await host('cases_remote');
  await command(local, null, 'pending', null, 'sandbox.backup');

  expect(await place()).toBe(remote);
  await resetCapacity();

  await pg!`UPDATE hosts
               SET metadata = jsonb_set(
                 metadata,
                 '{recentMaterializations}',
                 ${pg!.json({ [TEMPLATE_ID]: Date.now() - 61_000 })}::jsonb
               )
             WHERE id = ${local}`;
  expect(await place()).toBe(remote);
  await resetCapacity();

  await pg!`UPDATE hosts
               SET metadata = jsonb_set(
                 metadata,
                 '{recentMaterializations}',
                 ${pg!.json({ [TEMPLATE_ID]: 'not-a-number' })}::jsonb
               )
             WHERE id = ${local}`;
  expect(await place()).toBe(remote);
  await resetCapacity();

  await pg!`UPDATE hosts
               SET metadata = jsonb_set(
                 metadata,
                 '{recentMaterializations}',
                 ${pg!.json({ [TEMPLATE_ID]: Date.now() })}::jsonb
               )
             WHERE id = ${local}`;
  expect(await place()).toBe(local);
  await resetCapacity();

  await pg!`UPDATE hosts
               SET metadata = jsonb_set(
                 metadata - 'recentMaterializations',
                 '{templatePresence,templates}',
                 ${pg!.json([{ name: TEMPLATE_DIR, hasRootfs: true }])}::jsonb
               )
             WHERE id = ${local}`;
  expect(await place()).toBe(local);
});
