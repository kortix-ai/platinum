// HOST POOLS vs the BACKGROUND producers of work (src/hostPools.ts).
//
// PR #1551 fenced sandbox placement: a create that names no pool never lands
// on a dedicated host. Three producers that pick hosts on their own did not
// ask: template builds (pickHealthyBuildHost), the seed baker (one builder VM
// per stateful template per ready host) and the template prewarm (a rootfs
// assembly per hot template per ready host).
//
// PROD 2026-10-15, the first hour of the 'fast' host (granted to one org):
//   - 15 seed-baker builders for Kortix's stateful templates, all failed-start
//     ("in-VM agent didn't respond across 4 boot attempts"), one slow_boot
//     cordon of the host;
//   - Kortix template builds ran there, were ratified with the host's guest
//     kernel (6.8.0-100, the general fleet boots 6.8.0-88), and then every
//     sandbox from them failed on the general fleet;
//   - a dozen-plus other tenants' rootfs images assembled there.
//
// Real Postgres, the real exported functions, no SQL replicas. Every other
// ready host in the database is parked for the duration (and restored), so
// "the pick" below can only be one of this file's hosts.

import { expect, beforeAll, afterAll, beforeEach, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeOrg, cleanupOrg } from './test/factories';
import { myDatacenters } from './regions';
import { pickHealthyBuildHost } from './api/templates';
import { prewarmTemplates, requestTemplateMaterialization } from './templatePrewarm';
import { bakeHostIdsFor, bakePoolsFor, captureStatefulTemplate } from './seedBaker';
import { cfgJson, K, setConfig } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const SUFFIX = `${process.pid}_${Date.now()}`;
const FAST = `fast-${process.pid}`;
const REGION = myDatacenters()?.[0] ?? 'test-dc';

let GRANTED = '', OTHER = '';
let GENERAL_HOST = '', FAST_HOST = '';
const TPL = `tpl_pfb_${SUFFIX}`;
const TPL_NAME = `pfb-${SUFFIX}`;
let parked: string[] = [];
let prevOverrides: unknown;

const presence = (dirs: string[] = []) => ({
  s3Configured: true,
  cpu_used_pct: 5, load1: 1,
  diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 },
  templatePresence: { templates: dirs.map((name) => ({ name, hasRootfs: true })) },
});

async function readyHost(pool: string, hbAgoSec = 0): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', region: REGION });
  await pg!`UPDATE hosts
               SET state = 'ready', pool = ${pool},
                   cpu_total = 64, cpu_allocated = 0,
                   ram_total_mb = 65536, ram_allocated_mb = 0,
                   disk_total_gb = 2000, disk_allocated_gb = 0,
                   proxy_reachable = true, family = '',
                   last_heartbeat = now() - ${`${hbAgoSec} seconds`}::interval,
                   metadata = ${pg!.json(presence())}::jsonb
             WHERE id = ${id}`;
  return id;
}

const dirOf = (orgId: string | null, name: string) => (orgId ? `${orgId.toLowerCase()}__${name}` : name);
const commandsOn = (hostId: string) => pg!`
  SELECT id FROM host_commands
   WHERE host_id = ${hostId} AND op = 'template.materialize' AND payload->>'templateId' = ${TPL}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  parked = ((await pg`UPDATE hosts SET state = 'lost' WHERE state = 'ready' RETURNING id`) as any[]).map((r) => r.id);
  GRANTED = await makeOrg(pg);
  OTHER = await makeOrg(pg);
  // The fast host has the FRESHER heartbeat, which is what made it the
  // build pick on prod.
  GENERAL_HOST = await readyHost('general', 20);
  FAST_HOST = await readyHost(FAST, 0);
  await pg`
    INSERT INTO templates (id, org_id, name, version, kernel_path, rootfs_path, default_cpu,
                           default_ram_mb, default_disk_gb, state, manifest_s3_key,
                           manifest_s3_bucket, total_size_bytes, capture, created_at)
    VALUES (${TPL}, ${OTHER}, ${TPL_NAME}, 'v1', '/x/vmlinux',
            ${`/var/platinum/data/templates/${dirOf(OTHER, TPL_NAME)}/rootfs.ext4`}, 1, 512, 2, 'ready',
            ${`templates/${TPL}/manifest.json`}, 'test-bucket', 1, 'stateful', now())`;
  prevOverrides = cfgJson<unknown>(K.ORG_OVERRIDES);
  const base = (prevOverrides && typeof prevOverrides === 'object') ? prevOverrides as Record<string, unknown> : {};
  await setConfig(K.ORG_OVERRIDES, { ...base, [GRANTED]: { pools: [FAST] } }, 'test');
});

afterAll(async () => {
  if (!pg) return;
  if (prevOverrides !== undefined) await setConfig(K.ORG_OVERRIDES, prevOverrides ?? {}, 'test').catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id IN (${GENERAL_HOST}, ${FAST_HOST}) OR payload->>'templateId' = ${TPL}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE template_id = ${TPL})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE template_id = ${TPL}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id IN (${GENERAL_HOST}, ${FAST_HOST})`;
  for (const o of [GRANTED, OTHER]) await cleanupOrg(pg, o).catch(() => {});
  if (parked.length) await pg`UPDATE hosts SET state = 'ready' WHERE id = ANY(${parked})`;
  await pg.end();
});

describe('template builds', () => {
  beforeEach(async () => {
    if (!pg) return;
    await pg`UPDATE hosts SET state = 'ready', last_heartbeat = now() - interval '20 seconds' WHERE id = ${GENERAL_HOST}`;
    await pg`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${FAST_HOST}`;
  });

  dbTest('THE PROD CASE: a build goes to the general host, not the fresher dedicated one', async () => {
    const h = await pickHealthyBuildHost(null);
    expect(h?.id).toBe(GENERAL_HOST);
  });

  dbTest('with no general host left, a build is refused rather than put on a dedicated host', async () => {
    await pg!`UPDATE hosts SET state = 'lost' WHERE id = ${GENERAL_HOST}`;
    expect(await pickHealthyBuildHost(null)).toBeNull();
  });

  dbTest('the two-tier liveness still applies inside general', async () => {
    await pg!`UPDATE hosts SET last_heartbeat = now() - interval '200 seconds' WHERE id = ${GENERAL_HOST}`;
    const h = await pickHealthyBuildHost(null);
    expect(h?.id).toBe(GENERAL_HOST);
  });
});

describe('seed baker', () => {
  const candidates = () => [{ id: GENERAL_HOST, pool: 'general' }, { id: FAST_HOST, pool: FAST }];

  dbTest('a template whose owner has no grant bakes on general hosts only', async () => {
    expect(await bakeHostIdsFor({ template: TPL_NAME, templateId: TPL }, candidates())).toEqual([GENERAL_HOST]);
  });

  dbTest('a template whose owner is granted the pool bakes there too', async () => {
    await pg!`UPDATE templates SET org_id = ${GRANTED} WHERE id = ${TPL}`;
    try {
      expect(await bakeHostIdsFor({ template: TPL_NAME, templateId: TPL }, candidates())).toEqual([GENERAL_HOST, FAST_HOST]);
      // A pool config (no templateId) never resolves an org's template by its name.
      expect(await bakeHostIdsFor({ template: TPL_NAME }, candidates())).toEqual([GENERAL_HOST]);
    } finally {
      await pg!`UPDATE templates SET org_id = ${OTHER} WHERE id = ${TPL}`;
    }
  });

  dbTest('a global template (no owner) and an unknown name bake on general only', async () => {
    expect(await bakeHostIdsFor({ template: `no-such-${SUFFIX}` }, candidates())).toEqual([GENERAL_HOST]);
    expect(bakePoolsFor(null)).toEqual(['general']);
    expect(bakePoolsFor(GRANTED)).toEqual(['general', FAST]);
  });

  dbTest('a capture NAMING the dedicated host is refused, and no builder row is written', async () => {
    const ok = await captureStatefulTemplate(TPL, FAST_HOST);
    expect(ok).toBe(false);
    const rows = await pg!`SELECT id FROM sandboxes WHERE template_id = ${TPL} AND host_id = ${FAST_HOST}`;
    expect(rows).toHaveLength(0);
    const [h] = await pg!`SELECT cpu_allocated, ram_allocated_mb FROM hosts WHERE id = ${FAST_HOST}`;
    expect(Number(h.cpu_allocated)).toBe(0);
    expect(Number(h.ram_allocated_mb)).toBe(0);
  });
});

describe('template prewarm', () => {
  beforeEach(async () => {
    if (!pg) return;
    await pg`DELETE FROM host_commands WHERE payload->>'templateId' = ${TPL}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE template_id = ${TPL})`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE template_id = ${TPL}`;
    await pg`UPDATE hosts SET state = 'ready', last_heartbeat = now(), metadata = ${pg.json(presence())}::jsonb
              WHERE id IN (${GENERAL_HOST}, ${FAST_HOST})`;
    // Hot: spawned recently, on the general host (placed_pool = 'general').
    await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at)
             VALUES (${`sbx_pfb_g_${SUFFIX}`}, ${OTHER}, ${TPL}, ${GENERAL_HOST}, 'stopped', 1, 512, 2, now())`;
  });

  dbTest('the recurring pass does not warm a general-only template on a dedicated host', async () => {
    // The general host already holds it, so the dedicated one is the only gap.
    await pg!`UPDATE hosts SET metadata = ${pg!.json(presence([dirOf(OTHER, TPL_NAME)]))}::jsonb WHERE id = ${GENERAL_HOST}`;
    await prewarmTemplates();
    expect(await commandsOn(FAST_HOST)).toHaveLength(0);
  });

  dbTest('it does warm a template that its own pool spawned', async () => {
    await pg!`UPDATE hosts SET metadata = ${pg!.json(presence([dirOf(OTHER, TPL_NAME)]))}::jsonb WHERE id = ${GENERAL_HOST}`;
    await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at)
              VALUES (${`sbx_pfb_f_${SUFFIX}`}, ${GRANTED}, ${TPL}, ${FAST_HOST}, 'stopped', 1, 512, 2, now())`;
    const [s] = await pg!`SELECT placed_pool FROM sandboxes WHERE id = ${`sbx_pfb_f_${SUFFIX}`}`;
    expect(s.placed_pool).toBe(FAST);
    await prewarmTemplates();
    expect(await commandsOn(FAST_HOST)).toHaveLength(1);
  });

  dbTest('general hosts are warmed as before', async () => {
    await pg!`UPDATE hosts SET metadata = ${pg!.json(presence([dirOf(OTHER, TPL_NAME)]))}::jsonb WHERE id = ${FAST_HOST}`;
    await prewarmTemplates();
    expect(await commandsOn(GENERAL_HOST)).toHaveLength(1);
  });

  dbTest('on-demand materialize never picks the dedicated host, and never calls it ready', async () => {
    // Only the dedicated host holds the rootfs, and it is the only one with room.
    await pg!`UPDATE hosts SET metadata = ${pg!.json(presence([dirOf(OTHER, TPL_NAME)]))}::jsonb WHERE id = ${FAST_HOST}`;
    await pg!`UPDATE hosts SET state = 'lost' WHERE id = ${GENERAL_HOST}`;
    const r = await requestTemplateMaterialization(TPL, { cpu: 1, ramMb: 512, diskGb: 2 }, async () => ({ status: 'done' }) as any);
    expect(r.status).toBe('unavailable');
    expect(await commandsOn(FAST_HOST)).toHaveLength(0);

    await pg!`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${GENERAL_HOST}`;
    const r2 = await requestTemplateMaterialization(TPL, { cpu: 1, ramMb: 512, diskGb: 2 }, async () => ({ status: 'done' }) as any);
    expect(r2.hostId).toBe(GENERAL_HOST);
  });
});
