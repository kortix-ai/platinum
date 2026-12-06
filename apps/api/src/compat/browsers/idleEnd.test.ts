// The compat idle sweep's decisions (idleEnd.ts endIdle / endIdleSessions), with the database
// and the browsers service faked at its deps: the claim and its re-checks, which idle Kernel and
// Anchor sessions are saved before they end, and that every claimed one ends whether or not its
// save worked, unless a client came back. The SQL runs against real Postgres in idleEnd.int.test.ts.

import { describe, expect, test } from 'bun:test';
import { BrowserError } from '../../browsers/service';
import { BOOK } from './core/mapping';
import {
  HEALTH_GAP_MS, HEALTH_MARGIN_MS, HEALTH_SLOW_MS, IDLE_SLACK_MIN, endIdle, endIdleSessions, idleEndReason,
  type IdleDeps, type IdleHealth, type IdleRow,
} from './idleEnd';

function deps(rows: IdleRow[], over: Partial<IdleDeps> & { checks?: boolean[] } = {}) {
  const ops: string[] = [];
  const checks = [...(over.checks ?? [])];
  const d: IdleDeps = {
    rows: async () => rows,
    beatsFresh: async () => true,
    claim: async (r) => { ops.push(`claim ${r.id}`); return { mark: 1000, state: r.state }; },
    stillIdle: async (r) => { ops.push(`check ${r.id}`); return checks.length ? checks.shift()! : true; },
    release: async (r) => { ops.push(`release ${r.id}`); },
    save: async (auth, id, pid) => { ops.push(`save ${auth.orgId} ${id} ${pid}`); },
    remove: async (auth, id) => { ops.push(`delete ${auth.orgId} ${id}`); },
    record: async (r) => { ops.push(`record ${r.id}`); return true; },
    tried: async (r) => { ops.push(`tried ${r.id}`); },
    ...over,
  };
  return { d, ops };
}

const row = (id: string, meta: Record<string, string>, state = 'running'): IdleRow => ({
  id, org_id: 'org_1', sandbox_id: `sbx_${id}`, state, metadata: { [BOOK.vendor]: 'kernel', [BOOK.idleEnd]: '1', ...meta },
});
const RELEASE = { [BOOK.profile]: 'bpf_P', [BOOK.persist]: 'release' };

describe('endIdle', () => {
  test('a session this layer saves at its release: claimed, re-checked, saved while Chromium runs, re-checked, deleted', async () => {
    const { d, ops } = deps([]);
    expect(await endIdle(row('brw_A', RELEASE), d)).toEqual({ id: 'brw_A', ended: true, saved: 'saved' });
    expect(ops).toEqual(['claim brw_A', 'check brw_A', 'save org_1 brw_A bpf_P', 'check brw_A', 'delete org_1 brw_A', 'record brw_A']);
  });

  test('a session the native API saves at every stop, or one with no profile: claimed, re-checked, deleted', async () => {
    const { d, ops } = deps([]);
    expect(await endIdle(row('brw_N', { [BOOK.profile]: 'bpf_P', [BOOK.persist]: 'native' }), d)).toEqual({ id: 'brw_N', ended: true, saved: 'native' });
    expect(await endIdle(row('brw_0', {}, 'stopped'), d)).toEqual({ id: 'brw_0', ended: true, saved: 'none' });
    expect(ops).toEqual(['claim brw_N', 'check brw_N', 'delete org_1 brw_N', 'record brw_N', 'claim brw_0', 'check brw_0', 'delete org_1 brw_0', 'record brw_0']);
  });

  test('not claimed (another pass, its owner, or a client got there first): nothing is done', async () => {
    const { d, ops } = deps([], { claim: async () => null });
    expect(await endIdle(row('brw_X', RELEASE), d)).toMatchObject({ ended: false, skipped: 'not_claimed' });
    expect(ops).toEqual([]);
  });

  test('a client back before the save: no save, no delete, the mark given back', async () => {
    const { d, ops } = deps([], { checks: [false] });
    expect(await endIdle(row('brw_B', RELEASE), d)).toMatchObject({ ended: false, skipped: 'active_again', saved: 'not_saved' });
    expect(ops).toEqual(['claim brw_B', 'check brw_B', 'release brw_B']);
  });

  test('a client back during the save: saved, but not deleted', async () => {
    const { d, ops } = deps([], { checks: [true, false] });
    expect(await endIdle(row('brw_D', RELEASE), d)).toMatchObject({ ended: false, skipped: 'active_again', saved: 'saved' });
    expect(ops).toEqual(['claim brw_D', 'check brw_D', 'save org_1 brw_D bpf_P', 'check brw_D', 'release brw_D']);
  });

  test('a paused one this layer saves at release (its state changed under the claim) is never deleted unsaved', async () => {
    const { d, ops } = deps([]);
    expect(await endIdle(row('brw_P', RELEASE, 'stopped'), d)).toMatchObject({ ended: false, skipped: 'active_again' });
    expect(ops).toEqual(['claim brw_P', 'release brw_P']);
  });

  test('a failed save still ends the session, and records the failure', async () => {
    const { d, ops } = deps([], { save: async () => { throw new BrowserError(502, 'browser_profile_save_failed', 'guest timeout'); } });
    expect(await endIdle(row('brw_F', RELEASE), d)).toEqual({ id: 'brw_F', ended: true, saved: 'not_saved', why: 'profile save failed: guest timeout' });
    expect(ops).toEqual(['claim brw_F', 'check brw_F', 'check brw_F', 'delete org_1 brw_F', 'record brw_F']);
  });

  test('a delete a live child refuses: the mark given back, tried again later, not recorded', async () => {
    const { d, ops } = deps([], { remove: async () => { throw new BrowserError(409, 'sandbox_has_children', 'has a child'); } });
    expect(await endIdle(row('brw_C', {}), d)).toMatchObject({ ended: false, skipped: 'has_children' });
    expect(ops).toEqual(['claim brw_C', 'check brw_C', 'release brw_C', 'tried brw_C']);
  });

  test('any other failure gives the mark back and throws', async () => {
    const { d, ops } = deps([], { remove: async () => { throw new Error('database down'); } });
    expect(await endIdle(row('brw_E', {}), d).catch((e) => e.message)).toBe('database down');
    expect(ops).toEqual(['claim brw_E', 'check brw_E', 'release brw_E']);
  });

  test('the reason it ended, per vendor', () => {
    expect(idleEndReason('kernel', '1')).toBe('ended after 1 idle minute (Kernel timeout_seconds)');
    expect(idleEndReason('anchor', '5')).toBe('ended after 5 idle minutes (Anchor idle_timeout)');
  });
});

/** A sweep that has run healthy for a day: health never holds it back. */
const healthy = (): IdleHealth => ({ healthySince: Date.now() - 86_400_000, lastHealthy: Date.now() - 1000 });

describe('endIdleSessions', () => {
  test('one failing browser does not stop the pass, and waits before it is tried again', async () => {
    const rows = [row('brw_1', {}), row('brw_2', {}), row('brw_3', {})];
    const { d, ops } = deps(rows, {
      remove: async (_a, id) => { if (id === 'brw_2') throw new Error('guest unreachable'); ops.push(`delete ${id}`); },
    });
    const out = await endIdleSessions(d, () => true, healthy());
    expect(ops.filter((o) => o.startsWith('delete') || o.startsWith('tried'))).toEqual(['delete brw_1', 'tried brw_2', 'delete brw_3']);
    expect(out!.map((o) => o.id)).toEqual(['brw_1', 'brw_3']);
  });

  test('a pass that loses its lead stops before the next browser', async () => {
    const rows = [row('brw_1', {}), row('brw_2', {})];
    let leads = 1;
    const { d, ops } = deps(rows);
    const out = await endIdleSessions(d, () => leads-- > 0, healthy());
    expect(ops.filter((o) => o.startsWith('delete'))).toEqual(['delete org_1 brw_1']);
    expect(out!.at(-1)).toMatchObject({ id: 'brw_2', ended: false, skipped: 'not_leader' });
  });
});

describe('the sweep ends nothing until the database has been healthy for the idle window and more', () => {
  const kernel1 = row('brw_K', { [BOOK.idleEnd]: '1' });
  const window1 = 60_000 + IDLE_SLACK_MIN * 60_000 + HEALTH_MARGIN_MS;

  test('after a failed pass: skipped until healthy for one idle window, the slack and the margin', async () => {
    let t = 10_000_000;
    const clock = () => t;
    const h: IdleHealth = { healthySince: 0, lastHealthy: t - 60_000 };
    // The database is down: the read fails, and the pass marks the sweep unhealthy.
    const down = deps([], { rows: async () => { throw new Error('connection terminated'); } });
    expect(await endIdleSessions(down.d, () => true, h, clock).catch((e) => e.message)).toBe('connection terminated');
    expect(h.healthySince).toBe(t);
    // Back up, the next minute: the stale clock says idle, but nothing ends yet.
    t += 60_000;
    const up = deps([kernel1]);
    expect(await endIdleSessions(up.d, () => true, h, clock)).toEqual([{ id: 'brw_K', ended: false, saved: 'none', skipped: 'unhealthy' }]);
    expect(up.ops).toEqual([]);
    // Healthy passes every minute until the window has passed: then it ends.
    while (t - h.healthySince < window1) {
      t += 60_000;
      const p = deps([kernel1]);
      const out = await endIdleSessions(p.d, () => true, h, clock);
      if (t - h.healthySince < window1) expect(out![0].skipped).toBe('unhealthy');
      else expect(out![0].ended).toBe(true);
    }
  });

  test('a slow read, a gap between passes, or a database error on one browser each count as unhealthy', async () => {
    let t = 20_000_000;
    const clock = () => t;
    const h = healthy();
    h.healthySince = t - 86_400_000; h.lastHealthy = t - 60_000;
    // Slow: the candidate read took longer than HEALTH_SLOW_MS.
    const slow = deps([kernel1], { rows: async () => { t += HEALTH_SLOW_MS + 1; return [kernel1]; } });
    expect((await endIdleSessions(slow.d, () => true, h, clock))![0].skipped).toBe('unhealthy');
    expect(h.healthySince).toBe(t);
    // A gap: no healthy pass for longer than HEALTH_GAP_MS.
    h.healthySince = t - 86_400_000; h.lastHealthy = t - HEALTH_GAP_MS - 1;
    const gap = deps([kernel1]);
    expect((await endIdleSessions(gap.d, () => true, h, clock))![0].skipped).toBe('unhealthy');
    // A database error on the first browser: the rest of the pass ends nothing.
    h.healthySince = t - 86_400_000; h.lastHealthy = t - 1000;
    const rows = [row('brw_a', {}), row('brw_b', {})];
    const partial = deps(rows, { claim: async (r) => { if (r.id === 'brw_a') throw new Error('deadlock'); return { mark: 1, state: 'running' }; } });
    const out = await endIdleSessions(partial.d, () => true, h, clock);
    expect(out!.map((o) => [o.id, o.skipped])).toEqual([['brw_b', 'unhealthy']]);
    expect(partial.ops.filter((o) => o.startsWith('delete'))).toEqual([]);
  });

  test('a standby that booted long ago and takes the lease after an outage ends nothing on its first pass', async () => {
    let t = 30_000_000;
    const clock = () => t;
    // Booted ten hours ago, never led: its clock says nothing about the outage it slept through.
    const h: IdleHealth = { healthySince: t - 36_000_000, lastHealthy: 0 };
    const first = deps([kernel1]);
    expect((await endIdleSessions(first.d, () => true, h, clock))![0].skipped).toBe('unhealthy');
    expect([h.healthySince, first.ops]).toEqual([t, []]);
    // It ends the session only once it has led, healthy, for the window.
    let ended = false;
    while (!ended) {
      t += 60_000;
      const p = deps([kernel1]);
      const out = await endIdleSessions(p.d, () => true, h, clock);
      ended = out![0].ended;
      if (!ended) expect(out![0].skipped).toBe('unhealthy');
    }
    expect(t - h.healthySince).toBeGreaterThanOrEqual(window1);
  });

  test('losing the lead starts the health clock over for the next time it leads', async () => {
    const h = healthy();
    const p = deps([row('brw_1', {}), row('brw_2', {})]);
    let leads = 1;
    await endIdleSessions(p.d, () => leads-- > 0, h);
    expect(h.lastHealthy).toBe(0);
    const again = deps([kernel1]);
    expect((await endIdleSessions(again.d, () => true, h))![0].skipped).toBe('unhealthy');
  });

  test('a live process that stopped beating: nothing ends, and the health clock starts over', async () => {
    let t = 40_000_000;
    const clock = () => t;
    const h: IdleHealth = { healthySince: t - 86_400_000, lastHealthy: t - 60_000 };
    const stale = deps([kernel1], { beatsFresh: async () => false });
    expect((await endIdleSessions(stale.d, () => true, h, clock))![0].skipped).toBe('unhealthy');
    expect([h.healthySince, stale.ops]).toEqual([t, []]);
  });

  test('a save or a delete that fails for its own reasons does not hold the others back', async () => {
    const h = healthy();
    const rows = [row('brw_a', {}), row('brw_b', {})];
    const p = deps(rows, { remove: async (_a, id) => { if (id === 'brw_a') throw new Error('guest unreachable'); p.ops.push(`delete ${id}`); } });
    const out = await endIdleSessions(p.d, () => true, h);
    expect(out!.map((o) => [o.id, o.ended])).toEqual([['brw_b', true]]);
  });
});
