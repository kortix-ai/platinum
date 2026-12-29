// The rows the store gets for real visits: over the real routes, proxy and
// Postgres (apps/testRig.ts), deployed, moved to a new release, asleep and
// static. With a store to test against (testStore.ts) they go through it too.
// Run: bun test src/telemetry/requests.int.test.ts
import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, setSystemTime } from 'bun:test';
import { ulid } from 'ulid';
import { DB_READY, dbTest, intPg } from '../test/integration';

const offered: any[] = [];
const realStore = { ...(await import('./store')) };
mock.module('./store', () => ({ ...realStore, telemetryOn: () => true }));
mock.module('./client', () => ({ markLost: () => true, offer: (kind: string, rows: any[]) => { if (kind === 'requests') offered.push(...rows); return rows.length; } }));
const { haveStore, storeTest, testStore } = await import('./testStore');
const { openAppSocket, Rig, serveAppSockets } = await import('../apps/testRig');
const { flushRequestCounts } = await import('./requests');
const { memoryStorage } = await import('../apps/siteStorage.fixture');
const { __setSiteStorageForTests } = await import('../apps/siteStore');
const { files, tarball } = await import('../apps/siteTar.fixture');
const { uploadKey } = await import('../apps/siteUpload');

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
const mem = memoryStorage();
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  __setSiteStorageForTests(mem);
  Object.assign((await import('../apps/worker')).TUNING, { pollMs: 60, drainMs: 200, healthMaxMs: 1500, leaseMs: 3000 });
});
afterAll(async () => { if (DB_READY) await rig.down(); __setSiteStorageForTests(null); await pg.end(); });
beforeEach(async () => { await flushRequestCounts(); offered.length = 0; });

const counted = async () => { offered.length = 0; await flushRequestCounts(); return offered; };

dbTest('each release under its own number and VM; the checks that let it go live are no visits', async () => {
  const a = await rig.create('web:1', 'v1');
  const first = await rig.ended(a.d);
  expect(first.status).toBe('live');
  expect(await counted()).toEqual([]);
  for (let i = 0; i < 40; i++) expect((await rig.visit(a.slug)).status).toBe(200);
  rig.answers.set('v1', { status: 500 });
  for (let i = 0; i < 10; i++) expect((await rig.visit(a.slug)).status).toBe(500);
  rig.answers.clear();
  const of = { org_id: rig.org, app_id: a.id, kind: 'http', answered_by: 'app' };
  expect(await counted()).toMatchObject([
    { ...of, sandbox_id: first.sandbox_id, release: 1, status: 200, requests: 40 },
    { ...of, sandbox_id: first.sandbox_id, release: 1, status: 500, requests: 10 },
  ]);
  const second = await rig.ended(await rig.deploy(a.id, 'web:2'));
  expect(second.status).toBe('live');
  await counted();
  expect((await rig.visit(a.slug)).status).toBe(200);
  expect(await counted()).toMatchObject([{ ...of, sandbox_id: second.sandbox_id, release: 2, status: 200, requests: 1 }]);
  await rig.call('DELETE', `/${a.id}`);
});

dbTest('of two VMs, a visit the first did not take is one visit, of the one that answered', async () => {
  const a = await rig.create('web:1', 'v1', { replicas: 2 });
  await rig.ended(a.d);
  const vms = await rig.until('two VMs', async () => {
    const v = (await rig.call('GET', `/${a.id}`)).body.vms as { id: string; state: string; health: string }[];
    return v.length === 2 && v.every((x) => x.state === 'running' && x.health === 'healthy') && v.map((x) => x.id);
  });
  rig.edgeSays.set(vms[0]!, 'not-running');
  // Until the one that is gone is picked first; then this process sends nobody there for a while.
  const { isShunned } = await import('../apps/spread');
  await rig.until('a visit to the VM that is gone', async () => { await counted(); expect((await rig.visit(a.slug)).status).toBe(200); return isShunned(vms[0]!, 8080); });
  expect(await counted()).toMatchObject([{ app_id: a.id, sandbox_id: vms[1], status: 200, answered_by: 'app', requests: 1 }]);
  rig.edgeSays.clear();
  await rig.call('DELETE', `/${a.id}`);
});

dbTest('a visit that wakes the app is a wake, and the next one is not', async () => {
  const a = await rig.create('web:1', 'v1', { sleep_after_minutes: 5 });
  const { sandbox_id: vm } = await rig.ended(a.d);
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${vm}`;
  (await import('../previewRouteCache')).routeCache.clear();
  await counted();
  expect((await rig.visit(a.slug)).status).toBe(200);
  expect(await counted()).toMatchObject([{ app_id: a.id, kind: 'wake', status: 200, requests: 1 }]);
  (await import('../previewRouteCache')).routeCache.clear();
  expect((await rig.visit(a.slug)).status).toBe(200);
  expect(await counted()).toMatchObject([{ kind: 'http', requests: 1 }]);
  await rig.call('DELETE', `/${a.id}`);
});

dbTest('WebSockets: opened and refused, their messages both ways, and how many are open', async () => {
  const a = await rig.create('web:1', 'v1');
  const { sandbox_id: vm } = await rig.ended(a.d);
  await rig.settled(a.id); // it is live a moment before its route is forgotten, which closes a socket that is just opening
  await counted();
  const srv = await serveAppSockets();
  try {
    const [one, two] = [await openAppSocket(srv.port!, a.slug), await openAppSocket(srv.port!, a.slug)];
    await one.echo('hello'); await one.echo('grüß'); await two.echo('x');
    const of = { app_id: a.id, sandbox_id: vm, release: 1, kind: 'websocket' };
    expect(await counted()).toMatchObject([{ ...of, answered_by: 'app', status: 101, requests: 2, messages: 6, bytes_in: 12, bytes_out: 12, sockets_open: 2 }]);
    expect(await counted()).toMatchObject([{ ...of, status: 101, requests: 0, messages: 0, sockets_open: 2 }]);
    // Its owner turns its visitors away: open ones are closed, and one turned away is no visit.
    await rig.call('PATCH', `/${a.id}`, { access_mode: 'token', access_secret: ['made', 'up', 'for', 'this', 'test'].join('-') });
    await rig.until('both to close', async () => one.closed && two.closed);
    await expect(openAppSocket(srv.port!, a.slug)).rejects.toThrow();
    expect(await counted()).toMatchObject([{ ...of, status: 101, requests: 0, sockets_open: 0 }]);
    await rig.call('PATCH', `/${a.id}`, { access_mode: 'public' });
    rig.answers.set('v1', { down: true });
    await expect(openAppSocket(srv.port!, a.slug)).rejects.toThrow();
    rig.answers.clear();
    expect(await counted()).toMatchObject([{ ...of, answered_by: 'platform', status: 502, requests: 1 }]);
  } finally { await srv.stop(true); }
  await rig.call('DELETE', `/${a.id}`);
});

dbTest('a static site has no VM, and its bytes are those its answers say they have', async () => {
  const key = uploadKey(rig.org, ulid());
  mem.objects.set(key, tarball(files({ 'index.html': 'hello' })));
  const slug = rig.slug();
  const r = await rig.call('POST', '/', { slug, source: { kind: 'static', bundle_s3_key: key } });
  expect(r.status).toBe(201);
  expect((await rig.ended(r.body.deployment.id)).status).toBe('live');
  await counted();
  expect(await (await rig.request(slug, '/')).text()).toBe('hello');
  await rig.request(slug, '/', { method: 'HEAD' });
  expect((await rig.request(slug, '/none')).status).toBe(404);
  const of = { app_id: r.body.id, sandbox_id: '', release: 1, kind: 'static', answered_by: 'app', bytes_in: 0 };
  expect(await counted()).toMatchObject([{ ...of, status: 200, requests: 2, bytes_out: 5 }, { ...of, status: 404, requests: 1 }]);
  await rig.call('DELETE', `/${r.body.id}`);
});

storeTest('the rows add up in the store: visits, bytes, and latency within a tenth; one that arrives twice counts once', async () => {
  if (!DB_READY || !haveStore) return;
  const store = await testStore();
  try {
    const { bucketMs, Visit } = await import('./requests');
    const to = { orgId: 'org_a', sbxId: 'sbx_1', state: 'running', autoResume: false, release: 3, appAccess: { appId: 'app_a' } };
    const real = performance.now;
    await counted();
    for (let flush = 1; flush <= 2; flush++) {
      for (let ms = 1; ms <= 100; ms++) {
        const v = new Visit();
        v.to = to; v.byApp = ms % 10 !== 0; v.bytesOut = 10;
        const at = real.call(performance);
        performance.now = () => at + ms;
        v['start' as never] = at as never;
        v.answered(v.byApp ? 200 : 503);
        performance.now = real;
      }
      const rows = (await counted()).map((r, row) => ({ ...r, writer: 'w', flush, row }));
      await store.insert('requests', rows);
      await store.insert('requests', rows.map((r) => ({ ...r }))); // its answer was lost: sent again
    }
    const [sum] = await store.rows(`SELECT toUInt32(sum(requests)) AS visits, toUInt32(sumIf(requests, answered_by = 'platform' AND status = 503)) AS unanswered,
      toUInt32(sum(bytes_out)) AS bytes, sumMap(bucket, bucket_count) AS latency FROM app_requests FINAL WHERE org_id = 'org_a' AND app_id = 'app_a'`);
    expect(sum).toMatchObject({ visits: 200, unanswered: 20, bytes: 2000 });
    const [buckets, counts] = sum.latency as [number[], (string | number)[]];
    let seen = 0;
    const p95 = bucketMs(buckets.find((_, i) => (seen += Number(counts[i])) >= 190)!);
    expect(Math.abs(p95 - 95) / 95).toBeLessThan(0.1);
  } finally { await store.stop(); }
});

storeTest('open WebSockets in the store: the last each process said of a VM, for 30 seconds from when it was so', async () => {
  if (!DB_READY || !haveStore) return;
  const store = await testStore();
  try {
    const { Visit } = await import('./requests');
    const zero = Math.floor(Date.now() / 1000) * 1000 - 120_000;
    /** The rows of a process that has these open at `s` seconds. */
    const saysAt = async (s: number, writer: string, flush: number, vms: string[]) => {
      const held = vms.map((sbxId) => {
        const v = new Visit(true);
        v.to = { orgId: 'org_a', sbxId, state: 'running', autoResume: false, release: 3, appAccess: { appId: 'app_a' } };
        v.opened();
        return v;
      });
      setSystemTime(new Date(zero + s * 1000));
      const rows = (await counted()).map((r, row) => ({ ...r, writer, flush, row }));
      setSystemTime();
      for (const v of held) v.sent();
      await counted();
      return rows;
    };
    const openAt = async (s: number) => {
      const at = `toDateTime(${zero / 1000 + s}, 'UTC')`;
      const [now] = await store.rows(`SELECT toUInt32(sum(n)) AS open FROM (
        SELECT argMax(sockets_open, flush) AS n FROM app_requests FINAL
        WHERE org_id = 'org_a' AND app_id = 'app_a' AND kind = 'websocket' AND status = 101
          AND minute >= ${at} - INTERVAL 2 MINUTE AND open_at >= ${at} - INTERVAL 30 SECOND AND open_at <= ${at}
        GROUP BY writer, sandbox_id, release)`);
      return now.open;
    };
    await counted();
    // One process, at 0 s, and then no more word of it.
    const gone = await saysAt(0, 'gone', 1, ['sbx_1', 'sbx_1', 'sbx_2']);
    // The one that takes its place: the second thing it says arrives before the first.
    const [first, second] = [await saysAt(20, 'new', 1, ['sbx_1']), await saysAt(35, 'new', 2, ['sbx_1', 'sbx_2', 'sbx_2'])];
    await store.insert('requests', gone);
    expect([await openAt(0), await openAt(30), await openAt(31)]).toEqual([3, 3, 0]);
    await store.insert('requests', second);
    await store.insert('requests', first);
    expect([await openAt(19), await openAt(20), await openAt(30), await openAt(31)]).toEqual([3, 4, 4, 1]);
    expect([await openAt(35), await openAt(65), await openAt(66)]).toEqual([3, 3, 0]);
    // What waited on a disk for a minute and arrives now is as old as when it was said.
    await store.insert('requests', await saysAt(10, 'late', 1, ['sbx_1']));
    expect([await openAt(40), await openAt(41), await openAt(66)]).toEqual([4, 3, 0]);
  } finally { setSystemTime(); await store.stop(); }
});
