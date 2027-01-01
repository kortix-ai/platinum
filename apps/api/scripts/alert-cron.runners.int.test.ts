// The runner checks in alert-cron, on real Postgres: each one fires on the
// shape of data it exists for, and stays 0 on an empty fleet (no runners set
// up, the state of most deployments) and on healthy runner data.
//
// The predicates are read out of alert-cron.ts and run as written, with their
// ${cfg.*} thresholds bound to readConfig()'s defaults. Every case runs in a
// transaction that first empties the runner tables and is always rolled back.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dbTest, intPg, DB_READY } from '../src/test/integration';
import { cleanupOrg, makeOrg } from '../src/test/factories';
import { evaluate, gather, readConfig, type Metrics } from './alert-cron';

const cfg = readConfig({ PT_ENV: 'production' }); // production evaluates the webhook silence check
const SRC = readFileSync(join(import.meta.dir, 'alert-cron.ts'), 'utf8');

/** The check `key`'s SQL from alert-cron.ts, its ${cfg.x} bound to the defaults. */
function predicate(key: string): string {
  const m = SRC.match(new RegExp(`\\['${key}', sql\`([\\s\\S]*?)\`\\]`));
  if (!m) throw new Error(`${key} predicate not found in alert-cron.ts`);
  return m[1]!.replace(/\$\{cfg\.(\w+)\}/g, (_, k: string) => {
    const v = (cfg as any)[k];
    if (typeof v !== 'number') throw new Error(`cfg.${k} is not a number`);
    return String(v);
  });
}
const RUNNER_KEYS = ['runnerQueueStuck', 'runnerQueueDetail', 'runnerSpawnFailed', 'runnerVmsLeaked', 'runnerWebhookSilentSec'] as const;

let pg: ReturnType<typeof postgres> | null = null;
let org = '';
let seq = 0;
const tag = `${process.pid}${Date.now().toString(36)}`;
class Rollback extends Error {}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1);
  org = await makeOrg(pg);
});

afterAll(async () => {
  if (!pg) return;
  if (org) await cleanupOrg(pg, org).catch(() => {});
  await pg.end();
});

type Tx = postgres.TransactionSql;

/** Run `body` on empty runner tables, in a transaction that is always rolled back. */
async function onEmptyRunners<T>(body: (tx: Tx) => Promise<T>): Promise<T> {
  let out: T | undefined;
  try {
    await pg!.begin(async (tx) => {
      for (const t of ['runner_vms', 'runner_jobs', 'runner_runs', 'runner_spawn_failures', 'runner_webhook_deliveries', 'runner_repos', 'runner_installations']) {
        await tx.unsafe(`DELETE FROM ${t}`);
      }
      out = await body(tx);
      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  return out as T;
}

const measure = async (tx: Tx, key: string): Promise<any> => ((await tx.unsafe(predicate(key))) as any[])[0].n;

async function repo(tx: Tx, name: string, enabled: boolean) {
  await tx`INSERT INTO runner_repos (org_id, full_name, enabled) VALUES (${org}, ${name}, ${enabled})`;
}

/** A job; ages are minutes before now(). */
async function job(tx: Tx, o: { repo: string; status: string; createdMin: number; seenMin?: number; completedMin?: number; label?: string }): Promise<number> {
  const id = 9_000_000 + ++seq;
  await tx`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at, seen_at, completed_at)
           VALUES (${org}, ${id}, ${id}, ${o.repo}, 'build', ${o.label ?? 'platinum-4cpu'}, ${o.status},
                   now() - make_interval(mins => ${o.createdMin}),
                   ${o.seenMin === undefined ? null : tx`now() - make_interval(mins => ${o.seenMin})`},
                   ${o.completedMin === undefined ? null : tx`now() - make_interval(mins => ${o.completedMin})`})`;
  return id;
}

async function vm(tx: Tx, o: { state: string; createdMin: number; jobId?: number }) {
  const n = ++seq;
  await tx`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, created_at, job_id)
           VALUES (${`sbx_ra_${tag}_${n}`}, ${org}, 'acme/app', 'platinum-4cpu', ${`run-${tag}-${n}`}, ${o.state},
                   now() - make_interval(mins => ${o.createdMin}), ${o.jobId ?? null})`;
}

async function spawnFailure(tx: Tx, o: { agoMin: number; jobId?: number }) {
  await tx`INSERT INTO runner_spawn_failures (id, org_id, failed_at, repo, label, attempts, reason, job_id)
           VALUES (${`rsf_${tag}_${++seq}`}, ${org}, now() - make_interval(mins => ${o.agoMin}), 'acme/app', 'platinum-4cpu',
                   ${o.jobId === undefined ? 3 : 0}, ${o.jobId === undefined ? 'boot: timed out' : 'size over the org limit'}, ${o.jobId ?? null})`;
}

/** `n` deliveries `everyMin` apart, the newest `newestMin` minutes ago. */
async function deliveries(tx: Tx, n: number, everyMin: number, newestMin: number) {
  for (let i = 0; i < n; i++) {
    await tx`INSERT INTO runner_webhook_deliveries (id, org_id, received_at, kind)
             VALUES (${`d_${tag}_${++seq}`}, ${org}, now() - make_interval(mins => ${newestMin + i * everyMin}), 'workflow_job')`;
  }
}

const zero = Object.fromEntries(RUNNER_KEYS.map((k) => [k, 0])) as unknown as Metrics;
const fired = (m: Partial<Metrics>, detail = '') =>
  evaluate({ ...zero, ...m } as Metrics, cfg, undefined, '', '', '', '', '', '', '', '', detail).filter((a) => a.key.startsWith('runner_'));

describe('runner alerts: evaluate', () => {
  test('defaults', () => {
    expect([cfg.runnerQueueStuckMin, cfg.runnerSpawnWindowMin, cfg.runnerSpawnFailCount, cfg.runnerVmMaxHours,
            cfg.runnerVmAfterJobMin, cfg.runnerWebhookSilentMin, cfg.runnerWebhookMinDeliveries]).toEqual([15, 15, 5, 13, 30, 60, 20]);
    expect(readConfig({ PT_ALERT_RUNNER_QUEUE_STUCK_MIN: '30' }).runnerQueueStuckMin).toBe(30);
  });

  test('all zero: nothing fires', () => {
    expect(fired({})).toEqual([]);
  });

  test('each runner metric pages at its threshold and not below', () => {
    const q = fired({ runnerQueueStuck: 2 }, 'org_x acme/app platinum-4cpu (2 queued, oldest 22m)');
    expect(q.map((a) => [a.key, a.severity, a.count])).toEqual([['runner_queue_stuck', 'critical', 2]]);
    expect(q[0]!.message).toContain('acme/app platinum-4cpu (2 queued, oldest 22m)');

    expect(fired({ runnerSpawnFailed: 4 })).toEqual([]);
    expect(fired({ runnerSpawnFailed: 5 }).map((a) => [a.key, a.severity])).toEqual([['runner_spawn_failed', 'warning']]);

    expect(fired({ runnerVmsLeaked: 1 }).map((a) => [a.key, a.severity])).toEqual([['runner_vm_leaked', 'warning']]);

    expect(fired({ runnerWebhookSilentSec: 3599 })).toEqual([]);
    const w = fired({ runnerWebhookSilentSec: 3 * 3600 });
    expect(w.map((a) => [a.key, a.severity, a.count])).toEqual([['runner_webhooks_silent', 'critical', 3]]);
  });
});

describe('runner alerts: on Postgres', () => {
  dbTest('gather() answers every runner check on the migrated schema', async () => {
    const g = await gather(pg!, cfg);
    for (const k of [...RUNNER_KEYS, 'runnerControllerAgeSec', 'runnerQueueP90Sec', 'runnerOrgsAtCap', 'runnerCapDetail'] as const) {
      expect(g.keys).toContain(k);
      expect(g.failed).not.toContain(k);
    }
  });

  dbTest('no runner rows at all: every check is 0 and nothing fires', async () => {
    const r = await onEmptyRunners(async (tx) => Promise.all(RUNNER_KEYS.map((k) => measure(tx, k))));
    expect(r).toEqual([0, '', 0, 0, 0]);
  });

  dbTest('queue: quiet on healthy and excused jobs, fires on a job queued 20 min on an enabled repo', async () => {
    const r = await onEmptyRunners(async (tx) => {
      await repo(tx, 'acme/app', true);
      await repo(tx, 'acme/off', false);
      await job(tx, { repo: 'acme/app', status: 'queued', createdMin: 2, seenMin: 2 });          // just queued
      await job(tx, { repo: 'acme/app', status: 'in_progress', createdMin: 60, seenMin: 60 });   // picked up
      await job(tx, { repo: 'acme/app', status: 'completed', createdMin: 90, completedMin: 80 });
      await job(tx, { repo: 'acme/off', status: 'queued', createdMin: 40, seenMin: 40 });        // repo disabled
      await job(tx, { repo: 'acme/app', status: 'queued', createdMin: 60, seenMin: 3 });         // waited on approval, queued 3 min
      await job(tx, { repo: 'acme/app', status: 'queued', createdMin: 30 * 60, seenMin: 30 * 60 }); // past 24 h: GitHub cancelled it
      const refused = await job(tx, { repo: 'acme/app', status: 'queued', createdMin: 40, seenMin: 40, label: 'platinum-64cpu' });
      await spawnFailure(tx, { agoMin: 39, jobId: refused });                                    // the org's config: excused
      const healthy = [await measure(tx, 'runnerQueueStuck'), await measure(tx, 'runnerQueueDetail')];
      await job(tx, { repo: 'acme/app', status: 'queued', createdMin: 21, seenMin: 20 });
      await job(tx, { repo: 'acme/app', status: 'queued', createdMin: 25, seenMin: 25 });
      return { healthy, bad: [await measure(tx, 'runnerQueueStuck'), await measure(tx, 'runnerQueueDetail')] };
    });
    expect(r.healthy).toEqual([0, '']);
    expect(r.bad[0]).toBe(2);
    expect(r.bad[1]).toBe(`${org} acme/app platinum-4cpu (2 queued, oldest 25m)`);
    expect(fired({ runnerQueueStuck: r.bad[0] }, r.bad[1]).map((a) => a.key)).toEqual(['runner_queue_stuck']);
  });

  dbTest('spawn failures: refusals and old failures do not count; a burst does', async () => {
    const r = await onEmptyRunners(async (tx) => {
      for (let i = 0; i < 10; i++) await spawnFailure(tx, { agoMin: 1, jobId: 8_000_000 + i }); // label refusals
      for (let i = 0; i < 10; i++) await spawnFailure(tx, { agoMin: 30 + i });                  // outside the window
      for (let i = 0; i < 4; i++) await spawnFailure(tx, { agoMin: i });
      const below = await measure(tx, 'runnerSpawnFailed');
      await spawnFailure(tx, { agoMin: 5 });
      return { below, burst: await measure(tx, 'runnerSpawnFailed') };
    });
    expect(r.below).toBe(4);
    expect(fired({ runnerSpawnFailed: r.below })).toEqual([]);
    expect(r.burst).toBe(5);
    expect(fired({ runnerSpawnFailed: r.burst }).map((a) => a.key)).toEqual(['runner_spawn_failed']);
  });

  dbTest('leaked VMs: quiet on live and finished VMs, fires on an old one and one whose job ended long ago', async () => {
    const r = await onEmptyRunners(async (tx) => {
      const running = await job(tx, { repo: 'acme/app', status: 'in_progress', createdMin: 60, seenMin: 60 });
      const justDone = await job(tx, { repo: 'acme/app', status: 'completed', createdMin: 30, completedMin: 5 });
      const longDone = await job(tx, { repo: 'acme/app', status: 'completed', createdMin: 120, completedMin: 45 });
      await vm(tx, { state: 'busy', createdMin: 60, jobId: running });
      await vm(tx, { state: 'idle', createdMin: 5 });
      await vm(tx, { state: 'reaping', createdMin: 30, jobId: justDone });     // the reap is under way
      await vm(tx, { state: 'done', createdMin: 20 * 60, jobId: longDone });   // ended: not live
      await vm(tx, { state: 'failed', createdMin: 48 * 60 });
      const healthy = await measure(tx, 'runnerVmsLeaked');
      await vm(tx, { state: 'busy', createdMin: 14 * 60 });                    // past the 12 h VM limit
      await vm(tx, { state: 'idle', createdMin: 120, jobId: longDone });       // its job finished 45 min ago
      return { healthy, bad: await measure(tx, 'runnerVmsLeaked') };
    });
    expect(r.healthy).toBe(0);
    expect(r.bad).toBe(2);
    expect(fired({ runnerVmsLeaked: r.bad }).map((a) => a.key)).toEqual(['runner_vm_leaked']);
  });

  dbTest('webhooks: quiet while traffic flows, at a weekend-length gap seen before, with little history or no enabled repo', async () => {
    const flowing = await onEmptyRunners(async (tx) => {
      await repo(tx, 'acme/app', true);
      await deliveries(tx, 30, 10, 5);                  // every 10 min, newest 5 min ago
      return measure(tx, 'runnerWebhookSilentSec');
    });
    expect(flowing).toBe(0);

    const noRepo = await onEmptyRunners(async (tx) => {
      await repo(tx, 'acme/app', false);
      await deliveries(tx, 30, 10, 180);                // silent 3 h, but nothing is enabled
      return measure(tx, 'runnerWebhookSilentSec');
    });
    expect(noRepo).toBe(0);

    const weekend = await onEmptyRunners(async (tx) => {
      await repo(tx, 'acme/app', true);
      await deliveries(tx, 20, 10, 9 * 24 * 60);        // 9 days ago
      await deliveries(tx, 20, 10, 2 * 24 * 60);        // then silent ~7 days, then 2 days ago: a 7-day gap is on record
      return measure(tx, 'runnerWebhookSilentSec');
    });
    expect(weekend).toBe(0);

    const thin = await onEmptyRunners(async (tx) => {
      await repo(tx, 'acme/app', true);
      await deliveries(tx, 19, 10, 180);                // below runnerWebhookMinDeliveries
      return measure(tx, 'runnerWebhookSilentSec');
    });
    expect(thin).toBe(0);
  });

  dbTest('webhooks: fires on a 3 h silence after steady traffic', async () => {
    const silent = await onEmptyRunners(async (tx) => {
      await repo(tx, 'acme/app', true);
      await deliveries(tx, 30, 10, 180);                // every 10 min until 3 h ago
      return measure(tx, 'runnerWebhookSilentSec');
    });
    expect(silent).toBeGreaterThanOrEqual(180 * 60);
    expect(silent).toBeLessThan(182 * 60);
    expect(fired({ runnerWebhookSilentSec: silent }).map((a) => a.key)).toEqual(['runner_webhooks_silent']);
  });
});

// The runner cap. The controller's heartbeat carries, per org, when its pass
// first and last saw the org at its runner cap (capped: since, seen_at), and
// every stretch at cap, ended or not (cap_spans). Only waits that began while
// the org was already at its cap are the cap's: a job already waiting when the
// cap was reached still counts, and an observation no pass renewed for 5
// minutes is not current.
describe('runner alerts: the runner cap', () => {
  type Seen = { sinceMin: number; seenMin: number; live: number; cap: number; waiting: number };
  /** The controller heartbeat, its times given in minutes before the transaction's now(). */
  async function capBeat(tx: Tx, o: { capped?: Record<string, Seen>; ended?: Record<string, Array<{ sinceMin: number; untilMin: number }>> }) {
    const [row] = await tx`SELECT now() AS t`;
    const at = (min: number) => new Date(new Date(row!.t).getTime() - min * 60_000).toISOString();
    const capped: Record<string, unknown> = {};
    const spans: unknown[] = [];
    for (const [k, c] of Object.entries(o.capped ?? {})) {
      capped[k] = { live: c.live, cap: c.cap, waiting: c.waiting, since: at(c.sinceMin), seen_at: at(c.seenMin) };
      spans.push({ org: k, since: at(c.sinceMin), until: at(c.seenMin), open: true });
    }
    for (const [k, ss] of Object.entries(o.ended ?? {})) for (const s of ss) spans.push({ org: k, since: at(s.sinceMin), until: at(s.untilMin) });
    await tx`DELETE FROM region_state WHERE key = 'runners.controller'`;
    await tx`INSERT INTO region_state (key, value, updated_by) VALUES ('runners.controller',
             ${tx.json({ passed_at: at(0), capped, cap_spans: spans } as any)}, 'alert-cron.runners.int.test')`;
  }
  /** A job that started: created `createdMin` and started `startedMin` minutes before now(). */
  async function started(tx: Tx, createdMin: number, startedMin: number) {
    const id = 9_500_000 + ++seq;
    await tx`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at, seen_at, started_at)
             VALUES (${org}, ${id}, ${id}, 'acme/app', 'build', 'platinum-4cpu', 'in_progress',
                     now() - make_interval(mins => ${createdMin}), now() - make_interval(mins => ${createdMin}),
                     now() - make_interval(mins => ${startedMin}))`;
  }
  const atCap = (sinceMin: number, seenMin = 0): Record<string, Seen> => ({ [org]: { sinceMin, seenMin, live: 3, cap: 3, waiting: 2 } });

  dbTest('p90: slow starts that began before the org reached its cap still count', async () => {
    const p90 = await onEmptyRunners(async (tx) => {
      await repo(tx, 'acme/app', true);
      for (let i = 0; i < 3; i++) await started(tx, 12, 2);       // 10 min waits, begun before the cap (8 min ago)
      await capBeat(tx, { capped: atCap(8) });
      return measure(tx, 'runnerQueueP90Sec');
    });
    expect(p90).toBe(600);
  });

  dbTest('p90: waits that began at cap are left out', async () => {
    const p90 = await onEmptyRunners(async (tx) => {
      await repo(tx, 'acme/app', true);
      for (let i = 0; i < 3; i++) await started(tx, 7, 1);        // began 1 min after the cap was reached
      for (let i = 0; i < 3; i++) await job(tx, { repo: 'acme/app', status: 'queued', createdMin: 6, seenMin: 6 });
      await capBeat(tx, { capped: atCap(8) });
      return measure(tx, 'runnerQueueP90Sec');
    });
    expect(p90).toBe(0);
  });

  dbTest('p90: after the cap ends, only the wait past its end counts', async () => {
    const p90 = await onEmptyRunners(async (tx) => {
      await repo(tx, 'acme/app', true);
      // At cap from 20 to 10 min ago; these began waiting 15 min ago and started 4 min ago.
      for (let i = 0; i < 3; i++) await started(tx, 15, 4);
      await capBeat(tx, { ended: { [org]: [{ sinceMin: 20, untilMin: 10 }] } });
      return measure(tx, 'runnerQueueP90Sec');
    });
    expect(p90).toBe(360);
  });

  dbTest('queue_stuck: a job queued before the cap was reached still pages; one queued at cap does not', async () => {
    const r = await onEmptyRunners(async (tx) => {
      await repo(tx, 'acme/app', true);
      await capBeat(tx, { capped: atCap(25) });
      await job(tx, { repo: 'acme/app', status: 'queued', createdMin: 20, seenMin: 20 });   // began at cap
      const capOnly = [await measure(tx, 'runnerQueueStuck'), await measure(tx, 'runnerQueueDetail')];
      await job(tx, { repo: 'acme/app', status: 'queued', createdMin: 40, seenMin: 40 });   // waiting before the cap
      return { capOnly, before: [await measure(tx, 'runnerQueueStuck'), await measure(tx, 'runnerQueueDetail')] };
    });
    expect(r.capOnly).toEqual([0, '']);
    expect(r.before[0]).toBe(1);
    expect(r.before[1]).toBe(`${org} acme/app platinum-4cpu (1 queued, oldest 40m)`);
  });

  dbTest('an observation no pass renewed ages out, though the heartbeat is fresh', async () => {
    const r = await onEmptyRunners(async (tx) => {
      await repo(tx, 'acme/app', true);
      // Last seen at cap 30 min ago (a suspended org, a failing per-org pass).
      await capBeat(tx, { capped: atCap(60, 30) });
      await job(tx, { repo: 'acme/app', status: 'queued', createdMin: 20, seenMin: 20 });   // after the last sighting
      return { atCap: await measure(tx, 'runnerOrgsAtCap'), detail: await measure(tx, 'runnerCapDetail'), stuck: await measure(tx, 'runnerQueueStuck') };
    });
    expect(r).toEqual({ atCap: 0, detail: '', stuck: 1 });
  });

  dbTest('a fresh observation: the org is at cap, named with its live runner VMs', async () => {
    const r = await onEmptyRunners(async (tx) => {
      await capBeat(tx, { capped: atCap(3) });
      return { n: await measure(tx, 'runnerOrgsAtCap'), detail: await measure(tx, 'runnerCapDetail') };
    });
    expect(r).toEqual({ n: 1, detail: `${org}: 3/3 live runner VMs, 2 jobs waiting` });
    const a = evaluate({ ...zero, runnerOrgsAtCap: r.n } as Metrics, cfg, undefined, '', '', '', '', '', '', '', '', '', r.detail)
      .find((x) => x.key === 'runner_org_at_cap')!;
    // The cap counts every live VM (creating, booting, idle, busy, reaping), not the busy ones.
    expect(a.message).toContain('live runner VMs (creating, booting, idle, busy or reaping)');
    expect(a.message).not.toMatch(/runners busy|allows busy/);
  });
});
