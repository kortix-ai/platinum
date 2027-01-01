// Sandboxes prefer hosts (limits.org_overrides[org].sandboxPreferHosts, sandboxPreferHosts.ts) against a REAL
// Postgres and the REAL sandboxes route, called in-process.
//
// Two ready general hosts: P (preferred in the tests that set it) and R. The free-room lottery is made to favour R
// overwhelmingly (P has 20 GiB of room left, R all of it), so a create that lands on P did so only because P was
// preferred, and a create that lands on R with P preferred did so because the preference did not apply to it or P
// could not take it.
//
// Isolation: int files share one database and run at once, and other files keep ready hosts with room. The template
// carries a guest kernel only these two hosts report, and placement.unreported_guest_kernel (set in this process
// only) makes every other host read as another kernel, so no create here lands elsewhere.
//
// Installs module mocks: run in its own process (scripts/test-files.sh does).
import { afterAll, beforeAll, beforeEach, expect, mock } from 'bun:test';
import { ulid } from 'ulid';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
const { dbTest, intPg, DB_READY } = await import('./test/integration');
const { makeOrg, makeTemplate, makeHost, cleanupOrg } = await import('./test/factories');
const pg = intPg(4);
const realInvm = await import('./invmAgent');
mock.module('./invmAgent', () => ({ ...realInvm, execInvm: async () => ({ ok: true, exit_code: 0, stdout: '', stderr: '' }) }));
const { __setConfigValueForTest, loadConfig } = await import('./config');
const { __resetPreferHostsForTests } = await import('./browsers/preferHosts');
const { noteCreateArrival, __resetCreateArrivalsForTest } = await import('./scheduler');
const { internalRequest } = await import('./compat/core/dispatch');

const KERNEL = `6.8.0-sbxprefer-${process.pid}`;
const ZONE = `sbxpref-zone-${process.pid}`;
let org = '', other = '', templateId = '', P = '', R = '';
const CONFIG = ['flags.browsers_enabled', 'limits.org_overrides', 'browsers.prefer_hosts', 'placement.unreported_guest_kernel',
  'overcommit.ram_alloc_ratio', 'overcommit.cpu_alloc_ratio', 'placement.prefer_polling_hosts', 'flags.billing_enforced'];
const RAM = 515072;

/** The hosts as each test starts: both ready, heartbeating, healthy; P with 20 GiB of room, R empty. */
async function resetHosts() {
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE host_id IN (${P}, ${R}) AND deleted_at IS NULL`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${P}, ${R})`;
  for (const id of [P, R]) {
    await pg`UPDATE hosts SET state = 'ready', pool = 'general', last_heartbeat = now(), cpu_total = 160, ram_total_mb = ${RAM},
               disk_total_gb = 7000, cpu_allocated = 0, disk_allocated_gb = 0, guest_kernel = ${KERNEL},
               ram_allocated_mb = ${id === P ? RAM - 20480 : 0},
               metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id = ${id}`;
  }
}
const setP = (sql: string) => pg.unsafe(`UPDATE hosts SET ${sql}, last_heartbeat = now() WHERE id = $1`, [P]);

/** A plain create of `cpu` vCPUs (1 GiB each) by `as` (the test org by default): its status and the host it got. */
async function create(cpu: number, as = org, meta?: Record<string, unknown>): Promise<{ status: number; host: string | null; body: any }> {
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id IN (${P}, ${R})`;
  const r = await internalRequest<any>({ orgId: as, apiKeyId: null, role: 'org', orgRole: 'owner' } as any, 'POST', '/',
    { template: templateId, cpu, ram_mb: cpu * 1024, disk_gb: 2 }, undefined, meta as any);
  return { status: r.status, host: r.body?.host_id ?? null, body: r.body };
}
const caps = { maxCpu: 16, maxRamMb: 32768, maxTotalCpu: 1000, maxTotalRamMb: 10_000_000, maxTotalDiskGb: 100_000, inflight: 1000,
  spawnBurst: 1000, spawnRatePerS: 1000, spawnIpBurst: 1000, spawnIpRatePerS: 1000 };
const overrides = (own: Record<string, unknown> = {}, theirs: Record<string, unknown> = {}) => {
  __setConfigValueForTest('limits.org_overrides', { [org]: { ...caps, ...own }, [other]: { ...caps, ...theirs } });
  __resetPreferHostsForTests();
};

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  org = await makeOrg(pg);
  other = await makeOrg(pg);
  templateId = await makeTemplate(pg, { state: 'ready', hostId: null });
  // A platform template built with the guest kernel only P and R boot.
  await pg`UPDATE templates SET org_id = NULL, guest_kernel = ${KERNEL}, manifest_s3_key = ${`templates/${templateId}/manifest.json`} WHERE id = ${templateId}`;
  P = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  R = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET zone = ${ZONE} WHERE id = ${P}`;
});
beforeEach(async () => {
  __resetCreateArrivalsForTest();
  __setConfigValueForTest('flags.browsers_enabled', true);
  __setConfigValueForTest('placement.unreported_guest_kernel', `6.8.0-elsewhere-${process.pid}`);
  __setConfigValueForTest('overcommit.ram_alloc_ratio', 1);
  __setConfigValueForTest('overcommit.cpu_alloc_ratio', 1);
  __setConfigValueForTest('placement.prefer_polling_hosts', false);
  __setConfigValueForTest('flags.billing_enforced', false);
  __setConfigValueForTest('browsers.prefer_hosts', []);
  overrides();
  if (DB_READY) await resetHosts();
});
afterAll(async () => {
  for (const k of CONFIG) __setConfigValueForTest(k, undefined);
  if (DB_READY && org) {
    await pg`DELETE FROM browsers WHERE org_id IN (${org}, ${other})`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id IN (${org}, ${other}))`;
    await pg`DELETE FROM host_commands WHERE host_id IN (${P}, ${R})`;
    await pg`DELETE FROM sandboxes WHERE org_id IN (${org}, ${other})`;
    await pg`DELETE FROM hosts WHERE id IN (${P}, ${R})`;
    await pg`DELETE FROM templates WHERE id = ${templateId}`;
    await cleanupOrg(pg, org);
    await cleanupOrg(pg, other);
  }
  await pg.end();
});

/** One create per size, each on hosts reset first: the host each got. */
async function hostsBySize(sizes: number[], as = org): Promise<Array<string | null>> {
  const out: Array<string | null> = [];
  for (const cpu of sizes) {
    await resetHosts();
    const r = await create(cpu, as);
    expect(r.status, `${cpu} vCPU: ${JSON.stringify(r.body)}`).toBe(201);
    out.push(r.host);
  }
  return out;
}

dbTest('unset (the default): every create is placed as today, on the host the lottery favours', async () => {
  expect(await hostsBySize([1, 2, 4, 8])).toEqual([R, R, R, R]);
}, 60_000);

dbTest('a list with no minimum: creates of 2 vCPUs or more go to the preferred host; a 1 vCPU create does not', async () => {
  overrides({ sandboxPreferHosts: [P] });
  expect(await hostsBySize([1, 2, 4, 8])).toEqual([R, P, P, P]);
}, 60_000);

dbTest('the org\'s minimum decides which creates take it, by id or by zone; one stored under 2 still leaves 1 vCPU alone', async () => {
  overrides({ sandboxPreferHosts: [P], sandboxPreferHostsMinCpu: 4 });
  expect(await hostsBySize([1, 2, 3, 4, 8])).toEqual([R, R, R, P, P]);
  overrides({ sandboxPreferHosts: [`zone:${ZONE}`], sandboxPreferHostsMinCpu: 8 });
  expect(await hostsBySize([4, 8])).toEqual([R, P]);
  overrides({ sandboxPreferHosts: [P], sandboxPreferHostsMinCpu: 1 });
  expect(await hostsBySize([1, 2])).toEqual([R, P]);
}, 60_000);

dbTest('per org: another org\'s creates ignore it, [] turns it off, and a browser create follows its own setting', async () => {
  overrides({ sandboxPreferHosts: [P] });
  expect(await hostsBySize([8], other)).toEqual([R]);
  overrides({ sandboxPreferHosts: [] });
  expect(await hostsBySize([8])).toEqual([R]);
  // The browsers service's create (its own metadata): browsers.prefer_hosts and browserPreferHosts, never this.
  overrides({ sandboxPreferHosts: [P] });
  await resetHosts();
  const brw = await create(2, org, { browser_id: `brw_${ulid()}` });
  expect(brw.status, JSON.stringify(brw.body)).toBe(201);
  expect(brw.host).toBe(R);
}, 60_000);

dbTest('a preferred host that cannot take the create is not a candidate: full, cordoned, draining or unhealthy, the create lands on the other host', async () => {
  overrides({ sandboxPreferHosts: [P] });
  const cases: Array<[string, string]> = [
    ['full', `ram_allocated_mb = ${RAM}`],
    ['cordoned', `metadata = metadata || '{"cordoned":"true"}'::jsonb`],
    ['draining', `state = 'draining'`],
    ['unhealthy (CPU past the refuse line)', `metadata = metadata || '{"cpu_used_pct":99}'::jsonb`],
  ];
  for (const [name, change] of cases) {
    await resetHosts();
    await setP(change);
    const r = await create(8);
    expect(r.status, `${name}: ${JSON.stringify(r.body)}`).toBe(201);
    expect(r.host, name).toBe(R);
  }
}, 60_000);

/** One create per size while another create of the org is in flight in this process (scheduler.ts noteCreateArrival,
 *  what a burst's creates see), each on hosts reset first: the host each got. */
async function hostsBySizeInBurst(sizes: number[]): Promise<Array<string | null>> {
  const inFlight = noteCreateArrival(org);
  try { return await hostsBySize(sizes); } finally { inFlight.end(); }
}

dbTest('sandboxPreferHostsLone: a lone create of any size goes to the preferred host; in a burst only the minimum counts', async () => {
  overrides({ sandboxPreferHosts: [P], sandboxPreferHostsMinCpu: 4, sandboxPreferHostsLone: true });
  // Lone (nothing else of the org in flight): every size, the 1 vCPU shape included.
  expect(await hostsBySize([1, 2, 4, 8])).toEqual([P, P, P, P]);
  // In a burst: placed exactly as without sandboxPreferHostsLone (under the minimum on the lottery's host R).
  expect(await hostsBySizeInBurst([1, 2, 4, 8])).toEqual([R, R, P, P]);
  // Once the other create is over, the next one is lone again.
  expect(await hostsBySize([1])).toEqual([P]);
  // Off (unset or false): a lone create under the minimum is placed as before.
  overrides({ sandboxPreferHosts: [P], sandboxPreferHostsMinCpu: 4 });
  expect(await hostsBySize([1, 2])).toEqual([R, R]);
  overrides({ sandboxPreferHosts: [P], sandboxPreferHostsMinCpu: 4, sandboxPreferHostsLone: false });
  expect(await hostsBySize([1, 2])).toEqual([R, R]);
  // Without a list it does nothing.
  overrides({ sandboxPreferHostsLone: true });
  expect(await hostsBySize([1, 8])).toEqual([R, R]);
}, 60_000);

dbTest('sandboxPreferHostsLone never fences: a lone create with the preferred host full or cordoned lands on the other host', async () => {
  overrides({ sandboxPreferHosts: [P], sandboxPreferHostsLone: true });
  for (const [name, change] of [['full', `ram_allocated_mb = ${RAM}`], ['cordoned', `metadata = metadata || '{"cordoned":"true"}'::jsonb`]] as const) {
    await resetHosts();
    await setP(change);
    const r = await create(1);
    expect(r.status, `${name}: ${JSON.stringify(r.body)}`).toBe(201);
    expect(r.host, name).toBe(R);
  }
}, 60_000);
