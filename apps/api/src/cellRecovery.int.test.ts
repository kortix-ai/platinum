// recreateHostManagedReaped against a real database.
//
// This path exists because restorePhantomReaped cannot help a cell: it restores
// a BACKUP IMAGE and requires backup_s3_key, which a cell never has. So a cell
// whose host died stayed down until a human recreated it, and the repair is to
// boot the template again on another host and let celld read its state back out
// of the bucket.
//
// None of that had ever executed. The query was checked by eye and by running
// the SQL alone; the FUNCTION — schedule(), the transaction, releaseCapacity,
// the enqueue — had not run once. The sibling watch shipped with a JS Date
// bound as a parameter that threw on every call and was invisible because its
// caller catches, so "the SQL is fine" is not evidence the function works.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { recreateHostManagedReaped } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let org = '', tpl = '';
const uid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const sbx = (n: string) => `sbx_rec_${uid}_${n}`;
const host = (n: string) => `host_rec_${uid}_${n}`;

// A host with real capacity AND the isolate runner advertised. makeHost gives
// neither, and without both schedule() finds nowhere to put a cell — which is
// itself one of the cases below.
async function capableHost(id: string, kinds: string[]) {
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               cpu_allocated, ram_allocated_mb, disk_allocated_gb,
                               gpu_total, gpu_allocated, secret_policy_v,
                               last_heartbeat, metadata, created_at)
            VALUES (${id}, 'test-dc', 'tz', '203.0.113.98', 'ready', 64, 131072, 2000, 0, 0, 0,
                    0, 0, 99,
                    now(), ${pg!.json({ runnerKinds: kinds, cpu_used_pct: 1 })}, now())`;
}

async function reaped(id: string, runtime: string, hostId: string | null, msg: string) {
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb,
                                   runtime, error_message, stopped_at, created_at)
            VALUES (${id}, ${org}, ${tpl}, ${hostId}, 'failed-start', 2, 4096, 10,
                    ${runtime}, ${msg}, now() - interval '5 minutes', now())`;
}

const rowOf = async (id: string) =>
  (await pg!`SELECT state, host_id, prev_host_id, metadata FROM sandboxes WHERE id = ${id}` as any[])[0];
const cmdsFor = async (id: string) =>
  (await pg!`SELECT op, payload FROM host_commands WHERE sandbox_id = ${id}` as any[]);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  org = await makeOrg(pg);
  tpl = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id LIKE ${'sbx_rec_' + uid + '%'}`;
  await pg`DELETE FROM sandboxes     WHERE id         LIKE ${'sbx_rec_' + uid + '%'}`;
  await pg`DELETE FROM hosts         WHERE id         LIKE ${'host_rec_' + uid + '%'}`;
  await cleanupOrg(pg, org);
  await pg.end();
});


// A NEGATIVE TEST NEEDS A POSITIVE CONTROL.
//
// "the row stayed failed-start and no command was queued" is exactly what a
// function that never ran produces, so on its own it proves nothing about the
// exclusion it claims to test. Measured: stubbing recreateHostManagedReaped()
// to `return` immediately left three of these four tests passing.
//
// So each negative case now recovers a healthy cell IN THE SAME CALL. The
// control must come back running; the case under test must not move.
async function control(n: string): Promise<string> {
  const id = sbx(`ctl_${n}`), h = host(`ctl_${n}`);
  await capableHost(h, ['microvm', 'isolate']);
  await reaped(id, 'cell', h, 'host hardware unreachable: no heartbeat');
  return id;
}
async function expectRecovered(id: string) {
  const row = await rowOf(id);
  expect(row.state, 'the control cell proves recreateHostManagedReaped actually ran').toBe('provisioning');
  expect(await cmdsFor(id), 'the control cell must have been enqueued').not.toHaveLength(0);
}

dbTest('a reaped cell is re-provisioned from its template on a host that runs isolates', async () => {
  const id = sbx('a'), h = host('a');
  await capableHost(h, ['microvm', 'isolate']);
  await reaped(id, 'cell', h, 'host hardware unreachable: no heartbeat');

  await recreateHostManagedReaped();

  const row = await rowOf(id);
  expect(row.state).toBe('provisioning');
  expect(row.host_id).toBeTruthy();
  // Attempted once per reap, so the fence must be stamped.
  expect(row.metadata?.autoRestoredAt).toBeTruthy();

  const cmds = await cmdsFor(id);
  expect(cmds.map((c: any) => c.op)).toContain('sandbox.create');
  const create = cmds.find((c: any) => c.op === 'sandbox.create')!;
  // The two fields the host needs to mint this sandbox's storage identity.
  // orgId must come from the row, never a caller, or the prefix could move.
  expect(create.payload.runtime).toBe('cell');
  expect(create.payload.orgId).toBe(org);
  expect(create.payload.templateId).toBe(tpl);
});

dbTest('a microvm is left to restorePhantomReaped, not touched here', async () => {
  const id = sbx('b'), h = host('b');
  await capableHost(h, ['microvm', 'isolate']);
  await reaped(id, 'microvm', h, 'host hardware unreachable: no heartbeat');
  const ctl = await control('b');

  await recreateHostManagedReaped();

  await expectRecovered(ctl);
  expect((await rowOf(id)).state, 'a microvm must be left for restorePhantomReaped').toBe('failed-start');
  expect(await cmdsFor(id)).toHaveLength(0);
});

dbTest('a non-recoverable failure is not resurrected', async () => {
  const id = sbx('c'), h = host('c');
  await capableHost(h, ['microvm', 'isolate']);
  await reaped(id, 'cell', h, 'boot failed: kernel panic');
  const ctl = await control('c');

  await recreateHostManagedReaped();

  await expectRecovered(ctl);
  expect((await rowOf(id)).state, 'a kernel panic must not be retried as host loss').toBe('failed-start');
  expect(await cmdsFor(id)).toHaveLength(0);
});

// The runner-kind gate is what keeps a cell off a host that cannot run one.
dbTest('a cell is not placed on a fleet with no isolate runner', async () => {
  const id = sbx('d'), h = host('d');
  await capableHost(h, ['microvm']);          // no isolate
  // Withdraw the isolate runner from every host this suite created. schedule()
  // searches the whole fleet, so a capable host left over from an earlier case
  // would place this cell and the assertion below would prove nothing.
  await pg!`UPDATE hosts SET metadata = jsonb_set(metadata, '{runnerKinds}', '["microvm"]'::jsonb)
             WHERE id LIKE ${'host_rec_' + uid + '%'}`;
  await reaped(id, 'cell', h, 'host hardware unreachable: no heartbeat');

  // This case cannot use a control cell: the whole premise is that NO host in
  // the fleet runs isolates, and schedule() searches the whole fleet, so a
  // recoverable control would need a capable host — which would then also take
  // this cell. The function's own capacity refusal is the evidence instead: it
  // is only emitted by a call that looked at this row and declined.
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => { said.push(a.join(' ')); };
  try {
    await recreateHostManagedReaped();
  } finally {
    console.warn = warn;
  }

  expect(
    said.some((l) => l.includes(id) && l.includes('no capacity')),
    `expected a capacity refusal naming ${id}; got: ${JSON.stringify(said)}`,
  ).toBe(true);
  // Left alone for the next tick rather than placed somewhere it cannot boot.
  expect((await rowOf(id)).state).toBe('failed-start');
  expect(await cmdsFor(id)).toHaveLength(0);
});
