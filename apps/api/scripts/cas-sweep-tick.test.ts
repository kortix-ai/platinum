// THE HOURLY FIRING, RUN FOR REAL, WITH NO DATABASE AND NO BUCKET.
//
// The timer used to fire the sweep once a day; it now fires this script 24 times.
// With storage.cas_sweep_catchup off that must add nothing: 23 firings exit at
// once, and the 04:00 one starts the sweep exactly as the timer did. Nothing here
// can reach a database or a bucket, which is the point: a firing outside the daily
// hour has to end cleanly with both gone, and the daily one has to start the sweep
// anyway. cas-sweep-tick.int.test.ts runs the same script against a real database.
import { afterAll, describe, expect, test } from 'bun:test';
import { IS_ACTIVE, START_SWEEP, tickBox } from './cas-sweep-tick.fixture';

const box = tickBox();
afterAll(() => box.remove());

// Nothing listens here: any read of the database fails, and fails fast.
const NO_DATABASE = { DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:9/none' };

describe('a firing outside the daily hour, with the knob unreadable', () => {
  test('exits 0 having started nothing, treating the knob as off', async () => {
    const r = await box.fire({ at: '2026-11-05T10:07:00Z', env: NO_DATABASE });
    expect(r.exitCode).toBe(0);
    expect(r.systemctl).toEqual([IS_ACTIVE]);
    expect(r.out).toContain('treating it as off');
    expect(r.out).toContain('not starting: outside the daily hour');
  });

  test('leaves no trace of having run: no state file, no lease, no sweep', async () => {
    const r = await box.fire({ at: '2026-11-05T10:07:00Z', env: NO_DATABASE });
    expect(box.stateExists()).toBe(false);
    expect(r.out).not.toContain('[cas-gc-s3]');
  });

  for (const at of ['2026-11-05T03:59:59Z', '2026-11-05T05:00:00Z', '2026-11-05T23:14:00Z']) {
    test(`${at} starts nothing`, async () => {
      expect((await box.fire({ at, env: NO_DATABASE })).systemctl).not.toContain(START_SWEEP);
    });
  }
});

describe('the daily firing', () => {
  for (const at of ['2026-11-05T04:00:00Z', '2026-11-05T04:14:59Z']) {
    test(`${at} starts the sweep, asking nothing of a database that is down`, async () => {
      const r = await box.fire({ at, env: NO_DATABASE });
      expect(r.exitCode).toBe(0);
      expect(r.systemctl).toEqual([IS_ACTIVE, START_SWEEP]);
      expect(r.out).toContain('the daily run');
      // Not "failed and fell through": it never looked.
      expect(r.out).not.toContain('could not read');
    });
  }

  test('a failed last run does not cost the night', async () => {
    box.writeState({ memStreak: 1, failStreak: 4, startedAt: '2026-11-05T03:00:00Z', endedAt: '2026-11-05T03:50:00Z' });
    const r = await box.fire({ at: '2026-11-05T04:07:00Z', env: NO_DATABASE });
    expect(r.systemctl).toContain(START_SWEEP);
  });

  test('a start the unit refuses fails the tick, so OnFailure pages', async () => {
    const r = await box.fire({ at: '2026-11-05T04:07:00Z', startExit: 1, env: NO_DATABASE });
    expect(r.exitCode).toBe(1);
    expect(r.out).toContain('unit refused');
  });
});

describe('what no firing does', () => {
  // A oneshot sits in "activating" for its whole 12 h run.
  for (const unitState of ['activating', 'active', 'deactivating']) {
    test(`a sweep already ${unitState} is left alone, in the daily hour too`, async () => {
      const r = await box.fire({ at: '2026-11-05T04:07:00Z', unitState, env: NO_DATABASE });
      expect(r.exitCode).toBe(0);
      expect(r.systemctl).toEqual([IS_ACTIVE]);
      expect(r.out).toContain('a run is in progress');
    });
  }

  test('a failed unit is not a running one: the daily firing still starts it', async () => {
    const r = await box.fire({ at: '2026-11-05T04:07:00Z', unitState: 'failed', env: NO_DATABASE });
    expect(r.systemctl).toContain(START_SWEEP);
  });

  test('PT_CAS_GC_ENABLED=0 stops it before anything else', async () => {
    const r = await box.fire({ at: '2026-11-05T04:07:00Z', env: { ...NO_DATABASE, PT_CAS_GC_ENABLED: '0' } });
    expect(r.exitCode).toBe(0);
    expect(r.systemctl).toEqual([]);
  });
});

// "No fill, no lease" by construction: at the top level the tick imports only the
// pure decisions, and everything else is loaded after the question that needs it.
describe('what a firing loads', () => {
  const imports = async (p: string) => new Bun.Transpiler({ loader: 'ts' }).scan(await Bun.file(new URL(p, import.meta.url).pathname).text()).imports;

  test('statically, nothing that can fill, list, lease or connect', async () => {
    const paths = (await imports('./cas-sweep-tick.ts')).filter((i) => i.kind === 'import-statement').map((i) => i.path).sort();
    expect(paths).toEqual(['../src/casSweepAutopilot', 'node:fs']);
  });

  test('and the decisions import nothing at all', async () => {
    expect(await imports('../src/casSweepAutopilot.ts')).toEqual([]);
  });

  test('the sweep itself is only loaded behind the knob', async () => {
    const src = await Bun.file(new URL('./cas-sweep-tick.ts', import.meta.url).pathname).text();
    expect(src.indexOf("await import('../src/casGC')")).toBeGreaterThan(src.indexOf('if (catchup)'));
  });
});
