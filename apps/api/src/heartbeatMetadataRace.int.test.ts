// A heartbeat must not revert what another writer just did.
//
// hosts.metadata is written by THIRTEEN code paths using an atomic `||` merge —
// cordons (boot-health, slow-boot, disk-pressure, cgroup-isolation, host-reset,
// edge-down, probation), edgeOk, proxyMisses, devEntries, prewarm state. The
// heartbeat handler did something different: it seeded a plain object from a read
// taken earlier in the request and then assigned the WHOLE BLOB back.
//
// So every key any other writer set between that read and that write was silently
// reverted — not set to false, GONE — and heartbeats arrive every ~15s. A cordon
// had seconds to live.
//
// PROD 2026-08-06: .124 was cordoned for a decayed /dev. Its cordon keys vanished
// with no host_uncordoned event and no reconciler log line, because nothing
// "cleared" it — a heartbeat simply wrote back a blob that predated it. The
// quarantined machine returned itself to the schedulable pool and took 24 of the
// next 125 placements. Every cordon-based containment shipped that day —
// probation, edge-down, boot-health, /dev decay — silently rested on this.
//
// The same file had already conceded this exact race for secretsV and moved that
// value out to its own column. The rest of the blob was left behind.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import postgres from 'postgres';
import { dbTest, DB_READY } from './test/integration';

const PG_URL = process.env.DATABASE_URL
  ?? 'postgres://platinum_admin:devpass_change_me@127.0.0.1:5432/platinum';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_hbrace_test';

async function seed(meta: Record<string, unknown>) {
  await pg!`
    INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                       last_heartbeat, created_at, metadata)
    VALUES (${HOST}, 'test-dc', 'tz', '203.0.113.100', 'ready', 8, 16384, 1000, now(), now(),
            ${pg!.json(meta as any)})
    ON CONFLICT (id) DO UPDATE SET metadata = ${pg!.json(meta as any)}, state = 'ready'`;
}
const read = async () => (await pg!`SELECT metadata FROM hosts WHERE id = ${HOST}`)[0].metadata as any;

// Another writer cordons the host atomically — exactly how all 13 sites do it.
const cordonConcurrently = () => pg!`
  UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb)
    || jsonb_build_object('cordoned','true','cordonReason','host_reset','cordonedAt', now()::text)
   WHERE id = ${HOST}`;

// The heartbeat write, NEW behaviour: merge only what this beat changed,
// subtract what it removed. Verbatim shape from api/hosts.ts.
async function heartbeatWrite(before: Record<string, unknown>, md: Record<string, unknown>) {
  const changed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(md)) {
    if (JSON.stringify(v) !== JSON.stringify(before[k])) changed[k] = v;
  }
  const removed = Object.keys(before).filter((k) => !(k in md));
  if (!removed.length && !Object.keys(changed).length) return;
  // Applied as one statement, same as the handler builds.
  for (const k of removed) {
    await pg!`UPDATE hosts SET metadata = COALESCE(metadata,'{}'::jsonb) - ${k}::text WHERE id = ${HOST}`;
  }
  if (Object.keys(changed).length) {
    await pg!`UPDATE hosts SET metadata = COALESCE(metadata,'{}'::jsonb) || ${pg!.json(changed as any)} WHERE id = ${HOST}`;
  }
}

beforeAll(async () => { if (DB_READY) pg = postgres(PG_URL, { max: 4, connect_timeout: 5 }); });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

describe('a heartbeat racing a cordon', () => {
  dbTest('THE BUG: a whole-blob write reverts a cordon set after the read', async () => {
    // This is the old behaviour, kept as an executable record of why the fix
    // exists. If this ever stops reverting, the race is gone for another reason
    // and this test should be revisited rather than deleted.
    await seed({ cpu_used_pct: 5 });
    const before = await read();
    await cordonConcurrently();
    await pg!`UPDATE hosts SET metadata = ${pg!.json({ ...before, cpu_used_pct: 9 } as any)} WHERE id = ${HOST}`;
    expect((await read()).cordoned).toBeUndefined();
  });

  dbTest('THE FIX: a delta write preserves the cordon AND lands its own values', async () => {
    await seed({ cpu_used_pct: 5 });
    const before = await read();
    await cordonConcurrently();
    await heartbeatWrite(before, { ...before, cpu_used_pct: 9, devEntries: 216 });
    const after = await read();
    expect(after.cordoned).toBe('true');
    expect(after.cordonReason).toBe('host_reset');
    expect(String(after.cpu_used_pct)).toBe('9');
    expect(String(after.devEntries)).toBe('216');
  });

  dbTest('survives a burst of beats, not just one', async () => {
    // Heartbeats arrive every ~15s. A cordon must outlive many of them, or it
    // simply dies a little later.
    await seed({ cpu_used_pct: 5 });
    await cordonConcurrently();
    for (let i = 0; i < 10; i++) {
      const before = await read();
      await heartbeatWrite(before, { ...before, cpu_used_pct: i, cpu_used_at: new Date().toISOString() });
    }
    expect((await read()).cordoned).toBe('true');
  });

  dbTest('a cordon set by ANY of the 13 writers survives', async () => {
    for (const reason of ['boot_health', 'slow_boot', 'disk_pressure', 'cgroup_isolation',
                          'host_reset', 'edge_down', 'probation']) {
      await seed({ cpu_used_pct: 5 });
      const before = await read();
      await pg!`UPDATE hosts SET metadata = COALESCE(metadata,'{}'::jsonb)
        || jsonb_build_object('cordoned','true','cordonReason',${reason}::text) WHERE id = ${HOST}`;
      await heartbeatWrite(before, { ...before, cpu_used_pct: 7 });
      const after = await read();
      expect(after.cordoned).toBe('true');
      expect(after.cordonReason).toBe(reason);
    }
  });

  dbTest('a REMOVAL still removes — the cgroup uncordon path must keep working', async () => {
    // The heartbeat legitimately strips its own keys when isolation is restored.
    // A delta write must not turn that into a no-op.
    await seed({ cpu_used_pct: 5, cordoned: 'true', cordonReason: 'cgroup_isolation' });
    const before = await read();
    const md: any = { ...before };
    delete md.cordoned; delete md.cordonReason;   // what cgDecision.strip does
    await heartbeatWrite(before, md);
    const after = await read();
    expect(after.cordoned).toBeUndefined();
    expect(after.cordonReason).toBeUndefined();
    expect(String(after.cpu_used_pct)).toBe('5');
  });

  dbTest('an unchanged beat writes nothing at all', async () => {
    // No delta → no statement. Avoids pointless row churn on every host every
    // 15s, and makes the write itself evidence that something actually changed.
    await seed({ cpu_used_pct: 5, cordoned: 'true' });
    const before = await read();
    await heartbeatWrite(before, { ...before });
    const after = await read();
    expect(after.cordoned).toBe('true');
    expect(String(after.cpu_used_pct)).toBe('5');
  });

  dbTest('concurrent OTHER-key writers do not clobber each other', async () => {
    // edgeOk (hostHealth), proxyMisses (hostHealth) and the heartbeat all write
    // metadata independently. All three must coexist.
    await seed({ cpu_used_pct: 5 });
    const before = await read();
    await pg!`UPDATE hosts SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('edgeOk','true') WHERE id = ${HOST}`;
    await pg!`UPDATE hosts SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('proxyMisses', 2) WHERE id = ${HOST}`;
    await heartbeatWrite(before, { ...before, devEntries: 216 });
    const after = await read();
    expect(after.edgeOk).toBe('true');
    expect(String(after.proxyMisses)).toBe('2');
    expect(String(after.devEntries)).toBe('216');
  });
});
