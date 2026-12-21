// Browsers prefer hosts (browsers.prefer_hosts, browsers/preferHosts.ts) against a REAL Postgres and the
// REAL sandboxes route, called in-process with the browsers service's own metadata (as service.ts does).
//
// Two ready general hosts: P (preferred in the tests that set it) and R. The free-room lottery is made to
// favour R overwhelmingly (P has 4 GiB of room left, R all of it), so a create that lands on P did so only
// because P was preferred, and a create that lands on R with P preferred did so because P could not take it.
//
// Isolation: int files share one database and run at once, and other files keep ready hosts with room. The
// template carries a guest kernel only these two hosts report, and placement.unreported_guest_kernel (set in
// this process only) makes every other host read as another kernel, so no create here lands elsewhere.
//
// Installs module mocks: run in its own process (scripts/test-files.sh does).
import { afterAll, beforeAll, beforeEach, expect, mock } from 'bun:test';
import { ulid } from 'ulid';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } = await import('../test/factories');
const pg = intPg(4);
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({ ...realInvm, execInvm: async () => ({ ok: true, exit_code: 0, stdout: '', stderr: '' }) }));
const { __setConfigValueForTest, loadConfig } = await import('../config');
const { __resetPreferHostsForTests, wantsFloorFill, preferredHostIds } = await import('./preferHosts');
const { claimPooled } = await import('./warmPool');
const { internalRequest } = await import('../compat/core/dispatch');

const KERNEL = `6.8.0-prefer-${process.pid}`;
const ZONE = `pref-zone-${process.pid}`;
const KEY = `headless/prefer-${process.pid}`;
let org = '', templateId = '', P = '', R = '';
const CONFIG = ['flags.browsers_enabled', 'limits.org_overrides', 'browsers.prefer_hosts', 'browsers.warm_pool_fallback_floor',
  'placement.unreported_guest_kernel', 'overcommit.ram_alloc_ratio', 'overcommit.cpu_alloc_ratio', 'placement.prefer_polling_hosts',
  'flags.billing_enforced'];
const RAM = 515072;

/** The hosts as each test starts: both ready, heartbeating, healthy; P with 4 GiB of room, R empty. */
async function resetHosts() {
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE host_id IN (${P}, ${R}) AND deleted_at IS NULL`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${P}, ${R})`;
  for (const id of [P, R]) {
    await pg`UPDATE hosts SET state = 'ready', pool = 'general', last_heartbeat = now(), cpu_total = 160, ram_total_mb = ${RAM},
               disk_total_gb = 7000, cpu_allocated = 0, disk_allocated_gb = 0, guest_kernel = ${KERNEL},
               ram_allocated_mb = ${id === P ? RAM - 4096 : 0},
               metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id = ${id}`;
  }
}
const setP = (sql: string) => pg.unsafe(`UPDATE hosts SET ${sql}, last_heartbeat = now() WHERE id = $1`, [P]);

/** A browser create (or, with `pool`, a warm-pool fill) as the browsers service sends it: the host it got. */
async function browserCreate(meta: Record<string, unknown> = {}): Promise<{ status: number; host: string | null; body: any }> {
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id IN (${P}, ${R})`;
  const r = await internalRequest<any>({ orgId: org, apiKeyId: null, role: 'org', orgRole: 'owner' } as any, 'POST', '/',
    { template: templateId, cpu: 2, ram_mb: 2048, disk_gb: 2 }, undefined, { browser_id: `brw_${ulid()}`, ...meta } as any);
  return { status: r.status, host: r.body?.host_id ?? null, body: r.body };
}
/** The same create from an ordinary caller: no browsers service metadata. */
async function plainCreate(): Promise<{ status: number; host: string | null }> {
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id IN (${P}, ${R})`;
  const r = await internalRequest<any>({ orgId: org, apiKeyId: null, role: 'org', orgRole: 'owner' } as any, 'POST', '/',
    { template: templateId, cpu: 2, ram_mb: 2048, disk_gb: 2 });
  return { status: r.status, host: r.body?.host_id ?? null };
}
const overrides = (own: Record<string, unknown> = {}) => __setConfigValueForTest('limits.org_overrides', {
  [org]: { maxCpu: 16, maxTotalCpu: 1000, maxTotalRamMb: 10_000_000, maxTotalDiskGb: 100_000, ...own },
});

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg, { state: 'ready', hostId: null });
  // A platform template, as the browser templates are, built with the guest kernel only P and R boot.
  await pg`UPDATE templates SET org_id = NULL, guest_kernel = ${KERNEL}, manifest_s3_key = ${`templates/${templateId}/manifest.json`} WHERE id = ${templateId}`;
  P = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  R = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET zone = ${ZONE} WHERE id = ${P}`;
});
beforeEach(async () => {
  __resetPreferHostsForTests();
  __setConfigValueForTest('flags.browsers_enabled', true);
  __setConfigValueForTest('placement.unreported_guest_kernel', `6.8.0-elsewhere-${process.pid}`);
  __setConfigValueForTest('overcommit.ram_alloc_ratio', 1);
  __setConfigValueForTest('overcommit.cpu_alloc_ratio', 1);
  __setConfigValueForTest('placement.prefer_polling_hosts', false);
  __setConfigValueForTest('flags.billing_enforced', false);
  __setConfigValueForTest('browsers.prefer_hosts', []);
  __setConfigValueForTest('browsers.warm_pool_fallback_floor', 1);
  overrides();
  if (DB_READY) await resetHosts();
});
afterAll(async () => {
  for (const k of CONFIG) __setConfigValueForTest(k, undefined);
  if (DB_READY && org) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM host_commands WHERE host_id IN (${P}, ${R})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await pg`DELETE FROM hosts WHERE id IN (${P}, ${R})`;
    await pg`DELETE FROM templates WHERE id = ${templateId}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

dbTest('unset (the default): a browser create is placed as today, on the host the lottery favours', async () => {
  const r = await browserCreate();
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.host).toBe(R);
}, 30_000);

dbTest('a browser create goes to a preferred host while it has room, named by id or by zone; other creates ignore it', async () => {
  __setConfigValueForTest('browsers.prefer_hosts', [P]);
  const byId = await browserCreate();
  expect(byId.status, JSON.stringify(byId.body)).toBe(201);
  expect(byId.host).toBe(P);
  await resetHosts();
  __setConfigValueForTest('browsers.prefer_hosts', [`zone:${ZONE}`]);
  __resetPreferHostsForTests();
  const byZone = await browserCreate();
  expect(byZone.host).toBe(P);
  // An ordinary sandbox create (no browsers service metadata) ranks nothing.
  await resetHosts();
  const plain = await plainCreate();
  expect(plain.status).toBe(201);
  expect(plain.host).toBe(R);
}, 30_000);

dbTest('one org\'s own list wins over the global one, and its [] turns the preference off for it', async () => {
  overrides({ browserPreferHosts: [P] });
  expect((await browserCreate()).host).toBe(P);
  await resetHosts();
  __setConfigValueForTest('browsers.prefer_hosts', [P]);
  overrides({ browserPreferHosts: [] });
  expect((await browserCreate()).host).toBe(R);
}, 30_000);

dbTest('a preferred host that cannot take the create is not a candidate: full, cordoned, draining or unhealthy, the create lands on the other host', async () => {
  __setConfigValueForTest('browsers.prefer_hosts', [P]);
  const cases: Array<[string, string]> = [
    ['full', `ram_allocated_mb = ${RAM}`],
    ['cordoned', `metadata = metadata || '{"cordoned":"true"}'::jsonb`],
    ['draining', `state = 'draining'`],
    ['unhealthy (CPU past the refuse line)', `metadata = metadata || '{"cpu_used_pct":99}'::jsonb`],
  ];
  for (const [name, change] of cases) {
    await resetHosts();
    await setP(change);
    const r = await browserCreate();
    expect(r.status, `${name}: ${JSON.stringify(r.body)}`).toBe(201);
    expect(r.host, name).toBe(R);
  }
}, 60_000);

dbTest('a warm-pool fill keeping its bucket\'s floor ranks the other hosts first; any other fill ranks the preferred', async () => {
  __setConfigValueForTest('browsers.prefer_hosts', [P]);
  // Here P is the lottery's favourite (R has 4 GiB left): the floor fill lands on R only because it asked.
  const flip = async () => {
    await resetHosts();
    await pg`UPDATE hosts SET ram_allocated_mb = 0 WHERE id = ${P}`;
    await pg`UPDATE hosts SET ram_allocated_mb = ${RAM - 4096} WHERE id = ${R}`;
  };
  await flip();
  const floorFill = await browserCreate({ pool: true, hostFloor: true });
  expect(floorFill.status, JSON.stringify(floorFill.body)).toBe(201);
  expect(floorFill.host).toBe(R);
  // The hint is placement only: the sandbox does not keep it.
  const [s] = await pg`SELECT metadata FROM sandboxes WHERE id = ${floorFill.body.id}`;
  expect(s.metadata.hostFloor).toBeUndefined();
  expect(s.metadata.pool).toBe(true);
  await flip();
  expect((await browserCreate({ pool: true })).host).toBe(P);
  // The floor ranks hosts, it never adds room: with the other host full, a floor fill lands on the preferred one.
  await resetHosts();
  await pg`UPDATE hosts SET ram_allocated_mb = ${RAM} WHERE id = ${R}`;
  const noRoom = await browserCreate({ pool: true, hostFloor: true });
  expect(noRoom.status, JSON.stringify(noRoom.body)).toBe(201);
  expect(noRoom.host).toBe(P);
}, 30_000);

/** A pooled browser of the bucket on `host` (as warmPool.int.test.ts makes them). */
async function pooledOn(host: string, readyAgoS: number): Promise<string> {
  const sandboxId = await makeSandbox(pg, { orgId: org, templateId, hostId: host }, { state: 'running' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ pool: true, browser_id: 'x' })}, auto_stop_minutes = 0 WHERE id = ${sandboxId}`;
  const id = `brw_${ulid()}`;
  const readyAt = new Date(Date.now() - readyAgoS * 1000);
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, pool_key, ready_at, chromium_answered_at, created_at, updated_at, idle_timeout_minutes)
           VALUES (${id}, ${org}, ${sandboxId}, ${KEY}, ${readyAt}, ${readyAt}, now() - interval '5 minutes', now(), 0)`;
  return id;
}
/** A fill's own row, not placed yet (the one wantsFloorFill decides for). */
async function filling(): Promise<string> {
  const id = `brw_${ulid()}`;
  await pg`INSERT INTO browsers (id, org_id, pool_key, created_at, updated_at, idle_timeout_minutes) VALUES (${id}, ${org}, ${KEY}, now(), now(), 0)`;
  return id;
}

dbTest('the floor: a fill keeps it until the bucket has that many pooled browsers off the preferred hosts', async () => {
  await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
  const me = await filling();
  // No preference: never a floor fill.
  expect(await wantsFloorFill(org, me)).toBe(false);
  __setConfigValueForTest('browsers.prefer_hosts', [P]);
  expect(await preferredHostIds(org)).toEqual([P]);
  // Pooled only on the preferred host: the floor (1) is not kept, so this fill keeps it.
  await pooledOn(P, 60);
  await pooledOn(P, 50);
  expect(await wantsFloorFill(org, me)).toBe(true);
  // One off the preferred hosts: kept.
  await pooledOn(R, 40);
  expect(await wantsFloorFill(org, me)).toBe(false);
  __setConfigValueForTest('browsers.warm_pool_fallback_floor', 2);
  expect(await wantsFloorFill(org, me)).toBe(true);
  __setConfigValueForTest('browsers.warm_pool_fallback_floor', 0);
  expect(await wantsFloorFill(org, me)).toBe(false);
}, 30_000);

const fields = () => ({ name: 'mine', metadata: null, idleTimeoutMinutes: 7, idempotencyKey: null, actorKey: null, createdBy: 'user_x',
  sandboxMetadata: {}, createdAt: new Date() });

/** A fill (its own row, as filling() makes it) placed on `host` and ready: what the fill leaves once it is done. */
async function placeFill(id: string, host: string): Promise<void> {
  const sandboxId = await makeSandbox(pg, { orgId: org, templateId, hostId: host }, { state: 'running' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ pool: true, browser_id: id })}, auto_stop_minutes = 0 WHERE id = ${sandboxId}`;
  await pg`UPDATE browsers SET sandbox_id = ${sandboxId}, ready_at = clock_timestamp(), chromium_answered_at = clock_timestamp() WHERE id = ${id}`;
}
/** `n` fills one after another, each placed where wantsFloorFill sends it (the other host R, else P): the decisions. */
async function fills(n: number): Promise<boolean[]> {
  const out: boolean[] = [];
  for (let i = 0; i < n; i++) {
    const me = await filling();
    const floor = await wantsFloorFill(org, me);
    await placeFill(me, floor ? R : P);
    out.push(floor);
  }
  return out;
}
/** The pooled browsers of the bucket on each host now: [on P, on R]. */
async function split(): Promise<[number, number]> {
  const rows = await pg`SELECT s.host_id AS host, count(*)::int AS n FROM browsers b JOIN sandboxes s ON s.id = b.sandbox_id
                         WHERE b.org_id = ${org} AND b.pool_key = ${KEY} AND b.deleted_at IS NULL GROUP BY 1`;
  const on = (h: string) => Number(rows.find((r: any) => r.host === h)?.n ?? 0);
  return [on(P), on(R)];
}

dbTest('an org\'s own floor (browserWarmPoolFallbackFloor) in place of the global one: a share of the bucket waits off the preferred hosts', async () => {
  await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
  __setConfigValueForTest('browsers.prefer_hosts', [P]);
  overrides({ browserWarmPoolFallbackFloor: 3 });
  // A bucket of 6 filled one at a time: the floor's 3 go to the other host first, then the preferred one takes the rest.
  expect(await fills(6)).toEqual([true, true, true, false, false, false]);
  expect(await split()).toEqual([3, 3]);
  // A claim still hands out a preferred-host browser first; the refill after it goes back to the preferred host.
  for (let i = 0; i < 2; i++) expect((await claimPooled(org, KEY, fields()))?.sandboxId).toBeTruthy();
  expect(await split()).toEqual([1, 3]);
  expect(await fills(2)).toEqual([false, false]);
  expect(await split()).toEqual([3, 3]);
  // A burst past the preferred host's (3 there, then 2 of the floor's): the refill tops the floor up to 3, then the
  // preferred host takes the rest. No fill moves between hosts more than the claims took.
  const hosts: string[] = [];
  for (let i = 0; i < 5; i++) {
    const c = await claimPooled(org, KEY, fields());
    const [row] = await pg`SELECT host_id FROM sandboxes WHERE id = ${c!.sandboxId}`;
    hosts.push(row.host_id);
  }
  expect(hosts).toEqual([P, P, P, R, R]);
  expect(await split()).toEqual([0, 1]);
  expect(await fills(5)).toEqual([true, true, false, false, false]);
  expect(await split()).toEqual([3, 3]);
  // The org's own 0 is no floor for it, whatever the global key says; unset, the global key again.
  __setConfigValueForTest('browsers.warm_pool_fallback_floor', 5);
  overrides({ browserWarmPoolFallbackFloor: 0 });
  const me = await filling();
  expect(await wantsFloorFill(org, me)).toBe(false);
  overrides();
  expect(await wantsFloorFill(org, me)).toBe(true);
  // A floor at or above the bucket's size keeps every fill off the preferred host.
  overrides({ browserWarmPoolFallbackFloor: 64 });
  expect(await wantsFloorFill(org, me)).toBe(true);
}, 60_000);

dbTest('fills started together see each other: the floor holds whatever the fills at once', async () => {
  await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
  __setConfigValueForTest('browsers.prefer_hosts', [P]);
  overrides({ browserWarmPoolFallbackFloor: 2 });
  // Six fills at once (browsers.warm_pool_fills goes to 8), none placed yet: the floor's 2 keep it, the other 4 go to P.
  const ids = await Promise.all(Array.from({ length: 6 }, () => filling()));
  const got = await Promise.all(ids.map((id) => wantsFloorFill(org, id)));
  expect(got.filter(Boolean).length).toBe(2);
  // One of them failed before it was placed: it counts no more, so the next fill keeps the floor in its place.
  const kept = ids.filter((_, i) => got[i]);
  await pg`UPDATE browsers SET failed_at = now() WHERE id = ${kept[0]!}`;
  const next = await filling();
  expect(await wantsFloorFill(org, next)).toBe(true);
  // The other landed on the preferred host after all (no room on the others): it is not off them, so the next keeps it.
  await placeFill(kept[1]!, P);
  expect(await wantsFloorFill(org, await filling())).toBe(true);
  // Both floor fills placed off the preferred host: the floor is kept, the next fill goes to the preferred one.
  await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
  __resetPreferHostsForTests();
  const pair = await Promise.all([filling(), filling()]);
  expect(await Promise.all(pair.map((id) => wantsFloorFill(org, id)))).toEqual([true, true]);
  for (const id of pair) await placeFill(id, R);
  expect(await wantsFloorFill(org, await filling())).toBe(false);
}, 30_000);

dbTest('a claim hands out a pooled browser on a preferred host first; the floor on the other host waits for a fallback', async () => {
  await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
  const onR = await pooledOn(R, 120);   // the oldest: the claim's pick without a preference
  const onP = await pooledOn(P, 30);
  __setConfigValueForTest('browsers.prefer_hosts', [P]);
  expect((await claimPooled(org, KEY, fields()))?.id).toBe(onP);
  // The preferred host's are gone: the floor serves the next claim, warm.
  expect((await claimPooled(org, KEY, fields()))?.id).toBe(onR);
  // Without a preference, the oldest first, as before.
  await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
  const oldR = await pooledOn(R, 120);
  await pooledOn(P, 30);
  __setConfigValueForTest('browsers.prefer_hosts', []);
  expect((await claimPooled(org, KEY, fields()))?.id).toBe(oldR);
}, 30_000);
