// The volume retention setting through the real /v1/volumes routes, against a
// real schema (object copies stubbed, no object store):
//
//   - POST creates a block volume with each setting and returns it; a bad one
//     is a 400 that creates nothing; naming it on an explicit shared volume is
//     a 400, and naming it without a type asks for a block volume;
//   - GET and the list return it, and the volume's stored-bytes limit follows it:
//     GET's limits.stored_bytes is the budget a write is held to
//     (assertStoredBudget), at the default limits.vol_never_expire_stored_bytes
//     and after the operator lowers it; max_stored_bytes only lowers it;
//   - the 403 past it names the way out that raises it: a PATCH of
//     max_stored_bytes when that value holds it down (and after that PATCH the
//     same write passes), else a window retention or the operator;
//   - PUT (open-by-name) creates with it; on an existing volume it never
//     changes it: a different one is a 409 retention_mismatch, as a different
//     sync_mode is, and an open without it opens whatever exists; the compare
//     is the mode and a window's numbers, max_stored_bytes only when named;
//     an existing shared volume answers the same 400 as create and PATCH;
//   - PATCH changes it, writes a volume.update audit entry with the old and
//     the new setting before it answers, and drops the volume's retention
//     mark so the next retention run reads it; on a shared volume it is a 400,
//     and a PATCH that names no retention still renames a shared volume.
import { afterAll, beforeAll, expect } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();
const { Hono } = await import('hono');
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { makeHost, makeOrg, cleanupOrg } = await import('../test/factories');

const pg = intPg();
const GIB = 1024 ** 3;
const sha = (c: string) => c.repeat(64).slice(0, 64);
let org = '';
let host = '';
let emptyKey = '';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: org, apiKeyId: 'key_retention_test', userId: null, scopes: null }); await next(); });
const send = (method: string, path: string, body?: unknown) => app.request(`/v1/volumes${path}`, {
  method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const name = (s: string) => `ret-${s}-${process.pid}`;

beforeAll(async () => {
  if (!DB_READY) return;
  const { loadConfig, patchOrgOverride, volLimits } = await import('../config');
  await loadConfig();
  const { volumesRoute } = await import('./volumes');
  app.route('/v1/volumes', volumesRoute);
  const { volS3, volStorageFingerprint, __setVolCopyImpl } = await import('../vol/s3');
  __setVolCopyImpl(async () => {});
  const fp = volStorageFingerprint(volS3()!.cfg);
  org = await makeOrg(pg);
  await patchOrgOverride(org, { set: { volMaxCount: 100 } }, 'volumes.retention.int');
  host = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 12, vol_config_fingerprint = ${fp}, internal_ip = '127.0.0.1', proxy_reachable = true,
             last_heartbeat = now(), metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 3}'::jsonb WHERE id = ${host}`;
  const { recordEmptyImage } = await import('../vol/service');
  const gib = volLimits(org).volNewGiB;
  emptyKey = `vol.empty.${fp}.${gib}`;
  await recordEmptyImage(fp, gib, sha('3'), sha('4'), host);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { __setVolCopyImpl } = await import('../vol/s3');
  __setVolCopyImpl(null);
  await pg`DELETE FROM audit_events WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_retention_marks WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${org})`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg`DELETE FROM region_state WHERE key = ${emptyKey}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${host}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(org, { unset: ['volMaxCount'] }, 'volumes.retention.int').catch(() => {});
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('POST creates a block volume with each setting, GET and the list return it, and the stored-bytes limit follows it', async () => {
  const cases: Array<[string, unknown, number | null]> = [
    ['forever', { mode: 'never_expire' }, 400 * GIB],
    ['forever-capped', { mode: 'never_expire', max_stored_bytes: 2 * GIB }, 2 * GIB],
    ['window', { mode: 'window', days: 30, keep_last: 200 }, null],
    ['default', null, null],
  ];
  for (const [label, retention, stored] of cases) {
    const r = await send('POST', '', { name: name(label), ...(retention === null ? {} : { retention }) });
    const body = await r.json() as any;
    expect(r.status, JSON.stringify(body)).toBe(201);
    expect(body.type).toBe('block');
    expect(body.retention).toEqual(retention);
    const g = await (await send('GET', `/${name(label)}`)).json() as any;
    expect(g.retention).toEqual(retention);
    // Default and window: size x factor 4. never_expire: its own budget.
    expect(g.limits.stored_bytes).toBe(stored ?? g.limits.size_bytes * 4);
    const [row] = await pg`SELECT retention FROM volumes WHERE id = ${body.id}`;
    expect(row!.retention).toEqual(retention);
  }
  const list = await (await send('GET', '?limit=200')).json() as any;
  const byName = new Map(list.volumes.map((v: any) => [v.name, v.retention]));
  expect(byName.get(name('forever'))).toEqual({ mode: 'never_expire' });
  expect(byName.get(name('window'))).toEqual({ mode: 'window', days: 30, keep_last: 200 });
  expect(byName.get(name('default'))).toBeNull();
}, 60_000);

dbTest('a bad setting is a 400 and creates nothing; on a shared volume it is a 400', async () => {
  for (const [label, retention, re] of [
    ['zero-days', { mode: 'window', days: 0, keep_last: 5 }, /retention\.days must be an integer from 1 to 3650/],
    ['no-keep', { mode: 'window', days: 7 }, /retention\.keep_last must be an integer from 1 to 100000/],
    ['huge-budget', { mode: 'never_expire', max_stored_bytes: 401 * GIB }, /max_stored_bytes must be an integer from 1073741824 to 429496729600/],
    ['bad-mode', { mode: 'forever' }, /retention must be null/],
    ['string', 'never_expire', /retention must be null/],
  ] as const) {
    const r = await send('POST', '', { name: name(label), retention });
    const body = await r.json() as any;
    expect(r.status, JSON.stringify(body)).toBe(400);
    expect(body.code).toBe('bad_request');
    expect(body.error ?? body.message).toMatch(re);
  }
  const shared = await send('POST', '', { name: name('shared'), type: 'sharedfs', retention: { mode: 'never_expire' } });
  expect(shared.status).toBe(400);
  expect(((await shared.json()) as any).error).toMatch(/retention applies to Disks only/);
  const [n] = await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${org} AND name LIKE ${'ret-%'} AND name IN ${pg([
    name('zero-days'), name('no-keep'), name('huge-budget'), name('bad-mode'), name('string'), name('shared')])}`;
  expect(n!.n).toBe(0);
}, 60_000);

dbTest('open-by-name: creates with the setting; an existing volume is never changed, a different setting is a 409', async () => {
  const n = name('open');
  const created = await send('PUT', `/${n}`, { retention: { mode: 'never_expire' } });
  expect(created.status, await created.clone().text()).toBe(201);
  expect(((await created.json()) as any).retention).toEqual({ mode: 'never_expire' });
  const same = await send('PUT', `/${n}`, { retention: { mode: 'never_expire' } });
  expect(same.status).toBe(200);
  const without = await send('PUT', `/${n}`, {});
  expect(without.status).toBe(200);
  expect(((await without.json()) as any).retention).toEqual({ mode: 'never_expire' });
  const other = await send('PUT', `/${n}`, { retention: { mode: 'window', days: 7, keep_last: 50 } });
  const body = await other.json() as any;
  expect(other.status).toBe(409);
  expect(body.code).toBe('retention_mismatch');
  expect(body.retention).toEqual({ mode: 'never_expire' });
  expect(body.requested).toEqual({ mode: 'window', days: 7, keep_last: 50 });
  const [row] = await pg`SELECT retention FROM volumes WHERE org_id = ${org} AND name = ${n}`;
  expect(row!.retention).toEqual({ mode: 'never_expire' });

  // max_stored_bytes counts only when the open names it: an operator's raised budget breaks no fixed open.
  expect((await send('PATCH', `/${n}`, { retention: { mode: 'never_expire', max_stored_bytes: 2 * GIB } })).status).toBe(200);
  const fixed = await send('PUT', `/${n}`, { retention: { mode: 'never_expire' } });
  expect(fixed.status).toBe(200);
  expect(((await fixed.json()) as any).retention).toEqual({ mode: 'never_expire', max_stored_bytes: 2 * GIB });
  expect((await send('PUT', `/${n}`, { retention: { mode: 'never_expire', max_stored_bytes: 2 * GIB } })).status).toBe(200);
  const other3 = await send('PUT', `/${n}`, { retention: { mode: 'never_expire', max_stored_bytes: 3 * GIB } });
  expect(other3.status).toBe(409);
  expect(((await other3.json()) as any).code).toBe('retention_mismatch');
  // The other direction: a volume with no budget of its own, opened naming one.
  const m = name('open-nomax');
  expect((await send('PUT', `/${m}`, { retention: { mode: 'never_expire' } })).status).toBe(201);
  const named = await send('PUT', `/${m}`, { retention: { mode: 'never_expire', max_stored_bytes: 2 * GIB } });
  expect(named.status).toBe(409);
  expect(((await named.json()) as any).retention).toEqual({ mode: 'never_expire' });

  // An existing shared volume: the same 400 as create and PATCH, not a 409 that points to PATCH.
  const { newVolumeId } = await import('../vol/paths');
  const sid = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, fs_type)
           VALUES (${sid}, ${org}, ${name('shared-open')}, 'vol', 'vold', 'volume', 'available', 10, ${10 * GIB}, 'sharedfs')`;
  const so = await send('PUT', `/${name('shared-open')}`, { retention: { mode: 'never_expire' } });
  const sob = await so.json() as any;
  expect(so.status).toBe(400);
  expect(sob.code).toBe('bad_request');
  expect(sob.error).toMatch(/retention applies to Disks only/);
  expect((await send('PUT', `/${name('shared-open')}`, {})).status).toBe(200);
}, 60_000);

dbTest('PATCH changes the setting, writes the audit entry, and drops the retention mark; a shared volume refuses it', async () => {
  const n = name('patch');
  const made = await send('POST', '', { name: n, retention: { mode: 'never_expire' } });
  const vol = await made.json() as any;
  expect(made.status).toBe(201);
  await pg`INSERT INTO volume_retention_marks (volume_id, visited_at, next_at) VALUES (${vol.id}, now(), now() + interval '1 day')`;
  const p = await send('PATCH', `/${n}`, { retention: { mode: 'window', days: 7, keep_last: 50 } });
  const pb = await p.json() as any;
  expect(p.status, JSON.stringify(pb)).toBe(200);
  expect(pb.retention).toEqual({ mode: 'window', days: 7, keep_last: 50 });
  // Recorded before the answer (sync), not in the buffer: read before any flush.
  const early = await pg`SELECT metadata FROM audit_events WHERE org_id = ${org} AND action = 'volume.update' AND resource_id = ${vol.id}`;
  expect(early.map((e: any) => e.metadata.retention)).toEqual([{ from: { mode: 'never_expire' }, to: { mode: 'window', days: 7, keep_last: 50 } }]);
  expect(((await (await send('GET', `/${n}`)).json()) as any).retention).toEqual({ mode: 'window', days: 7, keep_last: 50 });
  const [mark] = await pg`SELECT count(*)::int AS n FROM volume_retention_marks WHERE volume_id = ${vol.id}`;
  expect(mark!.n).toBe(0);
  const { flushAudit } = await import('../audit');
  await flushAudit();
  const entries = await pg`SELECT metadata FROM audit_events WHERE org_id = ${org} AND action = 'volume.update' AND resource_id = ${vol.id}`;
  expect(entries.map((e: any) => e.metadata.retention)).toEqual([{ from: { mode: 'never_expire' }, to: { mode: 'window', days: 7, keep_last: 50 } }]);

  // The same setting again changes nothing and writes no entry; null goes back to the default.
  expect((await send('PATCH', `/${n}`, { retention: { mode: 'window', days: 7, keep_last: 50 } })).status).toBe(200);
  const back = await send('PATCH', `/${n}`, { retention: null });
  expect(((await back.json()) as any).retention).toBeNull();
  await flushAudit();
  const after = await pg`SELECT metadata FROM audit_events WHERE org_id = ${org} AND action = 'volume.update' AND resource_id = ${vol.id} ORDER BY created_at`;
  expect(after.map((e: any) => e.metadata.retention)).toEqual([
    { from: { mode: 'never_expire' }, to: { mode: 'window', days: 7, keep_last: 50 } },
    { from: { mode: 'window', days: 7, keep_last: 50 }, to: null },
  ]);

  const bad = await send('PATCH', `/${n}`, { retention: { mode: 'window', days: 7, keep_last: 0 } });
  expect(bad.status).toBe(400);

  const { newVolumeId } = await import('../vol/paths');
  const sharedId = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, fs_type)
           VALUES (${sharedId}, ${org}, ${name('shared-patch')}, 'vol', 'vold', 'volume', 'available', 10, ${10 * GIB}, 'sharedfs')`;
  const s = await send('PATCH', `/${sharedId}`, { retention: { mode: 'never_expire' } });
  expect(s.status).toBe(400);
  expect(((await s.json()) as any).error).toMatch(/retention applies to Disks only/);
  expect((await send('PATCH', `/${sharedId}`, { retention: null })).status).toBe(200);
  // A PATCH that names no retention is not held to block volumes: the shared volume is renamed.
  const renamed = await send('PATCH', `/${sharedId}`, { name: name('shared-renamed') });
  expect(renamed.status, await renamed.clone().text()).toBe(200);
  expect(((await renamed.json()) as any).name).toBe(name('shared-renamed'));
}, 60_000);

/** A block volume of `sizeGb` GiB with `retention`, storing `uniqueBytes` (swept now: no growth since). */
async function block(label: string, sizeGb: number, retention: unknown, uniqueBytes = 0): Promise<string> {
  const { newVolumeId } = await import('../vol/paths');
  const id = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, fs_type,
             unique_bytes, swept_at, retention)
           VALUES (${id}, ${org}, ${name(label)}, 'vol', 'vold', 'volume', 'available', ${sizeGb}, ${sizeGb * GIB}, ${'d'.repeat(64)}, 2, 'block',
             ${uniqueBytes}, now(), ${retention === null ? null : pg.json(retention as any)})`;
  return id;
}
const record = async (id: string) => {
  const { db } = await import('../db/client');
  const { volumes } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  return (await db.select().from(volumes).where(eq(volumes.id, id)))[0]!;
};
const refusal = (p: Promise<unknown>) => p.then(() => null, (e: any) => ({ status: e.status, code: e.code, message: e.message as string, extra: e.extra }));
/** The org's own stored-bytes budget out of the way (0: none), so only the volume's is judged. */
async function withoutOrgBudget(f: () => Promise<void>): Promise<void> {
  const { patchOrgOverride } = await import('../config');
  await patchOrgOverride(org, { set: { volMaxStoredGiB: 0 } }, 'volumes.retention.int');
  try { await f(); } finally { await patchOrgOverride(org, { unset: ['volMaxStoredGiB'] }, 'volumes.retention.int'); }
}
/**
 * GET's limits.stored_bytes, and what assertStoredBudget does at it: storing
 * exactly that, a write of 0 more bytes passes and one of 1 more is refused
 * with that max.
 */
async function enforced(id: string) {
  const { assertStoredBudget } = await import('../vol/service');
  const g = await (await send('GET', `/${id}`)).json() as any;
  const budget = g.limits.stored_bytes as number;
  await pg`UPDATE volumes SET unique_bytes = ${budget} WHERE id = ${id}`;
  expect(await refusal(assertStoredBudget(await record(id), 0))).toBeNull();
  const r = await refusal(assertStoredBudget(await record(id), 1));
  expect(r).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'stored_bytes', scope: 'volume', max: budget } });
  return { budget, refused: r! };
}
/**
 * The way out a stored_bytes refusal names: 'raise' (raise max_stored_bytes up
 * to the platform limit, or remove it), 'remove' (it is at or past that limit:
 * remove it), with `without` the budget without it; 'operator'; or 'wait'.
 */
function expectWayOut(r: { message: string; extra: any }, way: 'raise' | 'remove' | 'operator' | 'wait', without?: number, ceiling = 400 * GIB) {
  if (way === 'wait') {
    expect(r.message).toContain('wait for retention');
    expect(r.extra.retention).toBeUndefined();
    expect(r.extra.max_without_max_stored_bytes).toBeUndefined();
    return;
  }
  expect(r.extra.retention).toBe('never_expire');
  expect(r.message).not.toContain('wait for retention');
  if (way === 'raise' || way === 'remove') {
    expect(r.message).toContain(way === 'raise'
      ? `Raise retention.max_stored_bytes (at most ${ceiling}) or remove it with PATCH (without it the budget is ${without})`
      : `Remove retention.max_stored_bytes with PATCH (without it the budget is ${without})`);
    expect(r.message).not.toContain('ask the operator');
    expect(r.extra.max_without_max_stored_bytes).toBe(without);
  } else {
    expect(r.message).toContain('Set a window retention (the next retention run expires the commits outside it), or ask the operator (limits.vol_never_expire_stored_bytes)');
    expect(r.message).not.toContain('max_stored_bytes with PATCH');
    expect(r.extra.max_without_max_stored_bytes).toBeUndefined();
  }
}

dbTest('limits.stored_bytes is the budget a write is held to, in each case, and drops at once when the operator lowers limits.vol_never_expire_stored_bytes', async () => {
  const { __setConfigValueForTest, K } = await import('../config');
  // label, size GiB, retention; then, at the default 400 GiB and at 100 GiB: the budget in GiB and the way out the refusal names.
  type Way = 'raise' | 'remove' | 'operator' | 'wait';
  const cases: Array<[string, number, unknown, [number, Way], [number, Way]]> = [
    ['b-small-max', 10, { mode: 'never_expire', max_stored_bytes: 300 * GIB }, [300, 'raise'], [100, 'operator']],
    ['b-large-max', 50, { mode: 'never_expire', max_stored_bytes: 300 * GIB }, [300, 'raise'], [200, 'operator']],
    // At 100 GiB its 150 GiB is past the setting: a PATCH can only remove it.
    ['b-large-small-max', 50, { mode: 'never_expire', max_stored_bytes: 150 * GIB }, [150, 'raise'], [150, 'remove']],
    ['b-large', 50, { mode: 'never_expire' }, [400, 'operator'], [200, 'operator']],
    ['b-small', 10, { mode: 'never_expire' }, [400, 'operator'], [100, 'operator']],
    ['b-window', 50, { mode: 'window', days: 30, keep_last: 200 }, [200, 'wait'], [200, 'wait']],
    ['b-default', 50, null, [200, 'wait'], [200, 'wait']],
  ];
  await withoutOrgBudget(async () => {
    const ids = new Map<string, string>();
    for (const [label, size, retention] of cases) ids.set(label, await block(label, size, retention));
    // The budget without max_stored_bytes: the larger of the setting and size x 4.
    const without = (size: number, setting: number) => Math.max(setting, size * 4) * GIB;
    for (const [label, size, , [gib, way]] of cases) {
      const { budget, refused } = await enforced(ids.get(label)!);
      expect(budget, label).toBe(gib * GIB);
      expectWayOut(refused, way, without(size, 400));
    }
    __setConfigValueForTest(K.VOL_NEVER_EXPIRE_STORED_BYTES, 100 * GIB);
    try {
      for (const [label, size, , , [gib, way]] of cases) {
        const { budget, refused } = await enforced(ids.get(label)!);
        expect(budget, label).toBe(gib * GIB);
        expectWayOut(refused, way, without(size, 100), 100 * GIB);
      }
    } finally {
      __setConfigValueForTest(K.VOL_NEVER_EXPIRE_STORED_BYTES, undefined);
    }
  });
}, 60_000);

dbTest('a 200 GiB never_expire volume at its 400 GiB max_stored_bytes: the 403 names the PATCH that removes the value, and after it the same write passes', async () => {
  const { assertStoredBudget } = await import('../vol/service');
  await withoutOrgBudget(async () => {
    // size x 4 = 800 GiB; max_stored_bytes 400 GiB holds the budget down, and the volume stores 400 GiB.
    const id = await block('p1', 200, { mode: 'never_expire', max_stored_bytes: 400 * GIB }, 400 * GIB);
    expect(((await (await send('GET', `/${id}`)).json()) as any).limits.stored_bytes).toBe(400 * GIB);
    const r = await refusal(assertStoredBudget(await record(id), GIB));
    expect(r).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'stored_bytes', scope: 'volume', max: 400 * GIB, bytes: 400 * GIB } });
    // 400 GiB is the platform limit: no PATCH raises the value, removing it gives 800 GiB.
    expectWayOut(r!, 'remove', 800 * GIB);
    const p = await send('PATCH', `/${id}`, { retention: { mode: 'never_expire' } });
    expect(p.status, await p.clone().text()).toBe(200);
    expect(((await (await send('GET', `/${id}`)).json()) as any).limits.stored_bytes).toBe(800 * GIB);
    expect(await refusal(assertStoredBudget(await record(id), GIB))).toBeNull();
  });
}, 60_000);

dbTest('a volume the sweep has not measured for 36 h counts at most its size of growth since, and is held to its budget again once measured', async () => {
  const { assertStoredBudget, storedBytesEstimate } = await import('../vol/service');
  const r = await send('POST', '', { name: name('unmeasured') });
  const body = await r.json() as any;
  expect(r.status, JSON.stringify(body)).toBe(201);
  const id = body.id as string;
  const size = body.limits?.size_bytes ?? (await (await send('GET', `/${id}`)).json() as any).limits.size_bytes;
  const budget = (await (await send('GET', `/${id}`)).json() as any).limits.stored_bytes as number;
  // Measured at 10 GiB, then days of rewrites: raw uploads far past the budget.
  const raw = budget * 3;
  // On the volume's own first commit (the uploads row is kept by a trigger on volume_commits).
  const [c] = await pg`SELECT id FROM volume_commits WHERE volume_id = ${id} ORDER BY created_at LIMIT 1`;
  await pg`DELETE FROM volume_commit_uploads WHERE volume_id = ${id}`;
  await pg`INSERT INTO volume_commit_uploads (commit_id, volume_id, created_at, uploaded_bytes)
           VALUES (${c!.id}, ${id}, now() - interval '1 hour', ${raw})`;
  try {
    await withoutOrgBudget(async () => {
      // Measured an hour ago: every uploaded byte counts, and the write is refused as before.
      await pg`UPDATE volumes SET unique_bytes = ${10 * GIB}, swept_at = now() - interval '2 hours' WHERE id = ${id}`;
      expect(await storedBytesEstimate(await record(id))).toBe(10 * GIB + raw);
      expect(await refusal(assertStoredBudget(await record(id), 1))).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'stored_bytes', scope: 'volume' } });
      // Unmeasured for two days (its org's sweep stopped): at most its size of growth, and the write passes.
      await pg`UPDATE volumes SET swept_at = now() - interval '48 hours' WHERE id = ${id}`;
      expect(await storedBytesEstimate(await record(id))).toBe(10 * GIB + size);
      expect(await refusal(assertStoredBudget(await record(id), GIB))).toBeNull();
      // GET shows the same figure the budget judges.
      const g = await (await send('GET', `/${id}`)).json() as any;
      expect(g.usage.stored_bytes).toBe(10 * GIB + size);
      // Never swept and created two days ago: the same.
      await pg`UPDATE volumes SET unique_bytes = 0, swept_at = NULL, created_at = now() - interval '48 hours' WHERE id = ${id}`;
      expect(await storedBytesEstimate(await record(id))).toBe(size);
    });
  } finally {
    await pg`DELETE FROM volume_commit_uploads WHERE volume_id = ${id}`;
  }
}, 60_000);
