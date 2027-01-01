// The slow-boot cordon must separate a DEFECTIVE host from a BUSY one — and it
// must never withdraw the whole fleet from placement.
//
// WHY (prod, 30 days to 2026-08-13):
//
//   The predicate counted sandboxes sitting in starting/provisioning past 90s.
//   That is spawn QUEUE DEPTH, which the host's own gates manufacture by design,
//   so it rises with offered load rather than with host health — but the message
//   said "can't boot guests" and the action removed the host from every
//   placement path. The two diverged, measurably:
//
//     - 18 of the 21 slow_boot_cordon events had ZERO failed_start on that host
//       within ±15 min; the reconciler cleared them itself, median 3m51s.
//     - overnight 2026-08-13 a disk rebalance slowed boots and cordoned ALL
//       THREE hosts (03:02:23, 03:02:49, 03:04:24). Every one of the 90
//       sandbox.create commands picked up in 02:55–03:15 finished 'done'. The
//       three hosts had COMPLETED 11, 14 and 18 boots in the ten minutes before
//       each was told it could not boot guests.
//     - the CP's own cgroup OOM kill at 2026-08-09 02:58:19 was followed at
//       03:01:48 by two hosts cordoned in the same statement. The control
//       plane's death paged as a host fault.
//
//   Because the symptom is fleet-correlated, a load spike trips every host, and
//   a queue becomes a total placement outage.
//
//   2026-08-13 closed the other half of the same divergence: the ACTION was
//   right on ams-1 that afternoon, and the WORDS were still a diagnosis the CP
//   had no signal for. See the "names what it measured" block below.
//
// Real Postgres, own fixtures, drives the REAL cordonUnhealthyHosts().

import { expect, beforeAll, beforeEach, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { cordonUnhealthyHosts } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const mine: string[] = [];
const sbxIds: string[] = [];
/** The hosts belonging to the scenario currently running — see soloFleet(). */
let scenario: string[] = [];
beforeEach(() => { scenario = []; });

/** A ready host that heartbeated just now — the fixture every scenario starts from. */
async function readyHost(): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  mine.push(id);
  scenario.push(id);
  return id;
}

/**
 * A sandbox wedged in 'provisioning' on `hostId`, whose driving command this
 * host picked up `agoS` seconds ago. This is exactly what the detector counts.
 */
async function wedgedBoot(hostId: string, agoS = 120): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'provisioning' });
  sbxIds.push(id);
  await pg!`UPDATE sandboxes SET state = 'provisioning', internal_ip = NULL, deleted_at = NULL
             WHERE id = ${id}`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, picked_at)
            VALUES (${`cmd_wedge_${id}`}, ${hostId}, ${id}, 'sandbox.create', '{}'::jsonb, 'in_progress',
                    now() - ${`${agoS} seconds`}::interval, now() - ${`${agoS} seconds`}::interval)`;
  return id;
}

/**
 * `n` boots this host COMPLETED `finishedAgo` ago — proof it can boot guests.
 * One statement, not n: the 30-row fixture below was a round-trip per row and
 * tipped past bun's 5 s per-test timeout whenever the machine was busy.
 */
async function completedBoots(hostId: string, n: number, op = 'sandbox.create', finishedAgo = '2 minutes'): Promise<void> {
  await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at, picked_at, finished_at)
            SELECT ${`cmd_done_${hostId}_${op}_`} || g, ${hostId}, ${op}, '{}'::jsonb, 'done',
                   now() - interval '15 minutes', now() - interval '15 minutes',
                   now() - ${finishedAgo}::interval
              FROM generate_series(1, ${n}) g`;
}

/**
 * The slow-boot cordon event this host recorded. recordHostEvent is
 * fire-and-forget by design, so poll for it rather than assuming it has landed.
 */
async function cordonEvent(hostId: string): Promise<{ message: string; context: any }> {
  for (let i = 0; i < 40; i++) {
    const r = await pg!`SELECT message, context FROM host_events
                         WHERE host_id = ${hostId} AND kind = 'slow_boot_cordon'
                         ORDER BY ts DESC LIMIT 1`;
    if (r.length) return { message: r[0]!.message as string, context: r[0]!.context };
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error(`no slow_boot_cordon event recorded for ${hostId}`);
}

/** Publish a host-agent I/O-pressure reading (heartbeat → md.io_pressure_pct). */
async function reportsIOPressure(hostId: string, pct: number): Promise<void> {
  await pg!`UPDATE hosts SET metadata = COALESCE(metadata,'{}'::jsonb)
              || jsonb_build_object('io_pressure_pct', ${pct}::float) WHERE id = ${hostId}`;
}

async function cordonOf(hostId: string): Promise<string | null> {
  const r = await pg!`SELECT metadata->>'cordonReason' AS reason,
                             COALESCE(metadata->>'cordoned','') AS cordoned
                        FROM hosts WHERE id = ${hostId}`;
  return r[0]!.cordoned === 'true' ? (r[0]!.reason as string) : null;
}

/**
 * Run `fn` against a fleet consisting ONLY of this scenario's hosts.
 *
 * The guards under test are statements about the whole ready population, so any
 * other ready row — an earlier test's fixture, or a stray from another suite —
 * would silently hand these hosts a healthy peer and make a guard look like it
 * fired when it did not. Everything else is parked for the call and restored
 * exactly afterwards, on a dedicated test database.
 */
async function soloFleet<T>(fn: () => Promise<T>): Promise<T> {
  const foreign = await pg!`SELECT id FROM hosts
                             WHERE state = 'ready' AND id <> ALL(${pg!.array(scenario)})`;
  const ids = foreign.map((r: any) => r.id as string);
  if (ids.length) await pg!`UPDATE hosts SET state = 'draining' WHERE id = ANY(${pg!.array(ids)})`;
  try {
    return await fn();
  } finally {
    if (ids.length) await pg!`UPDATE hosts SET state = 'ready' WHERE id = ANY(${pg!.array(ids)})`;
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  // Set-based, not a statement per fixture row. Per-id loops took this teardown
  // past bun's 5 s hook timeout as the suite grew, and a teardown that times out
  // LEAVES READY HOSTS BEHIND — which then hand the next run's scenarios a
  // "healthy peer" and make the guards under test look like they fired when they
  // did not. Cleanup cost has to stay flat in the number of tests.
  if (sbxIds.length) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${pg.array(sbxIds)})`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${pg.array(sbxIds)})`;
    await pg`DELETE FROM sandboxes WHERE id = ANY(${pg.array(sbxIds)})`;
  }
  if (mine.length) {
    await pg`DELETE FROM host_events WHERE host_id = ANY(${pg.array(mine)})`;
    await pg`DELETE FROM host_commands WHERE host_id = ANY(${pg.array(mine)})`;
    await pg`DELETE FROM hosts WHERE id = ANY(${pg.array(mine)})`;
  }
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

describe('a boot with GPUs is not slow while its host pins the RAM', () => {
  dbTest('two 256 GB GPU boots cordon at 90 s plus a second per GiB, not at 90 s', async () => {
    const [host] = [await readyHost(), await readyHost()]; // the second is the healthy peer
    const boots = [await wedgedBoot(host!, 300), await wedgedBoot(host!, 300)];
    await pg!`UPDATE sandboxes SET gpus = 1, ram_mb = 262144 WHERE id = ANY(${pg!.array(boots)})`;
    await soloFleet(cordonUnhealthyHosts);
    expect(await cordonOf(host!)).toBeNull();
    // Not picked up yet: nothing is being pinned, and 90 s is 90 s.
    await pg!`UPDATE host_commands SET status = 'pending' WHERE sandbox_id = ANY(${pg!.array(boots)})`;
    await soloFleet(cordonUnhealthyHosts);
    expect(await cordonOf(host!)).toBe('slow_boot');
    await pg!`UPDATE hosts SET metadata = metadata - 'cordoned' - 'cordonReason' WHERE id = ${host!}`;
    await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now() - interval '360 seconds' WHERE sandbox_id = ANY(${pg!.array(boots)})`;
    await soloFleet(cordonUnhealthyHosts);
    expect(await cordonOf(host!)).toBe('slow_boot');
  });
});

describe('busy is not broken', () => {
  dbTest('the 2026-08-13 shape: a host completing boots is NOT cordoned for having a queue', async () => {
    // Host .125 that night: 3 wedged spawns behind a disk rebalance, and 18
    // boots COMPLETED in the preceding ten minutes. It was cordoned as "can't
    // boot guests" while demonstrably booting guests.
    const busy = await readyHost();
    const peer = await readyHost();
    await wedgedBoot(busy); await wedgedBoot(busy); await wedgedBoot(busy);
    await completedBoots(busy, 18);
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(busy), 'a host that booted 18 guests in 10 min can boot guests').toBeNull();
    expect(await cordonOf(peer)).toBeNull();
  });

  dbTest('ONE completed boot is enough to prove the queue is draining', async () => {
    // The bright line. Progress, not the amount of it, is what separates a
    // saturated host from a dead one.
    const busy = await readyHost();
    await readyHost();
    await wedgedBoot(busy); await wedgedBoot(busy);
    await completedBoots(busy, 1);
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(busy)).toBeNull();
  });

  dbTest('backups do NOT count as boot progress', async () => {
    // A host that cannot boot still happily runs sandbox.backup — 10077 of them
    // in 7 days on prod. Counting them would re-admit the false negative and
    // blind the detector to the 2026-07-21 storm.
    const sick = await readyHost();
    await readyHost();
    await wedgedBoot(sick); await wedgedBoot(sick);
    await completedBoots(sick, 30, 'sandbox.backup');
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(sick), 'backups prove liveness, not boot capability').toBe('slow_boot');
  });
});

describe('the real fault is still caught, just as fast', () => {
  dbTest('2 wedged boots and NOTHING completing cordons at 90s', async () => {
    // The 2026-07-21 archive-storm shape: boots slow, not failed, zero
    // failed_start. This must not get slower or rarer — a host that kept taking
    // work it could not serve is why this cordon exists at all.
    const sick = await readyHost();
    await readyHost();
    await wedgedBoot(sick, 95); await wedgedBoot(sick, 95);
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(sick), '95s past pickup with no completions is a defect').toBe('slow_boot');
  });

  dbTest('a boot that completed 9 minutes ago still counts as progress', async () => {
    // The knife-edge the 2026-08-13 message was built on. ams-1's last
    // completion was a restore_clone at 14:17:18 and it was cordoned at
    // 14:27:27 — NINE SECONDS outside the window. Where the boundary sits is
    // arbitrary; asserting a fault from which side of it a timestamp fell is
    // not. The window is 10 minutes, and everything inside it is progress.
    const busy = await readyHost();
    await readyHost();
    await wedgedBoot(busy); await wedgedBoot(busy);
    await completedBoots(busy, 1, 'sandbox.restore_clone', '9 minutes');
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(busy)).toBeNull();
  });

  dbTest('a boot picked up 85s ago is still within budget', async () => {
    const h = await readyHost();
    await readyHost();
    await wedgedBoot(h, 85); await wedgedBoot(h, 85);
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(h)).toBeNull();
  });

  dbTest('two sick hosts of three are both cordoned — only totality is suspicious', async () => {
    const a = await readyHost(), b = await readyHost();
    await readyHost();
    await wedgedBoot(a); await wedgedBoot(a);
    await wedgedBoot(b); await wedgedBoot(b);
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(a)).toBe('slow_boot');
    expect(await cordonOf(b)).toBe('slow_boot');
  });
});

describe('the fleet can never be cordoned out of existence', () => {
  dbTest('all three hosts symptomatic at once cordons NONE of them', async () => {
    // 2026-08-13 03:02–03:04, and the CP-OOM cascade of 2026-08-09 03:01:48.
    // A symptom every host shows simultaneously is evidence about the workload
    // or the control plane, not about any one machine.
    const hs = [await readyHost(), await readyHost(), await readyHost()];
    for (const h of hs) { await wedgedBoot(h); await wedgedBoot(h); }
    await soloFleet(() => cordonUnhealthyHosts());
    for (const h of hs) expect(await cordonOf(h), 'fleet-correlated ⇒ not a host defect').toBeNull();
  });

  dbTest('the LAST uncordoned host is never taken (the sequential drain)', async () => {
    // How the fleet actually reached zero: the cordon query skips already-
    // cordoned hosts, so each one it took vanished from its neighbours' view and
    // the fleet emptied one host per cycle over two minutes.
    const gone = [await readyHost(), await readyHost()];
    const last = await readyHost();
    for (const h of [...gone, last]) { await wedgedBoot(h); await wedgedBoot(h); }
    for (const h of gone) {
      await pg!`UPDATE hosts SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
                  'cordoned','true','cordonReason','slow_boot','cordonedAt', now()::text)
                 WHERE id = ${h}`;
    }
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(last), 'nowhere left to place ⇒ refuse').toBeNull();
  });

  dbTest('a host cordoned for DISK is not a fallback either', async () => {
    // A peer only helps if work can actually land on it, and every cordon —
    // whatever its reason — stops placement. This is the mixed-fault fleet:
    // one host already out on disk pressure, one booting slowly. Cordoning the
    // second leaves nowhere to place, so it must be refused even though the
    // disk-cordoned host is booting nothing and looks quiet.
    const sick = await readyHost();
    const diskOut = await readyHost();
    await pg!`UPDATE hosts SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
                'cordoned','true','cordonReason','disk_pressure','cordonedAt', now()::text)
               WHERE id = ${diskOut}`;
    await wedgedBoot(sick); await wedgedBoot(sick);
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(sick), 'a cordoned peer is not a placeable peer').toBeNull();
  });

  dbTest('a ONE-host fleet is never cordoned for slow boots', async () => {
    // Deliberately unlike isFleetWideBlackout, which does act on a lone host:
    // marking it lost still moves its sandboxes (they restore from backup),
    // whereas cordoning it moves nothing — it just turns slow boots into 503
    // "no capacity" and removes the only machine that could drain the queue.
    const only = await readyHost();
    await wedgedBoot(only); await wedgedBoot(only); await wedgedBoot(only);
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(only)).toBeNull();
  });

  dbTest('a peer that stopped heartbeating is not a fallback', async () => {
    // The peer has to be somewhere work can actually go.
    const sick = await readyHost();
    const stale = await readyHost();
    await pg!`UPDATE hosts SET last_heartbeat = now() - interval '10 minutes' WHERE id = ${stale}`;
    await wedgedBoot(sick); await wedgedBoot(sick);
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(sick)).toBeNull();
  });
});

// PROD ams-1, 2026-08-13 14:27:27 UTC. The cordon was right to fire — two peers
// were healthy, no customer outage — and what it SAID was false in every
// particular: "can't boot guests" on a host whose own boot test had passed at
// 14:16 in 897 ms, and whose four "wedged" boots all finished 'done' (602 s,
// 359 s, 823 s, 1068 s in host_commands). It was I/O-saturated: every wedged
// sandbox sat in D state inside `cp --reflink=always`, one backup clone took
// 735,196 ms, PSI some avg10 read 32.11 — while cpu_used_pct read 7.4%, because
// FICLONE moves no data and the cost is kernel metadata work.
//
// The message is the operator's whole view of the event. These tests hold it to
// what the query actually counted.
describe('the message names what it measured, and nothing else', () => {
  dbTest('it does NOT claim the host cannot boot guests', async () => {
    const sick = await readyHost();
    await readyHost();
    await wedgedBoot(sick); await wedgedBoot(sick);
    await soloFleet(() => cordonUnhealthyHosts());
    const { message } = await cordonEvent(sick);
    // The retired claim, in the forms a well-meaning rewrite would reach for.
    // The CP has NO signal for boot capability: 897 ms boots and 12-minute
    // clones are indistinguishable to every number in this query.
    for (const claim of [/can'?t boot/i, /cannot boot/i, /unable to boot/i, /won'?t boot/i, /dead|broken|faulty/i]) {
      expect(message, `unmeasured causal claim in: ${message}`).not.toMatch(claim);
    }
    // …and it still says the two things it counted, plus the escape hatch that
    // makes the cordon safe.
    expect(message).toContain('2 sandboxes wedged in starting/provisioning >90s');
    expect(message).toContain('0 boots completed here in 10 min');
    expect(message).toContain('1 healthy peer(s) still placeable');
  });

  dbTest('it quotes the I/O pressure the host reported', async () => {
    // The reason CAN now be named: the host-agent ships /proc/pressure/io.
    const sick = await readyHost();
    await readyHost();
    await reportsIOPressure(sick, 32.11);
    await wedgedBoot(sick); await wedgedBoot(sick);
    await soloFleet(() => cordonUnhealthyHosts());
    const { message, context } = await cordonEvent(sick);
    expect(message).toContain('host I/O pressure 32.11% (psi some avg10)');
    expect(context.ioPressurePct).toBe(32.11);
  });

  dbTest('an unreported I/O pressure says MISSING, never 0', async () => {
    // A host-agent that predates the metric reports nothing. Printing 0% would
    // read as "the disk was idle", which is the exact wrong conclusion on the
    // host this change exists for — and would send the operator hunting a
    // phantom boot fault again.
    const sick = await readyHost();
    await readyHost();
    await wedgedBoot(sick); await wedgedBoot(sick);
    await soloFleet(() => cordonUnhealthyHosts());
    const { message, context } = await cordonEvent(sick);
    expect(message).toContain('host I/O pressure not reported by this agent');
    expect(message).not.toContain('0%');
    expect(context.ioPressurePct).toBeNull();
  });

  dbTest('I/O pressure is REPORTED, not enforced: a quiet disk still cordons', async () => {
    // Deliberate. The metric is new, so it is absent on any host that hasn't
    // rolled; gating placement on it would make the verdict depend on rollout
    // order. The firing condition is exactly what it was — this fixture differs
    // from the one above ONLY by a 0.4% PSI reading and must behave identically.
    const sick = await readyHost();
    await readyHost();
    await reportsIOPressure(sick, 0.4);
    await wedgedBoot(sick); await wedgedBoot(sick);
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(sick)).toBe('slow_boot');
  });

  dbTest('a host at 99% I/O pressure that is still booting is NOT cordoned', async () => {
    // The other direction of the same rule. A saturated disk is not by itself a
    // cordon: this host is completing boots, which is the guard that stopped
    // the 2026-08-13 03:02 fleet-wide trip. Adding a PSI limb here would have
    // re-opened it — every host in a storm shows the same pressure.
    const busy = await readyHost();
    await readyHost();
    await reportsIOPressure(busy, 99);
    await wedgedBoot(busy); await wedgedBoot(busy);
    await completedBoots(busy, 1);
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(busy)).toBeNull();
  });
});

describe('the disk limb is untouched', () => {
  dbTest('disk > 90% still cordons with no peer and no boot activity at all', async () => {
    // >90% used is a direct local resource fact, not a proxy for one, and
    // hostHealthGate already refuses placement at the same number. Peer-gating
    // it would only delay a cordon the scheduler is enforcing anyway.
    const full = await readyHost();
    const total = 6_000_000_000_000;
    await pg!`UPDATE hosts SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
                'diskUsage', jsonb_build_object('fsTotalBytes', ${total}::bigint,
                                                'fsAvailBytes', ${Math.round(total * 0.05)}::bigint))
               WHERE id = ${full}`;
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(full)).toBe('disk_pressure');
  });

  dbTest('a busy host over the disk floor is cordoned for DISK, not mislabelled slow_boot', async () => {
    // The label has to name the limb that actually fired, or the operator is
    // sent after the wrong fault — the same message/measurement divergence this
    // change exists to remove.
    const full = await readyHost();
    await readyHost();
    const total = 6_000_000_000_000;
    await pg!`UPDATE hosts SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object(
                'diskUsage', jsonb_build_object('fsTotalBytes', ${total}::bigint,
                                                'fsAvailBytes', ${Math.round(total * 0.05)}::bigint))
               WHERE id = ${full}`;
    await wedgedBoot(full); await wedgedBoot(full);
    await completedBoots(full, 5);
    await soloFleet(() => cordonUnhealthyHosts());
    expect(await cordonOf(full)).toBe('disk_pressure');
  });
});
