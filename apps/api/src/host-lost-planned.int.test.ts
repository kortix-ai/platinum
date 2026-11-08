// A host that goes silent AFTER an operator quarantined it is not an incident.
//
// Quarantine means "out of service, a human must re-enable me" — it is exactly
// what you set before handing a machine to the datacentre for a rescue boot, a
// reseat or an RMA. The reconciler still marks it 'lost' (accurate, and the
// scheduler must skip it either way), but paging for silence you just arranged
// is the noise that trains people to ignore the channel — and this channel
// carries real host failures.
//
// Written while taking node-2 out of service for a Scaleway rescue boot after 8
// unplanned reboots, each preceded by an UNCORRECTED machine-check with
// Processor Context Corrupt set.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';

let pg: ReturnType<typeof postgres> | null = null;
const H_PLANNED = 'host_lostplanned_test';
const H_CRASH   = 'host_lostcrash_test';
const H_GONE    = 'host_lostgone_test';

// Verbatim from reconciler §0. The self-join is what exposes the PRE-update
// state, which is the whole mechanism under test.
const markLost = (p: any) => p`
  UPDATE hosts h SET state = 'lost'
    FROM hosts prev
   WHERE prev.id = h.id
     AND h.state NOT IN ('lost', 'gone')
     AND (h.last_heartbeat IS NULL OR h.last_heartbeat < NOW() - INTERVAL '5 minutes')
     AND h.id IN (${H_PLANNED}, ${H_CRASH}, ${H_GONE})
   RETURNING h.id, prev.state AS prev_state`;

async function seed(id: string, state: string) {
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, metadata)
            VALUES (${id}, 'test-dc', 'tz', '203.0.113.80', ${state}, 8, 16384, 1000, now() - interval '30 minutes', now(), '{"volChunkV":3}'::jsonb)
            ON CONFLICT (id) DO UPDATE SET state = ${state}, last_heartbeat = now() - interval '30 minutes'`;
}

beforeAll(async () => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id IN (${H_PLANNED}, ${H_CRASH}, ${H_GONE})`;
  await pg`DELETE FROM hosts WHERE id IN (${H_PLANNED}, ${H_CRASH}, ${H_GONE})`;
  await pg.end();
});

describe('planned vs unplanned silence', () => {
  dbTest('the UPDATE reports the state the host had BEFORE it was marked lost', async () => {
    // Everything rests on this: without the pre-update value there is no way to
    // distinguish "we took it out of service" from "it fell over".
    await seed(H_PLANNED, 'quarantined');
    await seed(H_CRASH, 'ready');
    const rows = await markLost(pg!);
    const by = Object.fromEntries(rows.map((r: any) => [r.id, r.prev_state]));
    expect(by[H_PLANNED]).toBe('quarantined');
    expect(by[H_CRASH]).toBe('ready');
  });

  dbTest('both still end up lost — the scheduler must skip either way', async () => {
    const [a] = await pg!`SELECT state FROM hosts WHERE id = ${H_PLANNED}`;
    const [b] = await pg!`SELECT state FROM hosts WHERE id = ${H_CRASH}`;
    expect(a.state).toBe('lost');
    expect(b.state).toBe('lost');
  });

  dbTest('a healthy host is NOT marked lost', async () => {
    // The guard that keeps this from reaping the live fleet.
    await pg!`UPDATE hosts SET state = 'ready', last_heartbeat = now() WHERE id = ${H_CRASH}`;
    const rows = await markLost(pg!);
    expect(rows.map((r: any) => r.id)).not.toContain(H_CRASH);
  });

  dbTest('an already-lost host is not re-reported every cycle', async () => {
    // Without the `state != 'lost'` guard this would emit an event every 10s for
    // the entire time a machine is away at the datacentre.
    await seed(H_PLANNED, 'quarantined');
    expect((await markLost(pg!)).map((r: any) => r.id)).toContain(H_PLANNED);
    expect((await markLost(pg!)).map((r: any) => r.id)).not.toContain(H_PLANNED);
  });

  dbTest('a RETIRED host stays gone — the demotion must not drag it back to lost', async () => {
    // Retirement was unreachable before this. 'gone' is silent by definition --
    // the machine is switched off -- so it satisfied every clause of
    // SILENT_HOST and the very next reconciler cycle rewrote it to 'lost'.
    //
    // That is not cosmetic. status.ts counts the fleet as `state <> 'gone'`, so
    // a host that cannot STAY gone is counted forever and holds the public
    // Compute component at 'degraded' with nothing actually wrong. Seen on prod
    // 2026-09-21: 51.158.248.119, cordoned with zero running sandboxes, set to
    // 'gone' and reading 'lost' again seconds later.
    await seed(H_GONE, 'gone');
    const rows = await markLost(pg!);
    expect(rows.map((r: any) => r.id)).not.toContain(H_GONE);
    const [row] = await pg!`SELECT state FROM hosts WHERE id = ${H_GONE}`;
    expect(row.state).toBe('gone');
  });

  dbTest("host_lost is writable at 'info' as well as 'error'", async () => {
    const id = 'he_lostplanned_' + Date.now();
    await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
              VALUES (${id}, ${H_PLANNED}, 'host_lost', 'info', 'planned', now())`;
    const [row] = await pg!`SELECT severity FROM host_events WHERE id = ${id}`;
    expect(row.severity).toBe('info');
  });
});
