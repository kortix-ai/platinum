// THE BACKLOG CEILING IS A FLEET PROPERTY, AND THIS IS THE ONLY WAY TO PROVE IT.
//
// `captureMode()` decides, from module memory, whether the shadow hook adds a
// statement to the native settlement transaction. That memory is fed by a
// sampler. The sampler used to be started inside the leader-gated delivery loop,
// so it fed exactly one process: on every follower the estimate stayed null,
// `shedding` stayed false, and the ceiling that exists to stop the outbox
// growing without bound simply did not apply. During a blue-green swap that is
// both halves of the fleet at once; after a leader change it is the process that
// just lost the lease, for the rest of its life.
//
// A single-process test cannot see any of this. Inside one bun test runner every
// import shares one module registry, so "the leader" and "the follower" would be
// the same `backlogEstimate` variable and the assertion would pass no matter
// which process started the sampler. So this suite spawns REAL processes -- one
// per role -- against the same database, and each performs a real
// `settleRequestBucket`.
//
// The third role is the control. `no-sampler` is precisely what a follower was
// before this change, and it must CAPTURE past the ceiling: an assertion that
// cannot fail is not evidence, and this arm is what shows the other two are.
//
// Run: cd apps/api && DATABASE_URL=... bun test src/openmeter/ceiling.multiproc.int.test.ts
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';
import type postgres from 'postgres';
// `dbTest` takes no timeout, and each case here spawns real bun processes.
import { intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { setConfig, resetConfig, K } from '../config';

let pg: ReturnType<typeof postgres> | null = null;
const RUNTAG = `${process.pid}_${Date.now().toString(36)}`;
const WORKER = join(import.meta.dir, '__fixtures__', 'ceilingWorker.ts');
const HOUR = '2026-03-04T05:00:00.000Z';
/** Small enough that the bounded probe is exact and the ceiling is trivially
 *  reachable; the point under test is WHO sees it, not what the number is. */
const CEILING = 5;

let orgs: string[] = [];

beforeAll(async () => { if (DB_READY) pg = intPg(4); });

afterEach(async () => {
  if (!pg) { orgs = []; return; }
  for (const o of orgs) {
    await pg`DELETE FROM billing_usage_outbox WHERE org_id = ${o}`;
    await pg`DELETE FROM billing_usage_export_gaps WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  orgs = [];
});

afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.USAGE_EXPORT_CAPTURE_ENABLED, `ceiling.multiproc:${RUNTAG}`).catch(() => {});
  await resetConfig(K.USAGE_EXPORT_MAX_BACKLOG, `ceiling.multiproc:${RUNTAG}`).catch(() => {});
  await resetConfig(K.USAGE_EXPORT_BACKLOG_SAMPLE_SECONDS, `ceiling.multiproc:${RUNTAG}`).catch(() => {});
  await pg.end();
});

/** Fill the outbox past the ceiling under an organization of its own, so the
 *  backlog every worker samples is real and shared but its rows belong to
 *  nothing else the suite asserts on. */
async function fillBacklog(n: number): Promise<string> {
  const orgId = await makeOrg(pg!, { id: `org_wsc_fill_${RUNTAG}_${orgs.length}` });
  orgs.push(orgId);
  for (let i = 0; i < n; i++) {
    const id = `requests:_pt_fill_${RUNTAG}_${i}:0:1`;
    const ev = {
      specversion: '1.0', id, source: 'platinum/test', type: 'platinum.usage.requests.v1',
      subject: `test:${orgId}`, time: HOUR, datacontenttype: 'application/json',
      data: { schema_version: 1, quantity: 1, unit: 'request', environment: 'test',
        org_id: orgId, sandbox_id: `sbx_${i}`, settlement_ref: `_pt_fill_${RUNTAG}_${i}`,
        settlement_from: 0, settlement_to: 1 },
    };
    await pg!`INSERT INTO billing_usage_outbox
      (id, schema_version, meter, org_id, sandbox_id, user_id, usage_ts, quantity, unit,
       settlement_ref, settlement_from, settlement_to, payload, state)
      VALUES (${id}, 1, 'requests', ${orgId}, ${`sbx_${i}`}, NULL, ${HOUR}, 1, 'request',
              ${`_pt_fill_${RUNTAG}_${i}`}, 0, 1, ${pg!.json(ev)}, 'pending')`;
  }
  return orgId;
}

type WorkerReport = {
  role: string; pid: number; mode: string; settled: number | null;
  error: string | null; sampled: number | null; shedding: boolean;
};

/** Spawn one real control-plane process and read its single JSON line. */
async function runWorker(role: string, orgId: string, tag: string): Promise<WorkerReport> {
  const streamId = `_pt_wsc_stream_${RUNTAG}_${tag}`;
  const proc = Bun.spawn(['bun', WORKER, role, orgId, `sbx_${tag}`, streamId, HOUR], {
    cwd: join(import.meta.dir, '..', '..'),
    env: { ...process.env },
    stdout: 'pipe', stderr: 'pipe',
  });
  const out = await new Response(proc.stdout).text();
  const code = await proc.exited;
  const err = await new Response(proc.stderr).text();
  const line = out.trim().split('\n').filter(Boolean).pop();
  if (code !== 0 || !line) throw new Error(`worker ${role} exited ${code}\nstdout:${out}\nstderr:${err}`);
  return { ...(JSON.parse(line) as WorkerReport), streamId } as any;
}

const outboxFor = async (orgId: string) =>
  Number((await pg!`SELECT count(*)::int AS n FROM billing_usage_outbox WHERE org_id = ${orgId}`)[0]!.n);
const gapFor = async (orgId: string) =>
  Number((await pg!`SELECT COALESCE(sum(shed_quantity), 0)::int AS n FROM billing_usage_export_gaps WHERE org_id = ${orgId}`)[0]!.n);

// ── M1: the regression ─────────────────────────────────────────────────────

test.skipIf(!DB_READY)('M1: a FOLLOWER process cannot bypass the backlog ceiling', async () => {
  await setConfig(K.USAGE_EXPORT_CAPTURE_ENABLED, true, `ceiling.multiproc:${RUNTAG}`);
  await setConfig(K.USAGE_EXPORT_MAX_BACKLOG, CEILING, `ceiling.multiproc:${RUNTAG}`);
  await setConfig(K.USAGE_EXPORT_BACKLOG_SAMPLE_SECONDS, 1, `ceiling.multiproc:${RUNTAG}`);
  await fillBacklog(CEILING + 2);

  const leaderOrg = await makeOrg(pg!, { id: `org_wsc_leader_${RUNTAG}` });
  const followerOrg = await makeOrg(pg!, { id: `org_wsc_follower_${RUNTAG}` });
  orgs.push(leaderOrg, followerOrg);

  const leader = await runWorker('leader', leaderOrg, 'leader');
  const follower = await runWorker('follower', followerOrg, 'follower');

  // Two DIFFERENT operating-system processes. If these were the same process
  // the shared module state would make the assertions below vacuous.
  expect(leader.pid).not.toBe(follower.pid);
  expect(leader.pid).not.toBe(process.pid);
  expect(follower.pid).not.toBe(process.pid);

  // Both sampled for themselves, and both saw the ceiling.
  expect(leader.sampled).toBeGreaterThanOrEqual(CEILING);
  expect(follower.sampled).toBeGreaterThanOrEqual(CEILING);
  expect(leader.mode).toBe('shed');
  expect(follower.mode).toBe('shed');

  // NATIVE SETTLEMENT STILL SUCCEEDED IN BOTH. Shedding is what keeps shadow
  // metering from being the reason billing stops.
  expect(leader.error).toBeNull();
  expect(follower.error).toBeNull();
  expect(leader.settled).toBe(4);
  expect(follower.settled).toBe(4);

  // And no outbox row from either -- the coverage is recorded as a gap, with
  // the skipped quantity summed rather than merely flagged.
  expect(await outboxFor(leaderOrg)).toBe(0);
  expect(await outboxFor(followerOrg)).toBe(0);
  expect(await gapFor(leaderOrg)).toBe(4);
  expect(await gapFor(followerOrg)).toBe(4);
}, 90_000);

// ── M2: the control ────────────────────────────────────────────────────────

test.skipIf(!DB_READY)('M2: a process with no sampler captures straight past the ceiling — the exact pre-change follower', async () => {
  await setConfig(K.USAGE_EXPORT_CAPTURE_ENABLED, true, `ceiling.multiproc:${RUNTAG}`);
  await setConfig(K.USAGE_EXPORT_MAX_BACKLOG, CEILING, `ceiling.multiproc:${RUNTAG}`);
  await setConfig(K.USAGE_EXPORT_BACKLOG_SAMPLE_SECONDS, 1, `ceiling.multiproc:${RUNTAG}`);
  await fillBacklog(CEILING + 2);

  const blindOrg = await makeOrg(pg!, { id: `org_wsc_blind_${RUNTAG}` });
  orgs.push(blindOrg);

  const blind = await runWorker('no-sampler', blindOrg, 'blind');

  // It never sampled, so it never learned the ceiling had been reached, so it
  // captured. This is not the desired behaviour -- it is the behaviour every
  // follower had, and the reason M1 is worth running.
  expect(blind.sampled).toBeNull();
  expect(blind.mode).toBe('capture');
  expect(blind.error).toBeNull();
  expect(await outboxFor(blindOrg)).toBe(1);
  expect(await gapFor(blindOrg)).toBe(0);
}, 90_000);

// ── M3: two writers, one ceiling, a leader change in between ───────────────

test.skipIf(!DB_READY)('M3: the ceiling survives a leader change and a blue-green overlap', async () => {
  await setConfig(K.USAGE_EXPORT_CAPTURE_ENABLED, true, `ceiling.multiproc:${RUNTAG}`);
  await setConfig(K.USAGE_EXPORT_MAX_BACKLOG, CEILING, `ceiling.multiproc:${RUNTAG}`);
  await setConfig(K.USAGE_EXPORT_BACKLOG_SAMPLE_SECONDS, 1, `ceiling.multiproc:${RUNTAG}`);
  await fillBacklog(CEILING + 2);

  // Two processes that both believe they are the leader -- which is exactly
  // what a blue-green swap produces for a few seconds, and what a handover
  // based on a published value would have to survive. Nothing here is
  // published, so there is no handover to get wrong.
  const orgA = await makeOrg(pg!, { id: `org_wsc_bgA_${RUNTAG}` });
  const orgB = await makeOrg(pg!, { id: `org_wsc_bgB_${RUNTAG}` });
  orgs.push(orgA, orgB);

  const [a, b] = await Promise.all([
    runWorker('leader', orgA, 'bgA'),
    runWorker('leader', orgB, 'bgB'),
  ]);

  expect(a.pid).not.toBe(b.pid);
  expect(a.mode).toBe('shed');
  expect(b.mode).toBe('shed');
  expect(await outboxFor(orgA)).toBe(0);
  expect(await outboxFor(orgB)).toBe(0);
  expect(await gapFor(orgA)).toBe(4);
  expect(await gapFor(orgB)).toBe(4);
}, 90_000);

// ── M4: below the ceiling every process still captures ─────────────────────

test.skipIf(!DB_READY)('M4: below the ceiling a follower captures exactly one row, like the leader', async () => {
  // The mirror of M1: sampling in every process must not turn into shedding in
  // every process. A ceiling that is always on is not a ceiling.
  await setConfig(K.USAGE_EXPORT_CAPTURE_ENABLED, true, `ceiling.multiproc:${RUNTAG}`);
  await setConfig(K.USAGE_EXPORT_MAX_BACKLOG, 10_000, `ceiling.multiproc:${RUNTAG}`);
  await setConfig(K.USAGE_EXPORT_BACKLOG_SAMPLE_SECONDS, 1, `ceiling.multiproc:${RUNTAG}`);

  const orgId = await makeOrg(pg!, { id: `org_wsc_under_${RUNTAG}` });
  orgs.push(orgId);

  const follower = await runWorker('follower', orgId, 'under');
  expect(follower.mode).toBe('capture');
  expect(follower.shedding).toBe(false);
  expect(await outboxFor(orgId)).toBe(1);
  expect(await gapFor(orgId)).toBe(0);

  const [row]: any = await pg!`SELECT quantity, settlement_from, settlement_to FROM billing_usage_outbox WHERE org_id = ${orgId}`;
  expect(Number(row.quantity)).toBe(4);
  expect(Number(row.settlement_from)).toBe(0);
  expect(Number(row.settlement_to)).toBe(4);
}, 90_000);
