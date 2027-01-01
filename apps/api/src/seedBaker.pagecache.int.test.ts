// A browser snapshot baked by a host agent that predates keepPageCache has its
// page cache dropped, and presence is by name, so nothing re-baked it after the
// hosts rolled. A host that advertises templatePageCacheV marks what it bakes with
// the cache kept; the seed baker re-bakes a current browser snapshot such a host
// reports without the mark (pageCacheRebakeStep): out of that host's inventory
// first, the drop on a later tick once its restores are done, one host per
// snapshot at a time, once per snapshot per host. Driven against real Postgres:
// the host rows as the heartbeat stores them, the inventory read the maintain loop
// makes, and the host commands it reads and enqueues.

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { DB_READY, dbTest, intPg } from './test/integration';
import {
  hostSnapshotsFrom, notePageCacheBaked, pageCacheRebakeStep, PAGE_CACHE_BLOCKED_RECHECK_MS, PAGE_CACHE_DROP_GAP_MS,
  PAGE_CACHE_DROP_MAX_WAIT_MS, statefulCfgFor,
} from './seedBaker';
import { BROWSER_TEMPLATE, BROWSER_TEMPLATE_PREFIXES, HEADFUL_TEMPLATE } from './browsers/image';

let pg: ReturnType<typeof postgres> | null = null;
const H = (s: string) => `host_pcint_${s}`;
const HOSTS = ['a', 'b', 'c', 'd', 'e', 'f', 'old'].map(H);

const cfg = (id: string, name: string, orgId: string | null = null) => statefulCfgFor({
  id, name, orgId, defaultCpu: 2, defaultRamMb: 2048, defaultDiskGb: 10,
  captureCondition: { cmd: 'test -f /run/pt-browser/warm', timeoutSec: 300 },
});
// One template per test: the step keeps its state per snapshot in the module.
const rolled = cfg('tpl_pcint_rolled', BROWSER_TEMPLATE);
const earlier = cfg('tpl_pcint_earlier', HEADFUL_TEMPLATE);
const busy = cfg('tpl_pcint_busy', BROWSER_TEMPLATE);
const slow = cfg('tpl_pcint_slow', BROWSER_TEMPLATE);
const marked = cfg('tpl_pcint_marked', BROWSER_TEMPLATE);
const other = cfg('tpl_pcint_other', 'pt-base');
const previous = cfg('tpl_pcint_previous', `${BROWSER_TEMPLATE_PREFIXES[0]}3d8e0ae1-00000000`);
const older = cfg('tpl_pcint_older', `${BROWSER_TEMPLATE_PREFIXES[1]}0123abcd`);

async function host(id: string, metadata: Record<string, unknown>) {
  await pg!`DELETE FROM host_commands WHERE host_id = ${id}`;
  await pg!`DELETE FROM hosts WHERE id = ${id}`;
  await pg!`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                               last_heartbeat, created_at, metadata)
            VALUES (${id}, 'test-dc', 'tz', '203.0.113.77', 'ready', 8, 16384, 500, now(), now(), ${pg!.json(metadata as any)})`;
}
const capable = (snapshotTemplates: unknown[]) => ({ templatePageCacheV: 1, snapshotTemplates });

/** The inventory exactly as maintainOnce reads it. */
async function inventory(id: string) {
  const [r] = await pg!`SELECT COALESCE(metadata->'snapshotTemplates', '[]'::jsonb) AS snaps,
                               metadata->'templatePageCacheV' AS page_cache_v
                          FROM hosts WHERE id = ${id}`;
  return hostSnapshotsFrom(r.snaps, r.page_cache_v);
}
const step = async (id: string, c: ReturnType<typeof cfg>, now: number, ready = HOSTS) =>
  pageCacheRebakeStep(id, c, await inventory(id), ready, now);

const drops = async (id: string) => (await pg!`
  SELECT payload->>'name' AS name, payload->>'reason' AS reason FROM host_commands
   WHERE host_id = ${id} AND op = 'template.drop_snapshot' ORDER BY created_at`) as any[];
const names = async (id: string) =>
  (((await pg!`SELECT metadata->'snapshotTemplates' AS s FROM hosts WHERE id = ${id}`)[0].s ?? []) as any[]).map((s) => s.name);
const putBack = (id: string, entry: Record<string, unknown>) => pg!`
  UPDATE hosts SET metadata = jsonb_set(metadata, '{snapshotTemplates}',
         metadata->'snapshotTemplates' || ${pg!.json([entry] as any)}::jsonb) WHERE id = ${id}`;
let seq = 0;
const restore = (id: string, name: string, status: string) => pg!`
  INSERT INTO host_commands (id, host_id, op, payload, status, created_at)
  VALUES (${`cmd_pcint_${Date.now()}_${seq++}`}, ${id}, 'sandbox.restore_clone',
          ${pg!.json({ sandboxId: 'sbx_pcint', templateName: name })}, ${status}, now())`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  for (const id of HOSTS) await host(id, {});
});

afterAll(async () => {
  if (!pg) return;
  for (const id of HOSTS) {
    await pg`DELETE FROM host_commands WHERE host_id = ${id}`.catch(() => {});
    await pg`DELETE FROM hosts WHERE id = ${id}`.catch(() => {});
  }
  await pg.end();
});

describe('pageCacheRebakeStep', () => {
  dbTest('one host at a time: out of the inventory first, dropped once its restores are done, then the next host', async () => {
    const n = rolled.snapshotName;
    await host(H('a'), capable([{ name: n }, { name: other.snapshotName }]));
    await host(H('b'), capable([{ name: n }]));
    const t = 1_000_000;
    // Both hosts in one tick: exactly one starts, the other keeps serving.
    const [sa, sb] = await Promise.all([step(H('a'), rolled, t), step(H('b'), rolled, t)]);
    expect([sa, sb].sort()).toEqual(['none', 'skip']);
    const [first, second] = sa === 'skip' ? [H('a'), H('b')] : [H('b'), H('a')];
    expect(await names(first)).not.toContain(n);
    expect(await names(second)).toContain(n);
    expect(await drops(first)).toEqual([]); // no drop in the tick that took it out

    // The host still has it, so a beat lists it again: every tick of the wait takes it out again.
    await putBack(first, { name: n });
    expect(await step(first, rolled, t + 1_000)).toBe('skip'); // inside the gap
    expect(await names(first)).not.toContain(n);
    await restore(first, n, 'in_progress');
    await putBack(first, { name: n });
    expect(await step(first, rolled, t + PAGE_CACHE_DROP_GAP_MS + 1)).toBe('skip'); // a restore of it is running there
    expect(await names(first)).not.toContain(n);
    expect(await drops(first)).toEqual([]);
    await pg!`UPDATE host_commands SET status = 'done' WHERE host_id = ${first} AND op = 'sandbox.restore_clone'`;
    await putBack(first, { name: n }); // the host still had it, so a beat put it back
    expect(await step(first, rolled, t + PAGE_CACHE_DROP_GAP_MS + 2)).toBe('bake');
    expect(await drops(first)).toEqual([{ name: n, reason: 'page_cache' }]);
    expect(await names(first)).not.toContain(n);

    // A beat scanned before the drop: still 'bake', never adopted, out of the inventory again;
    // the other host still waits.
    await putBack(first, { name: n });
    expect(await step(first, rolled, t + 60_000)).toBe('bake');
    expect(await names(first)).not.toContain(n);
    expect(await step(second, rolled, t + 60_000)).toBe('none');
    expect((await drops(first)).length).toBe(1);

    // The re-bake lands (marked): the next host's turn.
    notePageCacheBaked(first, n);
    await pg!`UPDATE hosts SET metadata = jsonb_set(metadata, '{snapshotTemplates}', ${pg!.json([{ name: n, pageCacheKept: true }] as any)}::jsonb) WHERE id = ${first}`;
    expect(await step(first, rolled, t + 70_000)).toBe('none');
    expect(await step(second, rolled, t + 70_000)).toBe('skip');
    expect(await names(second)).not.toContain(n);
  });

  dbTest('a re-bake this process never saw succeed still releases the snapshot once the host reports it marked', async () => {
    // The bake's wait timed out (or another leader ran it): no notePageCacheBaked here.
    const n = slow.snapshotName;
    await host(H('a'), capable([{ name: n }]));
    await host(H('b'), capable([{ name: n }]));
    const t = 1_500_000;
    expect(await step(H('a'), slow, t)).toBe('skip');
    expect(await step(H('a'), slow, t + PAGE_CACHE_DROP_GAP_MS)).toBe('bake');
    expect(await step(H('b'), slow, t + PAGE_CACHE_DROP_GAP_MS)).toBe('none');
    // The bake failed as far as this process knows; later the host lists the re-baked image.
    await pg!`UPDATE hosts SET metadata = jsonb_set(metadata, '{snapshotTemplates}', ${pg!.json([{ name: n, pageCacheKept: true }] as any)}::jsonb) WHERE id = ${H('a')}`;
    expect(await step(H('a'), slow, t + 300_000)).toBe('none');
    expect(await names(H('a'))).toEqual([n]); // the marked entry is never taken out
    expect(await step(H('b'), slow, t + 300_000)).toBe('skip');
    expect(await names(H('b'))).not.toContain(n);
  });

  dbTest('the drop waits for restores at most PAGE_CACHE_DROP_MAX_WAIT_MS', async () => {
    const n = busy.snapshotName;
    await host(H('f'), capable([{ name: n }]));
    const t = 2_000_000;
    expect(await step(H('f'), busy, t)).toBe('skip');
    await restore(H('f'), n, 'pending');
    expect(await step(H('f'), busy, t + PAGE_CACHE_DROP_MAX_WAIT_MS - 1)).toBe('skip');
    expect(await step(H('f'), busy, t + PAGE_CACHE_DROP_MAX_WAIT_MS)).toBe('bake');
    expect(await drops(H('f'))).toEqual([{ name: n, reason: 'page_cache' }]);
  });

  dbTest('an earlier control plane: its drop on this host means bake without a second drop; on another host, wait for it', async () => {
    const n = earlier.snapshotName;
    // c was dropped by an earlier control plane, and a stale beat still lists the unmarked image.
    await host(H('c'), capable([{ name: n }]));
    await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at)
              VALUES (${`cmd_pcint_prior_${Date.now()}`}, ${H('c')}, 'template.drop_snapshot',
                      ${pg!.json({ name: n, reason: 'page_cache' })}, 'done', now())`;
    // d reports the same snapshot unmarked: c's re-bake has not landed, so d waits.
    await host(H('d'), capable([{ name: n }]));
    expect(await step(H('c'), earlier, 3_000_000)).toBe('bake');
    expect((await drops(H('c'))).length).toBe(1);
    expect(await step(H('d'), earlier, 3_000_000)).toBe('none');
    expect(await names(H('d'))).toContain(n);
  });

  dbTest('another host whose earlier-control-plane drop has not re-baked yet holds the snapshot, until it reports the mark', async () => {
    const n = marked.snapshotName;
    await host(H('e'), capable([{ name: n }]));
    // f's drop of n by an earlier process; f reports nothing of n yet.
    await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at)
              VALUES (${`cmd_pcint_other_${Date.now()}`}, ${H('f')}, 'template.drop_snapshot',
                      ${pg!.json({ name: n, reason: 'page_cache' })}, 'done', now())`;
    expect(await step(H('e'), marked, 4_000_000)).toBe('none');
    expect(await names(H('e'))).toContain(n);
    await putBack(H('f'), { name: n, pageCacheKept: true });
    // Blocked: it looks again at most once a minute.
    expect(await step(H('e'), marked, 4_000_000 + PAGE_CACHE_BLOCKED_RECHECK_MS - 1)).toBe('none');
    expect(await names(H('e'))).toContain(n);
    expect(await step(H('e'), marked, 4_000_000 + PAGE_CACHE_BLOCKED_RECHECK_MS)).toBe('skip');
    expect(await names(H('e'))).not.toContain(n);
  });

  dbTest('earlier recipes, a marked image, a non-browser template, an org template and a host without the capability are left alone', async () => {
    await host(H('old'), { snapshotTemplates: [{ name: 'stateful-tpl_pcint_plain' }] });
    const plain = cfg('tpl_pcint_plain', BROWSER_TEMPLATE);
    await host(H('a'), capable([
      { name: previous.snapshotName }, { name: older.snapshotName }, { name: other.snapshotName },
      { name: 'stateful-tpl_pcint_kept', pageCacheKept: true }, { name: 'stateful-tpl_pcint_org' },
    ]));
    const kept = cfg('tpl_pcint_kept', BROWSER_TEMPLATE);
    const org = cfg('tpl_pcint_org', BROWSER_TEMPLATE, 'org_tenant');
    for (const c of [previous, older, other, kept, org]) expect(await step(H('a'), c, 5_000_000)).toBe('none');
    expect(await step(H('old'), plain, 5_000_000)).toBe('none');
    expect(await drops(H('a'))).toEqual([]);
    expect(await drops(H('old'))).toEqual([]);
    expect((await names(H('a'))).length).toBe(5);
    expect(await names(H('old'))).toEqual(['stateful-tpl_pcint_plain']);
  });
});
