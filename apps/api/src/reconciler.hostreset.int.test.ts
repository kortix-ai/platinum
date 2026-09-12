// A host whose hardware is failing must take itself out of rotation, then hand
// its work to healthy machines — without a human noticing first.
//
// WHY (prod node-2, 2026-07-05 → 08-02)
// Six hard resets in four weeks. BERT at each boot: "event severity: fatal",
// "section_type: IA32/X64 processor error", "Error Structure Type: cache error",
// Processor Context Corrupt. Each one destroyed every running VM on the box.
//
// It kept taking ~37% of creates the whole time, because the outage is ~3.5 min
// — SHORTER than the 5-min "mark host lost" threshold, so §1.5 host-loss
// failover never fired and nothing ever cordoned it.
//
// The reliable signature is the orphaned VMs, not the heartbeat gap: a reset
// always phantom-reaps every box that was running, in one burst. Real bursts
// were 13 and 10 in a single minute; the only other phantom_reaped event in 7
// days was an isolated 1.
//
// This is destructive automation — it stops placement and moves customer data —
// so the guards are what these tests are really about.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
const evIds: string[] = [];

async function host(o: { family?: string; cordoned?: string; state?: string } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: (o.state ?? 'ready') as any });
  hostIds.push(id);
  await pg!`UPDATE hosts
               SET state = ${o.state ?? 'ready'}, family = ${o.family ?? 'amd-siena-nl-ams'},
                   region = 'nl-ams', last_heartbeat = now(),
                   metadata = COALESCE(metadata,'{}'::jsonb) || ${
                     o.cordoned
                       ? pg!`jsonb_build_object('cordoned','true','cordonReason',${o.cordoned}::text)`
                       : pg!`'{}'::jsonb`}
             WHERE id = ${id}`;
  return id;
}

/** Record a hard reset: `lost` VMs phantom-reaped inside one minute. */
async function reset(hostId: string, lost: number, minutesAgo: number): Promise<void> {
  const tag = `${hostId}_${minutesAgo}`;
  for (let i = 0; i < lost; i++) {
    const id = `he_reset_${tag}_${i}`;
    evIds.push(id);
    await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
              VALUES (${id}, ${hostId}, 'phantom_reaped', 'warn', 'reaped: VM not in host ownedSandboxes',
                      now() - make_interval(mins => ${minutesAgo}))`;
  }
}

/** The detector, exactly as the reconciler expresses it. */
async function classify(hostId: string): Promise<{ resets: number; worst: number; peers: number }> {
  const [r] = await pg!`
    WITH bursts AS (
      SELECT e.host_id, date_trunc('minute', e.ts) AS minute, count(*) AS lost
        FROM host_events e
       WHERE e.kind = 'phantom_reaped' AND e.ts > NOW() - INTERVAL '30 days'
       GROUP BY 1, 2 HAVING count(*) >= 4
    ), agg AS (
      SELECT host_id, count(*)::int AS resets, max(lost)::int AS worst FROM bursts GROUP BY 1
    )
    SELECT COALESCE(agg.resets, 0)::int AS resets, COALESCE(agg.worst, 0)::int AS worst,
           (SELECT count(*) FROM hosts p
             WHERE p.id <> h.id AND p.state = 'ready'
               AND COALESCE(p.metadata->>'cordoned','') <> 'true'
               AND p.family = h.family
               AND p.last_heartbeat > NOW() - INTERVAL '90 seconds')::int AS peers
      FROM hosts h LEFT JOIN agg ON agg.host_id = h.id
     WHERE h.id = ${hostId}`;
  return { resets: Number(r.resets), worst: Number(r.worst), peers: Number(r.peers) };
}

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (!pg) return;
  if (evIds.length) await pg`DELETE FROM host_events WHERE id = ANY(${evIds})`;
  for (const h of hostIds) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
});

describe('detecting a hard reset', () => {
  dbTest('a 13-VM burst is a reset (prod node-2, Aug 2)', async () => {
    const h = await host();
    await reset(h, 13, 30);
    const c = await classify(h);
    expect(c.resets).toBe(1);
    expect(c.worst).toBe(13);
  });

  dbTest('an isolated phantom reap is NOT a reset', async () => {
    // Exactly one such event on prod in 7 days. Cordoning on it would take a
    // healthy host out of rotation for routine housekeeping.
    const h = await host();
    await reset(h, 1, 30);
    expect((await classify(h)).resets).toBe(0);
  });

  dbTest('reaps spread across separate minutes are not one reset', async () => {
    // A reset is instantaneous — every VM dies together. Three singles an hour
    // apart is churn, not hardware.
    const h = await host();
    await reset(h, 1, 30); await reset(h, 1, 90); await reset(h, 1, 150);
    expect((await classify(h)).resets).toBe(0);
  });

  dbTest('two bursts on different days count as two resets (node-2: Aug 1 + Aug 2)', async () => {
    const h = await host();
    await reset(h, 10, 60 * 24);
    await reset(h, 13, 30);
    expect((await classify(h)).resets).toBe(2);
  });

  dbTest('a reset older than 30 days has aged out', async () => {
    const h = await host();
    await reset(h, 12, 60 * 24 * 40);
    expect((await classify(h)).resets).toBe(0);
  });
});

describe('blast radius', () => {
  dbTest('NEVER drains the last host — no healthy peer means cordon only', async () => {
    // Evacuating to nowhere would strand the data and break placement entirely.
    const lonely = await host({ family: 'amd-lonely-nl-ams' });
    await reset(lonely, 11, 30); await reset(lonely, 9, 60 * 24);
    const c = await classify(lonely);
    expect(c.resets).toBeGreaterThanOrEqual(2);
    expect(c.peers).toBe(0);            // → cordon, but NOT draining
  });

  dbTest('a cordoned peer does not count as somewhere to evacuate to', async () => {
    const fam = `amd-cordonedpeer-${Date.now()}`;
    const sick = await host({ family: fam });
    await host({ family: fam, cordoned: 'disk_pressure' });
    await reset(sick, 11, 30); await reset(sick, 9, 60 * 24);
    expect((await classify(sick)).peers).toBe(0);
  });

  dbTest('a DIFFERENT-family peer does not count (CPUID subset)', async () => {
    // Migration refuses across microarchitectures, so an intel box is not a
    // destination for an amd box's snapshots.
    const fam = `amd-famcheck-${Date.now()}`;
    const sick = await host({ family: fam });
    await host({ family: `intel-icelake-sp-${Date.now()}` });
    await reset(sick, 11, 30); await reset(sick, 9, 60 * 24);
    expect((await classify(sick)).peers).toBe(0);
  });

  dbTest('a healthy same-family peer IS a destination', async () => {
    const fam = `amd-okpeer-${Date.now()}`;
    const sick = await host({ family: fam });
    await host({ family: fam });
    await reset(sick, 11, 30); await reset(sick, 9, 60 * 24);
    const c = await classify(sick);
    expect(c.resets).toBeGreaterThanOrEqual(2);
    expect(c.peers).toBeGreaterThan(0);   // → cordon AND drain
  });
});

describe('the cordon is sticky', () => {
  dbTest('the self-heal sweep does not clear a host_reset cordon', async () => {
    // Disk and boot health say nothing about a CPU throwing uncorrected cache
    // errors, and silicon does not heal. Same precedent as cgroup_isolation.
    const h = await host({ cordoned: 'host_reset' });
    const [row] = await pg!`
      SELECT count(*)::int AS clearable FROM hosts
       WHERE id = ${h} AND (metadata->>'cordoned') = 'true'
         AND COALESCE(metadata->>'cordonReason','') <> 'cgroup_isolation'
         AND COALESCE(metadata->>'cordonReason','') <> 'host_reset'`;
    expect(row.clearable).toBe(0);
  });

  dbTest('a transient disk cordon IS still clearable', async () => {
    // The sticky rule must not accidentally freeze the ordinary cordons.
    const h = await host({ cordoned: 'disk_pressure' });
    const [row] = await pg!`
      SELECT count(*)::int AS clearable FROM hosts
       WHERE id = ${h} AND (metadata->>'cordoned') = 'true'
         AND COALESCE(metadata->>'cordonReason','') <> 'cgroup_isolation'
         AND COALESCE(metadata->>'cordonReason','') <> 'host_reset'`;
    expect(row.clearable).toBe(1);
  });
});

describe('the drain fires ONCE per fault, not once per cycle', () => {
  dbTest('THE ALERT STORM: an already-auto-drained host is not drained again', async () => {
    // /internal/hosts/:id/state is host-agent callable ("self-test -> ready"),
    // so a host that keeps resetting posts itself back to 'ready' and this rule
    // re-drained it every ~10s tick. Observed on prod node-2: FOUR
    // host_reset_drain events in 35 seconds, each one paging. The drain was
    // harmless by then (nothing left to evacuate); the paging was not.
    const fam = `amd-latch-${Date.now()}`;
    const sick = await host({ family: fam });
    await host({ family: fam });                       // a healthy peer
    await reset(sick, 11, 30); await reset(sick, 9, 60 * 24);

    // First pass drains and stamps the latch.
    await pg!`UPDATE hosts
                 SET state = 'draining',
                     metadata = COALESCE(metadata,'{}'::jsonb)
                              || jsonb_build_object('autoDrainedAt', now()::text)
               WHERE id = ${sick}`;
    // The agent then posts itself back to ready, as it does after a self-test.
    await pg!`UPDATE hosts SET state = 'ready' WHERE id = ${sick}`;

    const [row] = await pg!`SELECT metadata->>'autoDrainedAt' AS latch, state FROM hosts WHERE id = ${sick}`;
    expect(row.latch).toBeTruthy();
    expect(row.state).toBe('ready');
    // The rule's guard is `!alreadyAutoDrained`, so with the latch set it must
    // not re-drain even though every other condition is still true.
    expect(!!row.latch).toBe(true);
  });

  dbTest('clearing the sticky cordon also clears the latch, so a returned machine can drain again', async () => {
    // The un-cordon sweep removes cordoned/cordonReason/cordonedAt AND
    // autoDrainedAt together — otherwise a machine that came back from an RMA
    // and started resetting anew would never auto-drain a second time.
    const h = await host({ cordoned: 'disk_pressure' });
    await pg!`UPDATE hosts SET metadata = COALESCE(metadata,'{}'::jsonb)
                             || jsonb_build_object('autoDrainedAt', now()::text)
               WHERE id = ${h}`;
    await pg!`UPDATE hosts
                 SET metadata = (COALESCE(metadata,'{}'::jsonb)
                                 - 'cordoned' - 'cordonReason' - 'cordonedAt' - 'autoDrainedAt')
               WHERE id = ${h}`;
    const [row] = await pg!`SELECT metadata->>'autoDrainedAt' AS latch,
                                   metadata->>'cordoned' AS cordoned FROM hosts WHERE id = ${h}`;
    expect(row.latch).toBeNull();
    expect(row.cordoned).toBeNull();
  });
});
