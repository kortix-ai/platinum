// The runner-kind gate, EXECUTED against Postgres.
//
// runnerKindGate.test.ts renders the fragment and checks its text. That proves
// the string is what I meant to write; it cannot prove Postgres accepts it. And
// this fragment sits in tryAllocateOnAnyHost — the single query every placement
// goes through — so a type or syntax error in it is not a cell-runtime bug, it
// is "no sandbox can be created on this fleet".
//
// jsonb_exists(jsonb, text) in particular is the kind of call that renders fine
// and then fails on argument types, and drizzle's binder decides how `${kind}`
// is passed.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { hostRunnerKindGate } from './scheduler';

let pg: ReturnType<typeof postgres> | null = null;
let plain = '', microOnly = '', isolateHost = '', emptyArr = '', junk = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  plain = await makeHost(pg, { state: 'ready' });                       // no runnerKinds at all
  microOnly = await makeHost(pg, { state: 'ready' });
  isolateHost = await makeHost(pg, { state: 'ready' });
  emptyArr = await makeHost(pg, { state: 'ready' });
  junk = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = '{"volChunkV":3,"runnerKinds":["microvm"]}'::jsonb WHERE id = ${microOnly}`;
  await pg`UPDATE hosts SET metadata = '{"volChunkV":3,"runnerKinds":["microvm","isolate"]}'::jsonb WHERE id = ${isolateHost}`;
  await pg`UPDATE hosts SET metadata = '{"volChunkV":3,"runnerKinds":[]}'::jsonb WHERE id = ${emptyArr}`;
  // Not an array. A host could carry this from a rollback or a bad write, and
  // the gate must not throw on it — throwing means the whole query fails and
  // NOTHING is schedulable.
  await pg`UPDATE hosts SET metadata = '{"volChunkV":3,"runnerKinds":"microvm"}'::jsonb WHERE id = ${junk}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM hosts WHERE id IN (${plain}, ${microOnly}, ${isolateHost}, ${emptyArr}, ${junk})`;
  await pg.end();
});

/** Which of our hosts does the gate admit for this runtime? */
async function admitted(runtime: string): Promise<string[]> {
  const { db } = await import('./db/client');
  const rows = (await db.execute(sql`
    SELECT id FROM hosts
     WHERE id IN (${plain}, ${microOnly}, ${isolateHost}, ${emptyArr}, ${junk})
       AND ${hostRunnerKindGate(runtime)}
     ORDER BY id
  `)) as any[];
  return rows.map((r) => r.id as string).sort();
}

dbTest('THE FRAGMENT EXECUTES — a syntax or type error here stops every placement', async () => {
  // The assertion that matters most is simply that this does not throw.
  const got = await admitted('microvm');
  expect(Array.isArray(got)).toBe(true);
});

dbTest('microvm is admitted everywhere it should be, including on malformed metadata', async () => {
  const got = await admitted('microvm');
  // Absent, empty and NON-ARRAY runnerKinds all mean "microVM", which is what
  // hostRunnerKinds() decides in TypeScript. A host with junk metadata must stay
  // schedulable for microVMs — it is every host in the fleet today.
  expect(got).toEqual([plain, microOnly, isolateHost, emptyArr, junk].sort());
});

dbTest('cell is admitted ONLY where a host advertised the isolate runner', async () => {
  expect(await admitted('cell')).toEqual([isolateHost]);
});

dbTest('an unknown runtime is admitted nowhere, and still does not throw', async () => {
  expect(await admitted('runtime_from_the_future')).toEqual([]);
});

dbTest('the SQL agrees with the TypeScript twin on every host', async () => {
  // The two implementations of one rule, compared against the same rows. This
  // is the drift the unit test can only approximate.
  const { hostSupportsRuntime } = await import('./runtimes');
  const metas: Record<string, unknown> = {
    [plain]: null,
    [microOnly]: { runnerKinds: ['microvm'] },
    [isolateHost]: { runnerKinds: ['microvm', 'isolate'] },
    [emptyArr]: { runnerKinds: [] },
    [junk]: { runnerKinds: 'microvm' },
  };
  for (const runtime of ['microvm', 'cell', 'wasm']) {
    const fromSql = new Set(await admitted(runtime));
    for (const [id, metadata] of Object.entries(metas)) {
      const fromTs = hostSupportsRuntime({ metadata }, runtime);
      expect(fromSql.has(id), `${runtime} on ${id}: SQL=${fromSql.has(id)} TS=${fromTs}`).toBe(fromTs);
    }
  }
});

// ── the COMPOSED query, not just the fragment ───────────────────────────────
//
// The fragment executing proves it parses. It does not prove tryAllocateOnAnyHost
// still works with it spliced in beside a dozen other predicates, an ORDER BY
// with two subqueries, and a FOR UPDATE. That is the query every placement runs.

let capMicro = '', capIsolate = '';

dbTest('schedule() places a microVM on a host that advertises only microvm', async () => {
  const { schedule } = await import('./scheduler');
  capMicro = await makeHost(pg!, { state: 'ready' });
  capIsolate = await makeHost(pg!, { state: 'ready' });
  // Real capacity, fresh heartbeat, and the metadata hostHealthGate insists on.
  const healthy = (id: string, kinds: string) => pg!`
    UPDATE hosts SET cpu_total = 64, ram_total_mb = 131072, disk_total_gb = 1000,
                     last_heartbeat = now(), region = 'test-dc',
                     metadata = ${pg!.unsafe(`'{"runnerKinds":${kinds},"cpu_used_pct":1,"mem_used_pct":1,"load1":0.1}'::jsonb`)}
     WHERE id = ${id}`;
  await healthy(capMicro, '["microvm"]');
  await healthy(capIsolate, '["microvm","isolate"]');

  const p = await schedule({ cpu: 1, ramMb: 512, diskGb: 2, region: 'test-dc' });
  expect(p, 'a microVM must be placeable').toBeTruthy();
  expect([capMicro, capIsolate]).toContain(p!.hostId);
});

dbTest('schedule() places a CELL only on the host advertising the isolate runner', async () => {
  const { schedule } = await import('./scheduler');
  const p = await schedule({ cpu: 1, ramMb: 512, diskGb: 2, region: 'test-dc', runtime: 'cell' });
  expect(p, 'a cell must be placeable on the isolate host').toBeTruthy();
  expect(p!.hostId, 'a cell landed on a host that never advertised the isolate runner').toBe(capIsolate);
});

dbTest('with no isolate host in the region, a cell finds NO capacity rather than landing anywhere', async () => {
  const { schedule } = await import('./scheduler');
  // Withdraw the isolate claim, exactly as an agent that stopped advertising would.
  await pg!`UPDATE hosts SET metadata = metadata || '{"runnerKinds":["microvm"]}'::jsonb WHERE id = ${capIsolate}`;
  const p = await schedule({ cpu: 1, ramMb: 512, diskGb: 2, region: 'test-dc', runtime: 'cell' });
  expect(p, 'a cell was placed on a host with no isolate runner').toBeNull();
  // …and a microVM is still perfectly placeable, so this is the gate and not an
  // exhausted fleet.
  expect(await schedule({ cpu: 1, ramMb: 512, diskGb: 2, region: 'test-dc' })).toBeTruthy();
});

dbTest('cleanup: release what these placements booked', async () => {
  await pg!`DELETE FROM hosts WHERE id IN (${capMicro}, ${capIsolate})`;
  expect(true).toBe(true);
});
