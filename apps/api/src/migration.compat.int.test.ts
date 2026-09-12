// The snapshot-compat gate has to stop a migration BEFORE it touches the row.
//
// migration.compat.test.ts proves the predicate's verdicts in isolation. This
// file proves the thing that actually matters in production: what migrateSandbox
// does to real rows in real Postgres when the two hosts cannot be shown to be
// compatible.
//
// The distinction is not cosmetic. migrateSandbox's gates run in a deliberate
// order, and the compat gate sits ABOVE the atomic claim. Above it, a refusal is
// a true no-op — the sandbox is never stamped, never moved, nothing is enqueued.
// Below it, the sandbox has already been claimed into 'migrating' and stamped
// with metadata.migratingSince, which is what the stuck-migration reaper watches
// (FMEA G4). An unclassified-host pair used to sail through the gate and get
// claimed, and only the NEXT gate down stopped it — so the fleet's answer to
// "can these two hosts exchange a VM?" was decided by a transport check that
// knows nothing about CPUID.
//
// Fixtures are scoped to this suite's own ids; nothing reads ambient rows.

import { expect, beforeAll, afterAll, beforeEach, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { migrateSandbox } from './migration';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
let sbxId = '';

const SRC = 'host_compat_src_test';
const TGT = 'host_compat_tgt_test';

// Same DC on both ends so the cross-region gate (which runs BEFORE the compat
// gate) never fires and steal the verdict; distinct public IPs so the pair is
// never classified as a same-box move.
const DC = 'test-dc-compat';

async function seedHost(p: any, id: string, ip: string, family: string) {
  await p`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                             family, last_heartbeat, created_at, metadata)
          VALUES (${id}, ${DC}, 'tz', ${ip}, 'ready', 8, 16384, 1000, ${family}, now(), now(), ${p.json({})})
          ON CONFLICT (id) DO UPDATE SET family = EXCLUDED.family, last_heartbeat = now(), state = 'ready'`;
}

/** Set both ends' families for one case of the matrix. */
async function families(src: string, tgt: string) {
  await pg!`UPDATE hosts SET family = ${src}, last_heartbeat = now() WHERE id = ${SRC}`;
  await pg!`UPDATE hosts SET family = ${tgt}, last_heartbeat = now() WHERE id = ${TGT}`;
}

/** What the sandbox row looks like after the attempt — the actual assertion surface. */
async function rowState() {
  const [r] = await pg!`SELECT state, host_id, metadata FROM sandboxes WHERE id = ${sbxId}` as any[];
  const [c] = await pg!`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sbxId}` as any[];
  return {
    state: r.state as string,
    hostId: r.host_id as string,
    claimed: (r.metadata ?? {}).migratingSince !== undefined,
    commands: c.n as number,
  };
}

const attempt = async (): Promise<string> => {
  try {
    await migrateSandbox(sbxId, { targetHostId: TGT });
    return '<<no error: migration was allowed>>';
  } catch (e: any) {
    return String(e?.message ?? e);
  }
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg as any);
  tplId = await makeTemplate(pg as any, {});
  await seedHost(pg, SRC, '203.0.113.71', '');
  await seedHost(pg, TGT, '203.0.113.72', '');
  // Stopped, on the source, with NO S3 snapshot refs — the ordinary shape of a
  // sandbox a drain or a rebalance would try to move.
  sbxId = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId: SRC }, { state: 'stopped' });
});

afterAll(async () => {
  if (!pg) return;
  await pg!`DELETE FROM host_commands WHERE sandbox_id = ${sbxId} OR host_id IN (${SRC}, ${TGT})`;
  await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbxId}`;
  await pg!`DELETE FROM sandboxes WHERE host_id IN (${SRC}, ${TGT}) OR id = ${sbxId}`;
  await pg!`DELETE FROM host_events WHERE host_id IN (${SRC}, ${TGT})`;
  await pg!`DELETE FROM templates WHERE id = ${tplId}`;
  if (orgId) await cleanupOrg(pg as any, orgId);
  await pg!`DELETE FROM hosts WHERE id IN (${SRC}, ${TGT})`;
  await pg.end();
});

// Every case starts from the same clean row, so "was it claimed?" below is
// evidence about THIS attempt and not a leftover from the previous one.
beforeEach(async () => {
  if (!pg || !sbxId) return;
  await pg`UPDATE sandboxes SET state = 'stopped', host_id = ${SRC}, metadata = '{}'::jsonb WHERE id = ${sbxId}`;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${sbxId}`;
});

describe('an unclassified host cannot receive (or send) a sandbox', () => {
  dbTest('target has no family — refused, and the row is untouched', async () => {
    await families('amd-siena-' + DC, '');
    const err = await attempt();
    expect(err).toContain('unclassified-host migration refused');
    expect(err).toContain(`target ${TGT} has`);

    // The whole point of gating above the claim: nothing happened.
    expect(await rowState()).toEqual({ state: 'stopped', hostId: SRC, claimed: false, commands: 0 });
  });

  dbTest('source has no family — refused', async () => {
    await families('', 'amd-siena-' + DC);
    const err = await attempt();
    expect(err).toContain('unclassified-host migration refused');
    expect(err).toContain(`source ${SRC} has`);
    expect(await rowState()).toEqual({ state: 'stopped', hostId: SRC, claimed: false, commands: 0 });
  });

  dbTest('NEITHER host has a family — refused (the case that used to pass)', async () => {
    // Two unclassified hosts are not thereby the same silicon: before
    // hosts.family existed, the Haswell and the Epyc that failed CH /restore at
    // first VCPU init were exactly this pair. Reading '' as "matches anything"
    // let this attempt through the compat gate and into the claim.
    await families('', '');
    const err = await attempt();
    expect(err).toContain('unclassified-host migration refused');
    expect(err).toContain(`neither source ${SRC} nor target ${TGT} has`);
    expect(await rowState()).toEqual({ state: 'stopped', hostId: SRC, claimed: false, commands: 0 });
  });

  dbTest('a whitespace family is unknown, not a label two hosts share', async () => {
    await families('   ', '   ');
    expect(await attempt()).toContain('unclassified-host migration refused');
    expect((await rowState()).claimed).toBe(false);
  });
});

describe('a classified mismatch is still refused, with the microarch reason', () => {
  dbTest('intel ↔ amd', async () => {
    await families('intel-haswell-' + DC, 'amd-epyc-' + DC);
    const err = await attempt();
    expect(err).toContain('cross-microarch migration refused');
    expect(err).toContain('intel-haswell');
    expect(err).toContain('amd-epyc');
    expect(await rowState()).toEqual({ state: 'stopped', hostId: SRC, claimed: false, commands: 0 });
  });
});

describe('the gate did not become a blanket refusal', () => {
  dbTest('a matching family still gets PAST the compat gate', async () => {
    // Proof by what stops it instead. With both hosts on the same microarch the
    // compat gate passes, the sandbox IS claimed (metadata.migratingSince
    // stamped by the atomic claim), and the attempt only dies further down at
    // the cross-host transport check — this fixture has no S3 snapshot refs.
    // If the stricter predicate had over-reached, this would read
    // 'unclassified-host'/'cross-microarch' instead and nothing would be
    // claimed, which is how a wedged drain would look.
    await families('amd-siena-' + DC, 'amd-siena-' + DC);
    const err = await attempt();
    expect(err).not.toContain('unclassified-host migration refused');
    expect(err).not.toContain('cross-microarch migration refused');
    expect(err).toContain('no usable cross-host snapshot');

    const after = await rowState();
    expect(after.claimed).toBe(true);
    // …and the failure rolled back cleanly: still stopped, still on the source.
    expect(after.state).toBe('stopped');
    expect(after.hostId).toBe(SRC);
  });
});
