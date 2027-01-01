// ch_stuck_exit on real Postgres: a killed Cloud Hypervisor is first reported
// 60 s after the kill and the orphan-device reaper usually frees its held I/O
// within a minute or two. Only an entry still present past
// CH_STUCK_EXIT_CRIT_MIN is long enough to page.
import { afterAll, afterEach, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../src/test/integration';
import { makeHost } from '../src/test/factories';
import { evaluate, gather, readConfig, CH_STUCK_EXIT_CRIT_MIN } from './alert-cron';

const cfg = readConfig({});
let pg: ReturnType<typeof postgres> | null = null;
const hosts: string[] = [];

beforeAll(() => {
  if (DB_READY) pg = intPg(1);
});

async function cleanupHosts() {
  if (!pg) return;
  for (const id of hosts.splice(0)) await pg`DELETE FROM hosts WHERE id = ${id}`;
}

afterEach(cleanupHosts);

afterAll(async () => {
  if (!pg) return;
  await cleanupHosts();
  await pg.end();
});

async function host(opts: { state?: string; heartbeatMin?: number; stuck: unknown[] }): Promise<void> {
  const id = await makeHost(pg!, {
    state: opts.state ?? 'ready',
    lastHeartbeat: new Date(Date.now() - (opts.heartbeatMin ?? 0) * 60_000),
  });
  hosts.push(id);
  await pg!`UPDATE hosts SET metadata = ${pg!.json({ chStuckExits: opts.stuck })} WHERE id = ${id}`;
}

async function counts() {
  const g = await gather(pg!, cfg);
  expect(g.failed).not.toContain('chStuckExits');
  expect(g.failed).not.toContain('chStuckExitsLong');
  return { all: g.metrics.chStuckExits, long: g.metrics.chStuckExitsLong ?? 0, metrics: g.metrics };
}

describe('ch_stuck_exit on Postgres', () => {
  dbTest('a fresh entry is counted by chStuckExits, not chStuckExitsLong, and does not page', async () => {
    const before = await counts();
    await host({ stuck: [{ sandboxId: 'sbx_fresh', pid: 1, since: new Date(Date.now() - 90_000).toISOString(), wchan: 'submit_bio_wait', threadsInD: 1 }] });
    const after = await counts();
    expect(after.all - before.all).toBe(1);
    expect(after.long - before.long).toBe(0);
    expect(evaluate(after.metrics, cfg).map((a) => a.key)).not.toContain('ch_stuck_exit');
  });

  dbTest('one past CH_STUCK_EXIT_CRIT_MIN counts only the long ones and ignores stale, gone and undated hosts', async () => {
    const before = await counts();
    const now = Date.now();
    await host({ stuck: [
      { sandboxId: 'sbx_old', pid: 2, since: new Date(now - (CH_STUCK_EXIT_CRIT_MIN + 1) * 60_000).toISOString(), wchan: 'submit_bio_wait', threadsInD: 2 },
      { sandboxId: 'sbx_new', pid: 3, since: new Date(now - 90_000).toISOString(), wchan: 'submit_bio_wait', threadsInD: 1 },
      { sandboxId: 'sbx_nosince', pid: 4, wchan: 'submit_bio_wait', threadsInD: 1 },
      { sandboxId: 'sbx_badsince', pid: 7, since: 'not-a-timestamp', wchan: 'submit_bio_wait', threadsInD: 1 },
      { sandboxId: 'sbx_impossible', pid: 8, since: '2026-99-99T99:99:99Z', wchan: 'submit_bio_wait', threadsInD: 1 },
      { sandboxId: 'sbx_badleap', pid: 9, since: '2025-02-29T00:00:00Z' },
      { sandboxId: 'sbx_badmonthday', pid: 10, since: '2024-04-31T00:00:00Z' },
      { sandboxId: 'sbx_future', pid: 11, since: new Date(now + 3600_000).toISOString() },
    ] });
    // A host that stopped heartbeating is host_silent's, and a gone host is not a live stuck exit.
    await host({ heartbeatMin: 10, stuck: [{ sandboxId: 'sbx_stale', pid: 5, since: new Date(now - 3600_000).toISOString() }] });
    await host({ state: 'gone', stuck: [{ sandboxId: 'sbx_gone', pid: 6, since: new Date(now - 3600_000).toISOString() }] });
    const after = await counts();
    expect(after.all - before.all).toBe(8);
    expect(after.long - before.long).toBe(1);
    const a = evaluate(after.metrics, cfg).find((x) => x.key === 'ch_stuck_exit');
    expect(a?.severity).toBe('critical');
    expect(a?.count).toBe(after.long);
  });
});
