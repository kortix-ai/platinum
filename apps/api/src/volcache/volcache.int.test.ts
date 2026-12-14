// Volume caches (/v1/caches) through the real routes against a real schema.
// The object store is stubbed (copies succeed and are counted), so what is
// proved is the control plane's part: who may do what, what a save and a
// restore make, what is evicted and when, and that an entry's own volume is
// out of reach of the volume API.
process.env.PT_S3_BUCKET ??= 'volcache-test';
process.env.PT_S3_ENDPOINT ??= 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY ??= 'test';
process.env.PT_S3_SECRET_KEY ??= 'test';

import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const pg = intPg();
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const sha = (c: string) => c.repeat(64).slice(0, 64);
let ORG_A = '', ORG_B = '', ORG_OFF = '', hostId = '', fp = '';
const orgs: string[] = [];
const emptyKeys: string[] = [];
let copies = 0;

// The auth each request carries: set per test.
let AUTH: any = null;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', AUTH); await next(); });
const as = (orgId: string, scopes?: string[]) => {
  AUTH = { role: 'org', orgId, orgRole: 'owner', apiKeyId: 'key_test', userId: null, ...(scopes ? { scopes } : {}) };
};
const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

/** A block volume of `orgId` whose head commit holds `logical` bytes of files. */
async function sourceVolume(orgId: string, logical: number, name?: string) {
  const { newCommitId, newVolumeId } = await import('../vol/paths');
  const id = newVolumeId();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format,
                                commit_seq, durable_seq, sync_mode, gateway_host_id, region, logical_bytes, file_count)
           VALUES (${id}, ${orgId}, ${name ?? `src-${id.slice(-12).toLowerCase()}`}, 'vol', 'vold', 'volume', 'available', 10, ${10 * GIB}, ${fp}, 2,
                   1, 1, 'drive', ${hostId}, 'test-dc', ${logical}, 1234)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, meta_flushed, logical_bytes, file_count)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'api', 'system', ${sha('5')}, ${sha('6')}, ${10 * GIB}, true, true, ${logical}, 1234)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head };
}

async function save(orgId: string, ns: string, key: string, vol: string, extra: Record<string, unknown> = {}) {
  as(orgId);
  return call('POST', '/v1/caches', { namespace: ns, key, volume: vol, ...extra });
}
let nameSeq = 0;
const freshName = () => `r-${Date.now().toString(36)}-${++nameSeq}`;

beforeAll(async () => {
  if (!DB_READY) return;
  const { volS3, volStorageFingerprint, __setVolCopyImpl } = await import('../vol/s3');
  __setVolCopyImpl(async () => { copies += 1; });
  const s3 = volS3()!;
  s3.client = {
    write: async () => {}, delete: async () => {},
    file: () => ({
      arrayBuffer: async () => { throw Object.assign(new Error('not found'), { code: 'NoSuchKey' }); },
      stat: async () => { throw Object.assign(new Error('not found'), { code: 'NoSuchKey' }); },
    }),
    list: async () => ({ contents: [] }),
  } as any;
  fp = volStorageFingerprint(s3.cfg);
  hostId = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  await pg`UPDATE hosts SET vol_v = 16, vol_config_fingerprint = ${fp}, internal_ip = '127.0.0.1', proxy_reachable = true,
             last_heartbeat = now(), metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 3}'::jsonb WHERE id = ${hostId}`;
  ORG_A = await makeOrg(pg); ORG_B = await makeOrg(pg); ORG_OFF = await makeOrg(pg);
  orgs.push(ORG_A, ORG_B, ORG_OFF);
  const { K, patchOrgOverride, setConfig, volLimits } = await import('../config');
  // No image to grow in a stubbed store.
  await setConfig(K.VOL_FORK_GROW, false, 'volcache.int');
  for (const o of [ORG_A, ORG_B]) await patchOrgOverride(o, { set: { cacheMaxGiB: 1, volMaxCount: 50 } }, 'volcache.int');
  await patchOrgOverride(ORG_OFF, { set: { volMaxCount: 50 } }, 'volcache.int');
  const { recordEmptyImage } = await import('../vol/service');
  for (const gib of new Set([volLimits(ORG_A).volNewGiB, volLimits(ORG_A).volMaxGiB])) {
    await recordEmptyImage(fp, gib, sha('3'), sha('4'), hostId);
    emptyKeys.push(`vol.empty.${fp}.${gib}`);
  }
  const { volumesRoute } = await import('../api/volumes');
  const { cachesRoute } = await import('../api/caches');
  app.route('/v1/volumes', volumesRoute);
  app.route('/v1/caches', cachesRoute);
}, 60_000);

beforeEach(() => { copies = 0; });

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const { __setVolCopyImpl } = await import('../vol/s3');
  __setVolCopyImpl(null);
  const { K, patchOrgOverride } = await import('../config');
  await pg`DELETE FROM app_config WHERE key = ${K.VOL_FORK_GROW}`.catch(() => {});
  for (const k of emptyKeys) await pg`DELETE FROM app_config WHERE key = ${k}`.catch(() => {});
  for (const o of orgs) {
    await patchOrgOverride(o, { unset: ['cacheMaxGiB', 'volMaxCount'] }, 'volcache.int').catch(() => {});
    await pg`DELETE FROM volume_cache_entries WHERE org_id = ${o}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${o}`;
    await pg`DELETE FROM volume_commits WHERE org_id = ${o}`;
    await pg`DELETE FROM volumes WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`.catch(() => {});
  await pg.end();
});

dbTest('an org without the grant sees no route at all', async () => {
  const src = await sourceVolume(ORG_OFF, 10 * MIB);
  as(ORG_OFF);
  for (const [m, p, b] of [
    ['GET', '/v1/caches', undefined], ['POST', '/v1/caches', { namespace: 'n', key: 'k', volume: src.id }],
    ['POST', '/v1/caches/restore', { namespace: 'n', key: 'k', name: freshName() }], ['DELETE', '/v1/caches/vce_01KZZZZZZZZZZZZZZZZZZZZZZZ', undefined],
  ] as const) {
    const r = await call(m, p, b);
    expect({ m, p, status: r.status, code: r.body?.code }).toEqual({ m, p, status: 404, code: 'not_found' });
  }
  expect(copies).toBe(0);
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM volume_cache_entries WHERE org_id = ${ORG_OFF}`;
  expect(n).toBe(0);
});

dbTest('save makes a hidden, uncounted volume; restore forks it into the caller\'s volume', async () => {
  const { patchOrgOverride } = await import('../config');
  const src = await sourceVolume(ORG_A, 100 * MIB);
  // The org is at its volume limit with the source alone: an ordinary fork is refused,
  // an entry's volume is not counted.
  await patchOrgOverride(ORG_A, { set: { volMaxCount: 1 } }, 'volcache.int');
  try {
    as(ORG_A);
    const refused = await call('POST', `/v1/volumes/${src.id}/fork`, { name: freshName() });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('quota_exceeded');
    const s = await save(ORG_A, 'tpl:x:ws', 'ws-aaa', src.id);
    expect(s.status).toBe(201);
    expect(s.body).toMatchObject({ namespace: 'tpl:x:ws', key: 'ws-aaa', size_bytes: 100 * MIB, file_count: 1234, hits: 0, source_volume_id: src.id, source_commit_id: src.head, evicted: [] });
    expect(copies).toBeGreaterThan(0);
    const [row] = await pg`SELECT e.volume_id, v.kind, v.name, v.forked_from_volume_id, v.forked_from_commit_id
                             FROM volume_cache_entries e JOIN volumes v ON v.id = e.volume_id WHERE e.id = ${s.body.id}`;
    expect(row).toMatchObject({ kind: 'cache', forked_from_volume_id: src.id, forked_from_commit_id: src.head });
    expect(row.name).toBe(`vcache-${s.body.id.slice(4).toLowerCase()}`);
    // Out of reach of the volume API: not listed, not found by id or name, not forkable.
    const list = await call('GET', '/v1/volumes?limit=200');
    expect(list.body.volumes.map((v: any) => v.id)).not.toContain(row.volume_id);
    expect((await call('GET', `/v1/volumes/${row.volume_id}`)).status).toBe(404);
    expect((await call('GET', `/v1/volumes/${row.name}`)).status).toBe(404);
    expect((await call('DELETE', `/v1/volumes/${row.volume_id}`)).status).toBe(404);
    const limits = await call('GET', '/v1/volumes/limits');
    expect(limits.status).toBe(200);
  } finally {
    await patchOrgOverride(ORG_A, { set: { volMaxCount: 50 } }, 'volcache.int');
  }
  as(ORG_A);
  const name = freshName();
  const r = await call('POST', '/v1/caches/restore', { namespace: 'tpl:x:ws', key: 'ws-aaa', name, sync_mode: 'git' });
  expect(r.status).toBe(201);
  expect(r.body.hit).toBe('exact');
  expect(r.body.entry).toMatchObject({ key: 'ws-aaa', hits: 1 });
  expect(r.body.volume).toMatchObject({ name, type: 'block', sync_mode: 'drive', logical_bytes: 100 * MIB });
  const [hidden] = await pg`SELECT volume_id FROM volume_cache_entries WHERE key = 'ws-aaa' AND org_id = ${ORG_A}`;
  expect(r.body.volume.forked_from.volume_id).toBe(hidden.volume_id);
  // The restored volume is an ordinary volume of the caller.
  expect((await call('GET', `/v1/volumes/${r.body.volume.id}`)).status).toBe(200);
  const [hit] = await pg`SELECT hits::int, last_hit_at FROM volume_cache_entries WHERE key = 'ws-aaa' AND org_id = ${ORG_A}`;
  expect(hit.hits).toBe(1);
  expect(hit.last_hit_at).not.toBeNull();
});

dbTest('keys are immutable; prefix restores take the newest match; a miss is an empty volume', async () => {
  const a = await sourceVolume(ORG_A, 10 * MIB);
  const b = await sourceVolume(ORG_A, 20 * MIB);
  expect((await save(ORG_A, 'pfx', 'lock-111', a.id)).status).toBe(201);
  const dup = await save(ORG_A, 'pfx', 'lock-111', b.id);
  expect(dup.status).toBe(409);
  expect(dup.body.code).toBe('cache_key_exists');
  await new Promise((r) => setTimeout(r, 15));
  expect((await save(ORG_A, 'pfx', 'lock-222', b.id)).status).toBe(201);
  as(ORG_A);
  const p = await call('POST', '/v1/caches/restore', { namespace: 'pfx', key: 'lock-999', restore_keys: ['nope-', 'lock-'], name: freshName() });
  expect(p.status).toBe(201);
  expect({ hit: p.body.hit, key: p.body.entry.key, bytes: p.body.volume.logical_bytes }).toEqual({ hit: 'prefix', key: 'lock-222', bytes: 20 * MIB });
  // LIKE metacharacters in a prefix match themselves only.
  const lit = await call('POST', '/v1/caches/restore', { namespace: 'pfx', restore_keys: ['lock_'], name: freshName() });
  expect(lit.body.hit).toBe('miss');
  const m = await call('POST', '/v1/caches/restore', { namespace: 'other', key: 'x', name: freshName(), sync_mode: 'git' });
  expect(m.status).toBe(201);
  expect(m.body).toMatchObject({ hit: 'miss', entry: null });
  expect(m.body.volume).toMatchObject({ type: 'block', sync_mode: 'drive', logical_bytes: 0 });
  expect(m.body.volume.forked_from).toBeNull();
});

dbTest('a namespace keeps max_entries; the budget evicts least recently used, the newest of a namespace last; too big is 413', async () => {
  const { patchOrgOverride } = await import('../config');
  const org = await makeOrg(pg);
  orgs.push(org);
  await patchOrgOverride(org, { set: { cacheMaxGiB: 1, volMaxCount: 50 } }, 'volcache.int');
  const v300 = await sourceVolume(org, 300 * MIB);
  const v400 = await sourceVolume(org, 400 * MIB);
  const big = await sourceVolume(org, 1100 * MIB);
  const tooBig = await save(org, 'ns', 'big', big.id);
  expect(tooBig.status).toBe(413);
  expect(tooBig.body).toMatchObject({ code: 'cache_too_large', size_bytes: 1100 * MIB, max_bytes: GIB });
  // max_entries 2: the third save in a namespace evicts the least recently used.
  const e1 = await save(org, 'cap', 'k1', v300.id, { max_entries: 2 });
  const e2 = await save(org, 'cap', 'k2', v300.id, { max_entries: 2 });
  as(org);
  await call('POST', '/v1/caches/restore', { namespace: 'cap', key: 'k1', name: freshName() });   // k1 used after k2
  const e3 = await save(org, 'cap', 'k3', v300.id, { max_entries: 2 });
  expect(e3.body.evicted).toEqual([e2.body.id]);
  // Budget 1 GiB: cap holds k1 + k3 (600 MiB). A 400 MiB save elsewhere (1000 MiB) fits.
  const d1 = await save(org, 'docker', 'd1', v400.id);
  expect(d1.body.evicted).toEqual([]);
  // Another 400 MiB in docker: 1400 MiB. The entries that are not their namespace's newest go
  // first, least recently used first: k1 (1100 MiB, still over), then d1 (700 MiB). k3 stays,
  // although it was used less recently than d1: it is the newest of its namespace.
  const d2 = await save(org, 'docker', 'd2', v400.id);
  expect(new Set(d2.body.evicted)).toEqual(new Set([e1.body.id, d1.body.id]));
  // A 400 MiB save in a third namespace: 1100 MiB. Every other entry is its namespace's newest,
  // so the least recently used of them goes: k3, not d2.
  const z = await save(org, 'third', 'z1', v400.id);
  expect(z.body.evicted).toEqual([e3.body.id]);
  const l = await call('GET', '/v1/caches');
  expect(l.status).toBe(200);
  expect(l.body.entries.map((e: any) => e.key).sort()).toEqual(['d2', 'z1']);
  expect(l.body).toMatchObject({ used_bytes: 800 * MIB, max_bytes: GIB, entry_count: 2 });
  // Evicted entries' volumes are deleted (after the response).
  await new Promise((r) => setTimeout(r, 300));
  const gone = await pg`SELECT e.id FROM volume_cache_entries e WHERE e.org_id = ${org} AND e.evicted_at IS NOT NULL`;
  expect(gone.length).toBe(0);
  const [{ live }] = await pg`SELECT count(*)::int AS live FROM volumes WHERE org_id = ${org} AND kind = 'cache' AND deleted_at IS NULL`;
  expect(live).toBe(2);
});

dbTest('max_bytes is local, inclusive, per save, and refuses oversize without side effects', async () => {
  const { patchOrgOverride } = await import('../config');
  const org = await makeOrg(pg); orgs.push(org);
  await patchOrgOverride(org, { set: { cacheMaxGiB: 1, volMaxCount: 50 } }, 'volcache.int');
  const src = await sourceVolume(org, 300 * MIB);
  const other = await save(org, 'proj:other:ws', 'only', src.id);
  const a = await save(org, 'proj:a:ws', 'a', src.id);
  const b = await save(org, 'proj:a:ws', 'b', src.id, { max_bytes: 600 * MIB });
  expect(b.status).toBe(201);
  expect(b.body.evicted).toEqual([]); // equality fits
  // Make a the MRU while b remains newest by creation.
  await pg`UPDATE volume_cache_entries SET last_hit_at = now() + interval '1 minute' WHERE id = ${a.body.id}`;
  const c = await save(org, 'proj:a:ws', 'c', src.id, { max_bytes: 600 * MIB });
  expect(c.status).toBe(201);
  expect(c.body.evicted).toEqual([b.body.id]);
  as(org);
  expect((await call('GET', '/v1/caches?namespace=proj:other:ws')).body.entries.map((e: any) => e.id)).toEqual([other.body.id]);
  const snapshot = async () => ({
    entries: await pg`SELECT id, volume_id, evicted_at FROM volume_cache_entries WHERE org_id = ${org} ORDER BY id`,
    volumes: await pg`SELECT id, deleted_at FROM volumes WHERE org_id = ${org} ORDER BY id`,
  });
  // Wait for the previous successful save's asynchronous cleanup before snapshotting.
  const { dropEntries } = await import('./service');
  await dropEntries(org, c.body.evicted);
  const before = await snapshot(); const beforeCopies = copies;
  for (const key of ['oversize', 'a']) {
    const r = await save(org, 'proj:a:ws', key, src.id, { max_bytes: 300 * MIB - 1, max_entries: 1 });
    expect(r.status).toBe(413);
    expect(r.body).toMatchObject({ code: 'cache_too_large', size_bytes: 300 * MIB, max_bytes: 300 * MIB - 1 });
  }
  expect(await snapshot()).toEqual(before);
  expect(copies).toBe(beforeCopies);
  // A fitting duplicate never replaces an immutable key or evicts anything.
  const duplicate = await save(org, 'proj:a:ws', 'a', src.id, { max_bytes: 300 * MIB });
  expect(duplicate.status).toBe(409);
  expect(duplicate.body.code).toBe('cache_key_exists');
  expect(await snapshot()).toEqual(before);
  const d = await save(org, 'proj:a:ws', 'd', src.id, { max_bytes: 600 * MIB, max_entries: 1 });
  expect(d.status).toBe(201);
  expect(new Set(d.body.evicted)).toEqual(new Set([a.body.id, c.body.id]));
  // The cap is not persisted: omission preserves the old behavior on the next save.
  const e = await save(org, 'proj:a:ws', 'e', src.id);
  expect(e.status).toBe(201);
  expect(e.body.evicted).toEqual([]);
});

dbTest('a capped finalization refuses un-evictable reservations without destructive eviction', async () => {
  const src = await sourceVolume(ORG_B, 10 * MIB);
  const { newEntryId } = await import('./service');
  const pending = newEntryId();
  await pg`INSERT INTO volume_cache_entries (id, org_id, namespace, key, source_volume_id, source_commit_id, size_bytes, file_count, ttl_seconds)
    VALUES (${pending}, ${ORG_B}, 'pending-cap', 'pending', ${src.id}, ${src.head}, ${20 * MIB}, 1, 3600)`;
  try {
    const r = await save(ORG_B, 'pending-cap', 'new', src.id, { max_bytes: 20 * MIB });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('cache_save_in_progress');
    const rows = await pg`SELECT id, evicted_at FROM volume_cache_entries WHERE org_id = ${ORG_B} AND namespace = 'pending-cap'`;
    expect([...rows]).toEqual([expect.objectContaining({ id: pending, evicted_at: null })]);
    const [{ n }] = await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${ORG_B} AND kind = 'cache' AND deleted_at IS NULL
      AND name NOT IN (SELECT 'vcache-' || lower(substring(id from 5)) FROM volume_cache_entries WHERE org_id = ${ORG_B})`;
    expect(n).toBe(0);
  } finally {
    await pg`DELETE FROM volume_cache_entries WHERE id = ${pending}`;
  }
});

dbTest('failed finalization retains its cleanup row when volume deletion fails, then sweep retries', async () => {
  const src = await sourceVolume(ORG_B, 10 * MIB);
  const { newEntryId, sweepVolumeCaches } = await import('./service');
  const pending = newEntryId();
  await pg`INSERT INTO volume_cache_entries (id, org_id, namespace, key, source_volume_id, source_commit_id, size_bytes, file_count, ttl_seconds)
    VALUES (${pending}, ${ORG_B}, 'cleanup-cap', 'pending', ${src.id}, ${src.head}, ${20 * MIB}, 1, 3600)`;
  // Local fixture: reject deletion only for the new hidden volume in this namespace.
  await pg.unsafe(`CREATE FUNCTION pdev_cache_delete_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND EXISTS (
        SELECT 1 FROM volume_cache_entries WHERE volume_id = NEW.id AND namespace = 'cleanup-cap' AND key = 'new'
      ) THEN RAISE EXCEPTION 'injected cache deletion failure'; END IF;
      RETURN NEW;
    END $$`);
  await pg.unsafe('CREATE TRIGGER pdev_cache_delete_failure BEFORE UPDATE ON volumes FOR EACH ROW EXECUTE FUNCTION pdev_cache_delete_failure()');
  let failed: any;
  try {
    const r = await save(ORG_B, 'cleanup-cap', 'new', src.id, { max_bytes: 20 * MIB });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('cache_save_in_progress');
    [failed] = await pg`SELECT id, volume_id, evict_reason FROM volume_cache_entries WHERE org_id = ${ORG_B} AND namespace = 'cleanup-cap' AND key = 'new'`;
    expect(failed.evict_reason).toBe('save_failed');
    expect(failed.volume_id).toBeTruthy();
  } finally {
    await pg.unsafe('DROP TRIGGER pdev_cache_delete_failure ON volumes');
    await pg.unsafe('DROP FUNCTION pdev_cache_delete_failure()');
  }
  await sweepVolumeCaches();
  expect((await pg`SELECT id FROM volume_cache_entries WHERE id = ${failed.id}`).length).toBe(0);
  const [v] = await pg`SELECT deleted_at FROM volumes WHERE id = ${failed.volume_id}`;
  expect(v.deleted_at).not.toBeNull();
  expect((await pg`SELECT id FROM volume_cache_entries WHERE id = ${pending} AND evicted_at IS NULL`).length).toBe(1);
  await pg`DELETE FROM volume_cache_entries WHERE id = ${pending}`;
});

dbTest('concurrent capped saves serialize eviction and keep the namespace within its cap', async () => {
  const src = await sourceVolume(ORG_B, 10 * MIB);
  as(ORG_B);
  const results = await Promise.all(['one', 'two', 'three'].map((key) =>
    call('POST', '/v1/caches', { namespace: 'concurrent', key, volume: src.id, max_bytes: 20 * MIB })));
  expect(results.some((r) => r.status === 201)).toBe(true);
  for (const r of results) {
    expect([201, 409]).toContain(r.status);
    if (r.status === 409) expect(r.body.code).toBe('cache_save_in_progress');
  }
  const rows = await pg`SELECT id, size_bytes FROM volume_cache_entries WHERE org_id = ${ORG_B}
    AND namespace = 'concurrent' AND evicted_at IS NULL`;
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.reduce((n, r) => n + Number(r.size_bytes), 0)).toBeLessThanOrEqual(20 * MIB);
  // Same-key races still reserve exactly one row.
  const same = await Promise.all([1, 2].map(() => call('POST', '/v1/caches', {
    namespace: 'same-key', key: 'one', volume: src.id, max_bytes: 10 * MIB,
  })));
  expect(same.map((r) => r.status).sort()).toEqual([201, 409]);
});

dbTest('another org never restores, lists or deletes an entry', async () => {
  const src = await sourceVolume(ORG_A, 5 * MIB);
  const s = await save(ORG_A, 'iso', 'secret-1', src.id);
  expect(s.status).toBe(201);
  as(ORG_B);
  const r = await call('POST', '/v1/caches/restore', { namespace: 'iso', key: 'secret-1', restore_keys: ['secret-'], name: freshName() });
  expect(r.body.hit).toBe('miss');
  const l = await call('GET', '/v1/caches?namespace=iso');
  expect(l.body.entries).toEqual([]);
  expect((await call('DELETE', `/v1/caches/${s.body.id}`)).status).toBe(404);
  // Nor saves from another org's volume.
  const x = await call('POST', '/v1/caches', { namespace: 'iso', key: 'steal', volume: src.id });
  expect(x.status).toBe(404);
  expect(x.body.code).toBe('volume_not_found');
  as(ORG_A);
  expect((await call('GET', '/v1/caches?namespace=iso')).body.entries.map((e: any) => e.key)).toEqual(['secret-1']);
});

dbTest('scopes: a restore needs volumes:write, a save volumes:read, beyond the caches grade', async () => {
  const src = await sourceVolume(ORG_A, 5 * MIB);
  as(ORG_A, ['caches:read']);
  const r = await call('POST', '/v1/caches/restore', { namespace: 'sc', key: 'k', name: freshName() });
  expect(r.status).toBe(403);
  expect(r.body).toMatchObject({ code: 'insufficient_scope', required: 'volumes:write' });
  as(ORG_A, ['caches:write']);
  const s = await call('POST', '/v1/caches', { namespace: 'sc', key: 'k', volume: src.id });
  expect(s.status).toBe(403);
  expect(s.body).toMatchObject({ code: 'insufficient_scope', required: 'volumes:read' });
  as(ORG_A, ['caches:write', 'volumes:read']);
  expect((await call('POST', '/v1/caches', { namespace: 'sc', key: 'k', volume: src.id })).status).toBe(201);
  as(ORG_A, ['caches:read', 'volumes:write']);
  expect((await call('POST', '/v1/caches/restore', { namespace: 'sc', key: 'k', name: freshName() })).body.hit).toBe('exact');
});

dbTest('the sweep expires idle entries and deletes their volumes; restored volumes stay', async () => {
  const src = await sourceVolume(ORG_A, 5 * MIB);
  const s = await save(ORG_A, 'ttl', 'old', src.id, { ttl_seconds: 60 });
  expect(s.body.ttl_seconds).toBe(60);
  as(ORG_A);
  const r = await call('POST', '/v1/caches/restore', { namespace: 'ttl', key: 'old', name: freshName() });
  expect(r.body.hit).toBe('exact');
  const fresh = await save(ORG_A, 'ttl', 'new', src.id, { ttl_seconds: 60 });
  await pg`UPDATE volume_cache_entries SET created_at = now() - interval '2 minutes', last_hit_at = now() - interval '61 seconds' WHERE id = ${s.body.id}`;
  const [{ volume_id }] = await pg`SELECT volume_id FROM volume_cache_entries WHERE id = ${s.body.id}`;
  const { sweepVolumeCaches } = await import('./service');
  const out = await sweepVolumeCaches();
  expect(out.expired).toBeGreaterThanOrEqual(1);
  expect(out.dropped).toBeGreaterThanOrEqual(1);
  expect((await pg`SELECT id FROM volume_cache_entries WHERE id = ${s.body.id}`).length).toBe(0);
  const [v] = await pg`SELECT deleted_at FROM volumes WHERE id = ${volume_id}`;
  expect(v.deleted_at).not.toBeNull();
  expect((await call('GET', `/v1/volumes/${r.body.volume.id}`)).status).toBe(200);
  expect((await pg`SELECT id FROM volume_cache_entries WHERE id = ${fresh.body.id} AND evicted_at IS NULL`).length).toBe(1);
  const miss = await call('POST', '/v1/caches/restore', { namespace: 'ttl', key: 'old', name: freshName() });
  expect(miss.body.hit).toBe('miss');
});

dbTest('a save whose fork never finished is cleared by the sweep, with its volume', async () => {
  const src = await sourceVolume(ORG_A, 5 * MIB);
  const s = await save(ORG_A, 'crash', 'k', src.id);
  // Play a crash between the fork and the row's update: the row reserved, no volume id.
  await pg`UPDATE volume_cache_entries SET volume_id = NULL, created_at = now() - interval '2 hours' WHERE id = ${s.body.id}`;
  as(ORG_A);
  expect((await call('POST', '/v1/caches/restore', { namespace: 'crash', key: 'k', name: freshName() })).body.hit).toBe('miss');
  const name = `vcache-${s.body.id.slice(4).toLowerCase()}`;
  const { sweepVolumeCaches } = await import('./service');
  const out = await sweepVolumeCaches();
  expect(out.abandoned).toBeGreaterThanOrEqual(1);
  expect((await pg`SELECT id FROM volume_cache_entries WHERE id = ${s.body.id}`).length).toBe(0);
  const [v] = await pg`SELECT deleted_at FROM volumes WHERE org_id = ${ORG_A} AND name = ${name}`;
  expect(v.deleted_at).not.toBeNull();
});

dbTest('delete removes the entry and its volume; bad input is 400', async () => {
  const src = await sourceVolume(ORG_A, 5 * MIB);
  const s = await save(ORG_A, 'del', 'k', src.id);
  as(ORG_A);
  expect((await call('DELETE', `/v1/caches/${s.body.id}`)).status).toBe(204);
  expect((await call('DELETE', `/v1/caches/${s.body.id}`)).status).toBe(404);
  expect((await pg`SELECT id FROM volume_cache_entries WHERE id = ${s.body.id}`).length).toBe(0);
  for (const body of [
    { namespace: '', key: 'k', volume: src.id }, { namespace: 'a b', key: 'k', volume: src.id },
    { namespace: 'n', key: '-k', volume: src.id }, { namespace: 'n', key: 'k' }, { namespace: 'n', key: 'k', volume: src.id, ttl_seconds: 10 },
    { namespace: 'n', key: 'k', volume: src.id, max_entries: 0 },
    ...[0, -1, 0.5, '100', true, Number.MAX_SAFE_INTEGER + 1].map((max_bytes) => ({ namespace: 'n', key: 'k', volume: src.id, max_bytes })),
  ]) {
    const r = await call('POST', '/v1/caches', body);
    expect({ body, status: r.status }).toEqual({ body, status: 400 });
  }
  for (const body of [{ namespace: 'n', name: freshName() }, { namespace: 'n', key: 'k', name: 'vol_x' }, { namespace: 'n', key: 'k', name: freshName(), restore_keys: 'k' }]) {
    const r = await call('POST', '/v1/caches/restore', body);
    expect({ body, status: r.status }).toEqual({ body, status: 400 });
  }
});
