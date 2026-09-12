// A host whose /dev has decayed must stop taking work.
//
// PROD 2026-08-06, node-4 (.124). Measured across the fleet at the same minute:
//
//     51.158.248.121   /dev entries: 216   (healthy)
//     51.158.248.125   /dev entries: 216   (healthy)
//     51.158.248.124   /dev entries:  10   ← 95% gone
//
// What it cost, in order:
//   - podman lost /dev/null mid-build: "open /dev/null: no such file or directory"
//   - a customer template build produced NO OUTPUT for 45 minutes and was
//     terminalized to failed (the build's apt-get was reaped after 2885s)
//   - systemctl failed for the same reason, so the host silently dropped its
//     cgroup isolation: "cgroup launch mode changed: vmSlice true→false"
//   - and it stayed state='ready', uncordoned, serving 8 VMs and accepting new
//     placements the entire time.
//
// WHY THE EXISTING GUARD MISSED IT (this is the important part): the 2026-07-22
// capability guard probes TAP and kvm. Both of those nodes are RECREATED ON
// DEMAND — /dev/null, /dev/kvm and /dev/net/tun all carried timestamps from
// minutes earlier. So the guard truthfully reported "kvm works, TAP works" on a
// host that was 95% gone. Checking a handful of nodes cannot detect decay when
// the kernel repopulates exactly the nodes you check. The COUNT can.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import postgres from 'postgres';
import { dbTest, DB_READY } from './test/integration';

const PG_URL = process.env.DATABASE_URL
  ?? 'postgres://platinum_admin:devpass_change_me@127.0.0.1:5432/platinum';

// Verbatim from api/hosts.ts.
const DEV_ENTRIES_FLOOR = 64;
const shouldCordon = (devEntries: unknown) =>
  typeof devEntries === 'number' && devEntries < DEV_ENTRIES_FLOOR;

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_devdecay_test';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = postgres(PG_URL, { max: 4, connect_timeout: 5 });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

describe('the decision to cordon', () => {
  dbTest('THE INCIDENT: 10 entries cordons', async () => {
    expect(shouldCordon(10)).toBe(true);
  });

  dbTest('a healthy host (216) does not', async () => {
    expect(shouldCordon(216)).toBe(false);
  });

  dbTest('the floor sits well clear of BOTH measured states', async () => {
    // Not a guess: 10 (decayed) and 216 (healthy) were measured on the same
    // fleet at the same minute. The floor must not be near either, or it will
    // either miss decay or fire on a lean machine.
    expect(DEV_ENTRIES_FLOOR).toBeGreaterThan(10 * 2);
    expect(DEV_ENTRIES_FLOOR).toBeLessThan(Math.floor(216 / 2));
  });

  dbTest('ABSENT is unknown and never cordons — an un-rolled agent is safe', async () => {
    // Deploy ordering: the CP may run ahead of the fleet. A host that has not
    // been rolled yet sends no devEntries at all, and must not be cordoned for
    // saying nothing. Shipping a CP that punished silence caused a 30-minute
    // alert storm earlier the same day.
    expect(shouldCordon(undefined)).toBe(false);
    expect(shouldCordon(null)).toBe(false);
    expect(shouldCordon('216')).toBe(false);   // wrong type is not a number
  });

  dbTest('zero entries cordons (the worst case is still a number)', async () => {
    expect(shouldCordon(0)).toBe(true);
  });
});

describe('the cordon itself', () => {
  async function seed(meta: Record<string, unknown> = {}) {
    const md = pg!.json(meta as any);
    await pg!`
      INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                         last_heartbeat, created_at, metadata)
      VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.96', 'ready', 8, 16384, 1000, now(), now(), ${md})
      ON CONFLICT (id) DO UPDATE SET state = 'ready', metadata = ${md}`;
  }
  // Verbatim from the handler.
  const applyCordon = (p: any, n: number) => p`
    UPDATE hosts
       SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
             'cordoned', 'true', 'cordonReason', 'host_reset', 'cordonedAt', now()::text,
             'devEntries', ${n}::int)
     WHERE id = ${HOST}
       AND COALESCE(metadata->>'cordoned', '') <> 'true'
    RETURNING id`;

  dbTest('cordons with host_reset, which is NOT auto-clearable', async () => {
    // A decayed /dev is repaired by a reboot, not by waiting — so the reason must
    // be one the reconciler's self-heal sweep refuses to clear.
    await seed();
    expect((await applyCordon(pg!, 10)).length).toBe(1);
    const [row] = await pg!`SELECT metadata->>'cordonReason' AS r, metadata->>'devEntries' AS n FROM hosts WHERE id = ${HOST}`;
    expect(row.r).toBe('host_reset');
    expect(row.n).toBe('10');
  });

  dbTest('is idempotent — a decayed host does not re-cordon every heartbeat', async () => {
    // Heartbeats arrive every ~30s. Without the guard this would rewrite the row
    // and re-fire the event forever, which is the alert-storm shape.
    await seed();
    expect((await applyCordon(pg!, 10)).length).toBe(1);
    expect((await applyCordon(pg!, 10)).length).toBe(0);
    expect((await applyCordon(pg!, 10)).length).toBe(0);
  });

  dbTest('does not stomp an existing cordon of a different reason', async () => {
    await seed({ cordoned: 'true', cordonReason: 'edge_down' });
    expect((await applyCordon(pg!, 10)).length).toBe(0);
    const [row] = await pg!`SELECT metadata->>'cordonReason' AS r FROM hosts WHERE id = ${HOST}`;
    expect(row.r).toBe('edge_down');
  });

  dbTest("'dev_decayed' is a writable event kind at error severity", async () => {
    await seed();
    const id = `he_devdecay_${Date.now()}`;
    await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
              VALUES (${id}, ${HOST}, 'dev_decayed', 'error', 'test', now())`;
    const [row] = await pg!`SELECT kind, severity FROM host_events WHERE id = ${id}`;
    expect(row.kind).toBe('dev_decayed');
    expect(row.severity).toBe('error');
  });
});
