// Two live VMs on one host must never hold the same guest IP.
//
// PROD, 2026-08-04, after a host roll: two Kortix sandboxes on node-4 both
// holding 10.42.1.2. Both had DEAD web traffic — they ARP-fight, so TCP dies
// while DNS keeps resolving (a short UDP exchange with the gateway). Measured in
// the guest:
//
//     inet 10.42.1.2/16 scope global eth0
//     getent hosts github.com  -> 140.82.121.4      (works)
//     curl https://api.github.com -> http=000       (dead)
//
// Nothing was marked failed. No command errored. Both sandboxes were 'running'
// and /health was green. From the user's side it is a session that hangs
// forever, which is indistinguishable from a slow agent.
//
// The cause is the host-agent's IP allocator keeping `usedIPs` in memory
// (network.go). On restart it is rebuilt only from VMs it can reconstruct from
// disk + ch-remote; anything it cannot leaves the slot looking free and the next
// allocIP() hands the address to a second live VM. Every host-agent restart — a
// deploy, a roll, a crash — is a chance to mint one.
//
// This suite pins the DETECTION, because the condition being invisible is what
// made it expensive: it ran for hours looking like an application problem.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { reconcileDuplicateGuestIps } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '';
const HOST_A = 'host_dupip_a_test';
const HOST_B = 'host_dupip_b_test';

// Verbatim from reconcileDuplicateGuestIps().
const dupeSql = (p: any) => p`
  SELECT s.host_id, h.public_ip, s.internal_ip,
         count(*)::int AS n,
         array_agg(s.id ORDER BY s.created_at) AS ids
    FROM sandboxes s
    JOIN hosts h ON h.id = s.host_id
   WHERE s.deleted_at IS NULL
     AND s.state = 'running'
     AND s.internal_ip IS NOT NULL
   GROUP BY s.host_id, h.public_ip, s.internal_ip
  HAVING count(*) > 1`;

async function mk(host: string, ip: string | null, state = 'running') {
  const id = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId: host }, { state });
  await pg!`UPDATE sandboxes SET internal_ip = ${ip} WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg as any);
  tplId = await makeTemplate(pg as any, {});
  for (const [h, ip] of [[HOST_A, '203.0.113.71'], [HOST_B, '203.0.113.72']] as const) {
    await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at, metadata)
             VALUES (${h}, 'test-dc', 'tz', ${ip}, 'ready', 8, 16384, 1000, now(), now(), '{"volChunkV":3}'::jsonb)
             ON CONFLICT (id) DO UPDATE SET state = 'ready'`;
  }
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_events WHERE host_id IN (${HOST_A}, ${HOST_B})`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${HOST_A}, ${HOST_B})`;
  await pg`DELETE FROM sandboxes  WHERE host_id IN (${HOST_A}, ${HOST_B})`;
  if (orgId) await cleanupOrg(pg as any, orgId);
  await pg`DELETE FROM hosts WHERE id IN (${HOST_A}, ${HOST_B})`;
  await pg.end();
});

describe('detecting the collision', () => {
  dbTest('the query executes against the real schema', async () => {
    expect(Array.isArray(await dupeSql(pg!))).toBe(true);
  });

  dbTest('catches the exact prod shape: two running sandboxes, one host, one IP', async () => {
    await pg!`DELETE FROM sandboxes WHERE host_id IN (${HOST_A}, ${HOST_B})`;
    const older = await mk(HOST_A, '10.42.1.2');
    const newer = await mk(HOST_A, '10.42.1.2');
    const rows = await dupeSql(pg!);
    expect(rows.length).toBe(1);
    expect(rows[0].internal_ip).toBe('10.42.1.2');
    expect(Number(rows[0].n)).toBe(2);
    // Ordered by created_at, so an operator is told which one arrived second —
    // that is the one to stop.
    expect(rows[0].ids).toEqual([older, newer]);
  });

  dbTest('the SAME IP on DIFFERENT hosts is normal, not a collision', async () => {
    // 10.42.x.y is per-host. Flagging this would page on every healthy fleet,
    // which is the fastest way to get the alert muted and the real one missed.
    await pg!`DELETE FROM sandboxes WHERE host_id IN (${HOST_A}, ${HOST_B})`;
    await mk(HOST_A, '10.42.1.7');
    await mk(HOST_B, '10.42.1.7');
    expect((await dupeSql(pg!)).length).toBe(0);
  });

  dbTest('a stopped or deleted sandbox does not count — only LIVE VMs fight', async () => {
    await pg!`DELETE FROM sandboxes WHERE host_id IN (${HOST_A}, ${HOST_B})`;
    await mk(HOST_A, '10.42.1.9');
    await mk(HOST_A, '10.42.1.9', 'stopped');
    const gone = await mk(HOST_A, '10.42.1.9');
    await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${gone}`;
    expect((await dupeSql(pg!)).length).toBe(0);
  });

  dbTest('starting with an old address is not proof that a VM joined the segment', async () => {
    // The host can still be fetching its snapshot onto ANOTHER host. The DB
    // carries the old IP until the successful start reports the actual address.
    await pg!`DELETE FROM sandboxes WHERE host_id IN (${HOST_A}, ${HOST_B})`;
    await mk(HOST_A, '10.42.1.11');
    await mk(HOST_A, '10.42.1.11', 'starting');
    expect((await dupeSql(pg!)).length).toBe(0);
  });

  dbTest('a NULL internal_ip is not a collision', async () => {
    // Unplaced or pre-network sandboxes share "no IP"; grouping them would
    // report a fleet-wide collision that does not exist.
    await pg!`DELETE FROM sandboxes WHERE host_id IN (${HOST_A}, ${HOST_B})`;
    await mk(HOST_A, null);
    await mk(HOST_A, null);
    expect((await dupeSql(pg!)).length).toBe(0);
  });

  dbTest('a healthy fleet reports nothing', async () => {
    await pg!`DELETE FROM sandboxes WHERE host_id IN (${HOST_A}, ${HOST_B})`;
    await mk(HOST_A, '10.42.1.20');
    await mk(HOST_A, '10.42.1.21');
    await mk(HOST_B, '10.42.1.20');
    expect((await dupeSql(pg!)).length).toBe(0);
  });

  dbTest('three-way collisions are reported once, with every victim named', async () => {
    await pg!`DELETE FROM sandboxes WHERE host_id IN (${HOST_A}, ${HOST_B})`;
    const a = await mk(HOST_A, '10.42.2.5');
    const b = await mk(HOST_A, '10.42.2.5');
    const c = await mk(HOST_A, '10.42.2.5');
    const rows = await dupeSql(pg!);
    expect(rows.length).toBe(1);
    expect(Number(rows[0].n)).toBe(3);
    expect([...rows[0].ids].sort()).toEqual([a, b, c].sort());
  });
});

describe('the real reconciler never stops a healthy neighbour on stale placement', () => {
  const reset = async () => {
    await pg!`DELETE FROM host_commands WHERE host_id IN (${HOST_A}, ${HOST_B})`;
    await pg!`DELETE FROM sandboxes WHERE host_id IN (${HOST_A}, ${HOST_B})`;
  };

  dbTest('the September 27 re-placement window leaves the running neighbour alone', async () => {
    await reset();
    const moving = await mk(HOST_A, '10.42.103.43', 'starting');
    await pg!`UPDATE sandboxes SET created_at=now()-interval '4 days' WHERE id=${moving}`;
    const neighbour = await mk(HOST_A, '10.42.103.43', 'running');
    await reconcileDuplicateGuestIps();
    const [row] = await pg!`SELECT state FROM sandboxes WHERE id=${neighbour}`;
    expect(row.state).toBe('running');
    expect(await pg!`SELECT id FROM host_commands WHERE sandbox_id IN (${moving},${neighbour})`).toHaveLength(0);
  });

  dbTest('two confirmed running guests still produce exactly one stop of the newest', async () => {
    await reset();
    const older = await mk(HOST_A, '10.42.4.5');
    await pg!`UPDATE sandboxes SET created_at=now()-interval '1 hour' WHERE id=${older}`;
    const newer = await mk(HOST_A, '10.42.4.5');
    await reconcileDuplicateGuestIps();
    await reconcileDuplicateGuestIps();
    const rows = await pg!`SELECT id,state FROM sandboxes WHERE id IN (${older},${newer})`;
    expect(rows.find((r) => r.id===older)?.state).toBe('running');
    expect(rows.find((r) => r.id===newer)?.state).toBe('stopping');
    const commands = await pg!`SELECT sandbox_id,op,status FROM host_commands WHERE host_id=${HOST_A}`;
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({sandbox_id:newer,op:'sandbox.stop',status:'pending'});
  });

  dbTest('a peer stopping after detection is rechecked under the locks before mutation', async () => {
    await reset();
    const older = await mk(HOST_A, '10.42.4.6');
    await pg!`UPDATE sandboxes SET created_at=now()-interval '1 hour' WHERE id=${older}`;
    const newer = await mk(HOST_A, '10.42.4.6');
    const blocker = intPg(1);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release=resolve; });
    let ready!: (pid:number) => void;
    const locked = new Promise<number>((resolve) => { ready=resolve; });
    const edit = blocker.begin(async (tx) => {
      const [pid] = await tx`SELECT pg_backend_pid() pid`;
      await tx`SELECT id FROM sandboxes WHERE id IN (${older},${newer}) ORDER BY id FOR UPDATE`;
      ready(pid.pid);
      await held;
      await tx`UPDATE sandboxes SET state='stopped' WHERE id=${older}`;
    });
    let reconcile: Promise<void> | undefined;
    try {
      const pid = await locked;
      reconcile = reconcileDuplicateGuestIps();
      let waiting=false;
      for (let i=0;i<100&&!waiting;i++) {
        const [r] = await pg!`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${pid}=ANY(pg_blocking_pids(pid))) yes`;
        waiting=r.yes;
        if (!waiting) await Bun.sleep(10);
      }
      expect(waiting).toBe(true);
      release(); await edit; await reconcile;
      const [r] = await pg!`SELECT state FROM sandboxes WHERE id=${newer}`;
      expect(r.state).toBe('running');
      expect(await pg!`SELECT id FROM host_commands WHERE host_id=${HOST_A}`).toHaveLength(0);
    } finally {
      release(); await edit.catch(() => {}); await reconcile?.catch(() => {}); await blocker.end();
    }
  });
});

describe('the alert', () => {
  dbTest("'duplicate_guest_ip' is a writable event kind", async () => {
    const id = 'he_dupip_' + Date.now();
    await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
              VALUES (${id}, ${HOST_A}, 'duplicate_guest_ip', 'error', 'test', now())`;
    const [row] = await pg!`SELECT kind, severity FROM host_events WHERE id = ${id}`;
    expect(row.kind).toBe('duplicate_guest_ip');
    expect(row.severity).toBe('error');   // error: a customer sandbox has no network
  });
});

// ── the heal, not just the detection ────────────────────────────────────────
//
// Reporting alone was wrong: BOTH victims already have dead TCP, so "leave it
// to an operator" keeps two sandboxes broken and re-pages every cycle. The pass
// now stops the newest and only escalates when that fails.
describe('healing', () => {
  const claim = (p: any, id: string) => p`
    UPDATE sandboxes SET state = 'stopping'
     WHERE id = ${id} AND state = 'running' AND deleted_at IS NULL
    RETURNING id`;

  dbTest('the NEWEST is the one chosen — it took an address already in use', async () => {
    await pg!`DELETE FROM sandboxes WHERE host_id IN (${HOST_A}, ${HOST_B})`;
    const older = await mk(HOST_A, '10.42.3.1');
    const newer = await mk(HOST_A, '10.42.3.1');
    const rows = await dupeSql(pg!);
    const ids = rows[0].ids as string[];
    expect(ids[ids.length - 1]).toBe(newer);   // array_agg ORDER BY created_at
    expect(ids[0]).toBe(older);                // the survivor is left running
  });

  dbTest('the stop claim is idempotent — a second cycle is a no-op', async () => {
    // Without the state guard, two reconcile cycles (or a racing user /stop)
    // would each enqueue a stop for the same sandbox.
    await pg!`DELETE FROM sandboxes WHERE host_id IN (${HOST_A}, ${HOST_B})`;
    const id = await mk(HOST_A, '10.42.3.2');
    expect((await claim(pg!, id)).length).toBe(1);
    expect((await claim(pg!, id)).length).toBe(0);
  });

  dbTest('a sandbox the user already stopped is not claimed', async () => {
    await pg!`DELETE FROM sandboxes WHERE host_id IN (${HOST_A}, ${HOST_B})`;
    const id = await mk(HOST_A, '10.42.3.3');
    await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
    expect((await claim(pg!, id)).length).toBe(0);
  });

  dbTest("'info' severity is writable — a healed collision must not page", async () => {
    // The whole point of healing: nobody wakes up for a problem the system
    // already fixed. Only a FAILED heal stays an error.
    const eid = 'he_dupheal_' + Date.now();
    await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
              VALUES (${eid}, ${HOST_A}, 'duplicate_guest_ip', 'info', 'healed', now())`;
    const [row] = await pg!`SELECT severity FROM host_events WHERE id = ${eid}`;
    expect(row.severity).toBe('info');
  });
});
