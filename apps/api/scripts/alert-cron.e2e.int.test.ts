// alert-cron end to end on real Postgres: the real script, as systemd runs it, against
// the real migrated schema (both migration lanes, as api-int applies them).
//
// Prod us-east 2026-11-23: platinum-alert-cron failed about 1 run in 6 for days and the
// region had no alerting. Nothing in CI ran the cron as a whole: every test called one
// piece of it. This one does, so a PR that adds a check the real schema cannot answer, a
// check that throws, or a step that makes the run slow fails here, before a deploy.
// It also proves the dead-man's switch end to end: the run records its heartbeat, and
// status.ts reads it as fresh, then as stale once it ages past the limit.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { join } from 'node:path';
import { dbTest, intPg, DB_READY } from '../src/test/integration';
import { url } from '../src/db/client';
import { RUN_HEARTBEAT_KEY } from './alert-cron';
import { checkAlertCron, ALERT_CRON_STALE_SEC, __resetAlertCronWatchForTests } from '../src/status';

const API = join(import.meta.dir, '..');
let pg: ReturnType<typeof postgres> | null = null;

beforeAll(() => { if (DB_READY) pg = intPg(1); });
afterAll(async () => { await pg?.end({ timeout: 5 }); });

async function runCron(): Promise<{ code: number; out: string; ms: number }> {
  const t0 = Date.now();
  const p = Bun.spawn(['bun', 'scripts/alert-cron.ts'], {
    cwd: API,
    // Only what the unit gives it, plus the test database. No PT_SENTRY_DSN: nothing leaves.
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATABASE_URL: process.env.DATABASE_URL ?? url },
    stdout: 'pipe', stderr: 'pipe',
  });
  const killer = setTimeout(() => p.kill(), 90_000);
  const code = await p.exited;
  clearTimeout(killer);
  const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  return { code, out, ms: Date.now() - t0 };
}

const ageRead = () => async () => {
  const [r] = await pg!`SELECT EXTRACT(EPOCH FROM (now() - updated_at))::float8 AS age FROM region_state WHERE key = ${RUN_HEARTBEAT_KEY}`;
  return r?.age == null ? null : Number(r.age);
};

describe('alert-cron, the whole run, on the real schema', () => {
  dbTest('exits 0, every check answers, well inside the limits, and records its heartbeat', async () => {
    await pg!`DELETE FROM region_state WHERE key = ${RUN_HEARTBEAT_KEY}`;
    const r = await runCron();
    expect(r.code, r.out).toBe(0);
    expect(r.out, 'a FATAL means a run would fail the unit on a CP').not.toContain('FATAL');
    const m = /failed=(\d+)\/(\d+)/.exec(r.out);
    expect(m, `no metrics line:\n${r.out}`).not.toBeNull();
    expect(Number(m![2]), 'checks ran').toBeGreaterThan(50);
    expect(Number(m![1]), `checks the real schema could not answer:\n${r.out}`).toBe(0);
    expect(r.out).toMatch(/\[alert-cron\] run took \d+\.\d s/);
    // An empty test database answers in well under a second; 30 s here is a cron that
    // would need most of its 40 s check budget on prod's data.
    expect(r.ms, r.out).toBeLessThan(30_000);
    const [hb] = await pg!`SELECT value, EXTRACT(EPOCH FROM (now() - updated_at))::float8 AS age FROM region_state WHERE key = ${RUN_HEARTBEAT_KEY}`;
    expect(hb, 'the run recorded its heartbeat').toBeDefined();
    expect(Number(hb.age)).toBeLessThan(60);
    expect(typeof hb.value.ms).toBe('number');
    expect(String(hb.value.release)).toStartWith('alert-cron+');
    // The database capacity check ran on this database and kept its window (src/dbCapacityAlert.ts).
    expect(r.out).toMatch(/\[alert-cron\] db capacity global: \d+\/\d+ connections, on CPU \d+\.\d\d/);
    const [cap] = await pg!`SELECT value FROM region_state WHERE key = 'alert.db_capacity'`;
    expect(cap?.value?.global?.busy?.length, 'the run saved its samples').toBeGreaterThanOrEqual(1);
  }, 120_000);

  dbTest("the dead-man's switch reads that heartbeat: fresh, then stale past the limit", async () => {
    __resetAlertCronWatchForTests();
    const reports: string[] = [];
    const report = (line: string) => { reports.push(line); };
    expect((await checkAlertCron(ageRead(), report, () => true)).stale).toBe(false);
    expect(reports).toHaveLength(0);
    await pg!`UPDATE region_state SET updated_at = now() - make_interval(secs => ${ALERT_CRON_STALE_SEC + 60}) WHERE key = ${RUN_HEARTBEAT_KEY}`;
    const v = await checkAlertCron(ageRead(), report, () => true);
    expect(v.stale).toBe(true);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain('platinum-alert-cron has not completed a run');
    // A fresh run clears it.
    const r = await runCron();
    expect(r.code, r.out).toBe(0);
    expect((await checkAlertCron(ageRead(), report, () => true)).stale).toBe(false);
    expect(reports).toHaveLength(1);
  }, 180_000);
});
