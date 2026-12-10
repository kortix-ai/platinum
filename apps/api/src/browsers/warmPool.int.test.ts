// The warm pool's claim and its isolation, against a REAL Postgres (browsers/warmPool.ts).
//
// A pooled browser is an org's own browser waiting with pool_key set and its sandbox marked
// metadata.pool. The claim must hand one, once, to one create of that org only, and only a ready one;
// from the claim on it is the caller's and billed; before it, no read, list, count or event of the
// org shows it.
//
// Run: DATABASE_URL=<migrated db> bun test src/browsers/warmPool.int.test.ts
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { ingestNetUsage } from '../egressMetering';
import { orgPoolUsage } from '../orgPool';
import { db } from '../db/client';
import { K, __setConfigValueForTest } from '../config';
import { claimPooled, pooledRows } from './warmPool';
import { getBrowser, listBrowsers, retirePoolBrowser } from './service';
import { runningBrowsers } from './limits';
import { recordBrowserEvent } from './events';

const pg = intPg(4);
let orgA = '', orgB = '', templateId = '';
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const KEY = 'headless:US/feedfacefeedface';
const HOUR_AGO = () => new Date(Date.now() - 3_600_000).toISOString();

type Opts = { org?: string; key?: string | null; ready?: boolean; answered?: boolean; sandbox?: 'running' | 'stopped'; readyAgoS?: number };
/** A pooled browser as a fill leaves it: its row with pool_key, its sandbox marked pool and its billing
 *  watermark an hour back (the sampler never moved it: a pool sandbox is not sampled). */
async function pooled(o: Opts = {}): Promise<{ id: string; sandboxId: string }> {
  const org = o.org ?? orgA;
  const sandboxId = await makeSandbox(pg, { orgId: org, templateId }, { state: o.sandbox ?? 'running', billedThrough: HOUR_AGO() });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ pool: true, browser_id: 'x' })}, auto_stop_minutes = 0 WHERE id = ${sandboxId}`;
  const id = uniq('brw_pool');
  const readyAt = o.ready === false ? null : new Date(Date.now() - (o.readyAgoS ?? 60) * 1000);
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, pool_key, ready_at, chromium_answered_at, created_at, updated_at, idle_timeout_minutes)
           VALUES (${id}, ${org}, ${sandboxId}, ${o.key === undefined ? KEY : o.key}, ${readyAt},
                   ${o.answered === false || o.ready === false ? null : readyAt}, now() - interval '2 minutes', now(), 0)`;
  return { id, sandboxId };
}
const fields = (over: Partial<Parameters<typeof claimPooled>[2]> = {}) => ({
  name: 'mine', metadata: { team: 'a' }, idleTimeoutMinutes: 7, idempotencyKey: null, actorKey: null, createdBy: 'user_x',
  sandboxMetadata: {}, createdAt: new Date(), ...over,
});
const auth = (orgId: string) => ({ orgId, role: 'org', apiKeyId: null } as any);

beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  templateId = await makeTemplate(pg);
});
afterAll(async () => {
  if (DB_READY) {
    for (const org of [orgA, orgB]) {
      if (!org) continue;
      await pg`DELETE FROM browser_events WHERE org_id = ${org}`;
      await pg`DELETE FROM browsers WHERE org_id = ${org}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
      await cleanupOrg(pg, org);
    }
    if (templateId) await pg`DELETE FROM templates WHERE id = ${templateId}`;
  }
  await pg.end();
});

describe('a pooled browser is no caller\'s before its claim', () => {
  dbTest('reads, lists, counts and events of its org leave it out', async () => {
    const p = await pooled();
    expect((await listBrowsers(auth(orgA), 200, 0)).rows.map((b: any) => b.id)).not.toContain(p.id);
    await expect(getBrowser(auth(orgA), p.id)).rejects.toMatchObject({ status: 404 });
    expect(await runningBrowsers(orgA)).toBe(0);
    expect(await recordBrowserEvent(p.id, 'browser.created', 'starting')).toBeNull();
    expect((await pg`SELECT count(*)::int AS n FROM browser_events WHERE browser_id = ${p.id}`)[0].n).toBe(0);
    await retirePoolBrowser(orgA, p.id, 'test cleanup');
  });
});

describe('the claim', () => {
  dbTest('takes the oldest ready browser of the key once, makes it the caller\'s, and bills from the claim', async () => {
    const older = await pooled({ readyAgoS: 300 });
    const newer = await pooled({ readyAgoS: 30 });
    const t = Date.now();
    const got = await claimPooled(orgA, KEY, fields({ sandboxMetadata: { lifetime_marker: { max_duration_minutes: 30 } } }));
    expect(got).toMatchObject({ id: older.id, sandboxId: older.sandboxId });

    const [b] = await pg`SELECT pool_key, name, metadata, idle_timeout_minutes, created_by, ready_at FROM browsers WHERE id = ${older.id}`;
    expect(b.pool_key).toBeNull();
    expect(b.name).toBe('mine');
    expect(b.metadata).toEqual({ team: 'a' });
    expect(b.idle_timeout_minutes).toBe(7);
    expect(b.created_by).toBe('user_x');
    expect(new Date(b.ready_at).getTime()).toBeGreaterThanOrEqual(t - 1000);

    const [s] = await pg`SELECT metadata, auto_stop_minutes, created_by FROM sandboxes WHERE id = ${older.sandboxId}`;
    expect(s.metadata.pool).toBeUndefined();
    expect(s.metadata.lifetime_marker).toEqual({ max_duration_minutes: 30 });
    expect(s.auto_stop_minutes).toBe(7);
    expect(s.created_by).toBe('user_x');
    // The hour it waited in the pool is never billed: the watermark moved to the claim.
    const [w] = await pg`SELECT billed_through, storage_billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${older.sandboxId}`;
    expect(new Date(w.billed_through).getTime()).toBeGreaterThanOrEqual(t - 1000);
    expect(new Date(w.storage_billed_through).getTime()).toBeGreaterThanOrEqual(t - 1000);

    // Now the caller's: in its list and its count, and its events go out.
    expect((await listBrowsers(auth(orgA), 200, 0)).rows.map((x: any) => x.id)).toContain(older.id);
    expect(await recordBrowserEvent(older.id, 'browser.ready', 'running')).not.toBeNull();
    // Never pooled again: the next claim takes the other one, then none.
    expect((await claimPooled(orgA, KEY, fields()))?.id).toBe(newer.id);
    expect(await claimPooled(orgA, KEY, fields())).toBeNull();
    // A claimed browser is not the keeper's to retire.
    expect(await retirePoolBrowser(orgA, older.id, 'test')).toBe(false);
    expect((await pg`SELECT deleted_at FROM browsers WHERE id = ${older.id}`)[0].deleted_at).toBeNull();
  });

  // Review of #4209: a claim with an agent to install hands nothing out and bills nothing until the agent
  // runs (the caller's ready mark and billing start, service.ts claimFromPool), as a cold create.
  dbTest('a claim with CAPTCHA solving writes it with a token naming the browser, unready and its billing held', async () => {
    await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${orgA} AND pool_key IS NOT NULL`;
    const p = await pooled();
    const t = Date.now();
    const got = await claimPooled(orgA, KEY, fields({ captcha: { settings: { solve: 'auto' }, mint: (id: string) => ({ token: `ptc_${id}_t`, hash: 'h'.repeat(64) }) } }));
    expect(got).toMatchObject({ id: p.id, sandboxId: p.sandboxId, captchaToken: `ptc_${p.id}_t` });
    const [b] = await pg`SELECT pool_key, ready_at, captcha, captcha_token_hash FROM browsers WHERE id = ${p.id}`;
    expect([b.pool_key, b.ready_at, b.captcha, b.captcha_token_hash]).toEqual([null, null, { solve: 'auto' }, 'h'.repeat(64)]);
    const [w] = await pg`SELECT held, billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${p.sandboxId}`;
    expect(w.held).toBe(true);
    expect(new Date(w.billed_through).getTime()).toBeGreaterThanOrEqual(t - 1000);
    // Not the keeper's either: it left the pool.
    expect((await pooledRows()).map((r) => r.id)).not.toContain(p.id);
  });

  dbTest('never takes another org\'s, another key\'s, an unready, an unanswered or a stopped one', async () => {
    const other = await pooled({ org: orgB });
    const otherKey = await pooled({ key: 'headful/0000000000000000' });
    const filling = await pooled({ ready: false });
    const silent = await pooled({ answered: false });
    const stopped = await pooled({ sandbox: 'stopped' });
    expect(await claimPooled(orgA, KEY, fields())).toBeNull();
    for (const p of [other, otherKey, filling, silent, stopped]) {
      expect((await pg`SELECT pool_key FROM browsers WHERE id = ${p.id}`)[0].pool_key).not.toBeNull();
    }
    // Org B's own create takes org B's.
    expect((await claimPooled(orgB, KEY, fields()))?.id).toBe(other.id);
    for (const p of [otherKey, filling, silent, stopped]) await retirePoolBrowser(orgA, p.id, 'test cleanup');
  });

  dbTest('two creates at once never get the same browser', async () => {
    const a = await pooled();
    const b = await pooled();
    const got = await Promise.all(Array.from({ length: 6 }, () => claimPooled(orgA, KEY, fields())));
    const ids = got.filter(Boolean).map((g) => g!.id).sort();
    expect(ids).toEqual([a.id, b.id].sort());
  });

  dbTest('a claim whose Idempotency-Key is taken claims nothing', async () => {
    const p = await pooled();
    const idem = uniq('idem');
    await pg`INSERT INTO browsers (id, org_id, idempotency_key, actor_key, created_at, updated_at) VALUES (${uniq('brw_key')}, ${orgA}, ${idem}, 'actor', now(), now())`;
    await expect(claimPooled(orgA, KEY, fields({ idempotencyKey: idem, actorKey: 'actor' }))).rejects.toBeDefined();
    expect((await pg`SELECT pool_key FROM browsers WHERE id = ${p.id}`)[0].pool_key).toBe(KEY);
    const [s] = await pg`SELECT metadata FROM sandboxes WHERE id = ${p.sandboxId}`;
    expect(s.metadata.pool).toBe(true);
    await retirePoolBrowser(orgA, p.id, 'test cleanup');
  });
});

describe('the keeper\'s view', () => {
  dbTest('pooledRows lists undeleted pooled rows with their readiness; a retired one is gone from it', async () => {
    const p = await pooled();
    const rows = await pooledRows();
    const mine = rows.find((r) => r.id === p.id);
    expect(mine).toMatchObject({ orgId: orgA, key: KEY, answered: true, sandboxRunning: true });
    // retirePoolBrowser marks the row; its sandbox delete goes through the sandbox route, which this
    // database-only test has no host for: the row is what the keeper and the claim read.
    await retirePoolBrowser(orgA, p.id, 'test').catch(() => false);
    expect((await pooledRows()).some((r) => r.id === p.id)).toBe(false);
    expect(await claimPooled(orgA, KEY, fields())).toBeNull();
  });
});

describe('a pooled browser is not the org\'s spend or capacity until its claim', () => {
  dbTest('it holds none of the org\'s resource pool (orgPoolUsage and the create\'s admission function); claimed, it does', async () => {
    const org = await makeOrg(pg);
    try {
      const before = await orgPoolUsage(db, org);
      const p = await pooled({ org });
      expect(await orgPoolUsage(db, org)).toEqual(before);
      const [chk] = await pg`SELECT used FROM sandbox_spawn_check_pool(${org}, 1000, 1, 1, 1, 1, 100000, 100000)`;
      // used is only reported on a refusal: ask for more than any pool so it refuses on cpu.
      const [full] = await pg`SELECT resource, used FROM sandbox_spawn_check_pool(${org}, 1000, 1000000, 1, 1, 10, 100000, 100000)`;
      expect([chk.used, full.resource, Number(full.used)]).toEqual([null, 'cpu', before.cpu]);
      expect((await claimPooled(org, KEY, fields()))?.id).toBe(p.id);
      expect((await orgPoolUsage(db, org)).cpu).toBe(before.cpu + 1);
    } finally {
      await pg`DELETE FROM browsers WHERE org_id = ${org}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
      await cleanupOrg(pg, org);
    }
  });

  dbTest('bytes its host reports while it is pooled are never billed; after the claim they are', async () => {
    const host = await makeHost(pg);
    const p = await pooled();
    await pg`UPDATE sandboxes SET host_id = ${host} WHERE id = ${p.sandboxId}`;
    const hourly = async () => Number((await pg`SELECT COALESCE(sum(bytes), 0) AS b FROM sandbox_egress_hourly WHERE sandbox_id = ${p.sandboxId}`)[0].b);
    await ingestNetUsage(host, [{ sandboxId: p.sandboxId, epoch: 'e1', egressBytes: 50_000 }]);
    expect(await hourly()).toBe(0);
    expect((await claimPooled(orgA, KEY, fields()))?.id).toBe(p.id);
    await ingestNetUsage(host, [{ sandboxId: p.sandboxId, epoch: 'e1', egressBytes: 80_000 }]);
    // Only what grew after the claim.
    expect(await hourly()).toBe(30_000);
    await pg`DELETE FROM sandbox_egress_hourly WHERE sandbox_id = ${p.sandboxId}`;
    await pg`DELETE FROM sandbox_egress_cursor WHERE sandbox_id = ${p.sandboxId}`;
  });
});

describe('the claim takes the org\'s admission lock and re-checks room', () => {
  dbTest('cap = one browser, four pooled, four creates at once: exactly one is served from the pool, the rest are not', async () => {
    const org = await makeOrg(pg);
    // makeSandbox sizes: 1 vCPU, 512 MB, 2 GB. One fits; a second would not.
    __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { maxTotalCpu: 1, maxTotalRamMb: 100_000, maxTotalDiskGb: 1000 } });
    try {
      for (let i = 0; i < 4; i++) await pooled({ org });
      const got = await Promise.all(Array.from({ length: 4 }, () => claimPooled(org, KEY, fields())));
      expect(got.filter(Boolean).length).toBe(1);
      // The other three are still pooled (rolled back), for a create once there is room.
      expect((await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${org} AND pool_key IS NOT NULL`)[0].n).toBe(3);
      expect((await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${org} AND metadata->>'pool' = 'true'`)[0].n).toBe(3);
    } finally {
      __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
      await pg`DELETE FROM browsers WHERE org_id = ${org}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
      await cleanupOrg(pg, org);
    }
  });
});
