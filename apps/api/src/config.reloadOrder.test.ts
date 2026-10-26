// loadConfig's ordering, against a fake database whose reads return the
// snapshot as of when they were ISSUED and finish newest first: the schedule
// in which an older reload used to land last and leave the cache stale.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/config.reloadOrder.test.ts
import { test, expect, mock } from 'bun:test';

const store: { orgOverrides: Record<string, Record<string, unknown>> } = { orgOverrides: {} };
const pending: Array<() => void> = [];

mock.module('./db/client', () => ({
  db: {
    select: () => ({
      from: () => {
        // The read's snapshot is taken now; it completes when the test says.
        const rows = [{ key: 'limits.org_overrides', value: structuredClone(store.orgOverrides), updatedAt: new Date() }];
        return new Promise((resolve) => pending.push(() => resolve(rows)));
      },
    }),
  },
}));

const { loadConfig, cfgJson, K } = await import('./config');

const tick = () => new Promise((r) => setTimeout(r, 0));

/** Finish reads newest first until the given reloads settle. */
async function drainNewestFirst(...loads: Promise<void>[]) {
  let settled = false;
  const all = Promise.all(loads).then(() => { settled = true; });
  for (let i = 0; i < 100 && !settled; i++) {
    await tick();
    while (pending.length) pending.pop()!();
  }
  await all;
}

test('a reload that read before a write never lands after the reload that read it', async () => {
  store.orgOverrides = { org_a: { maxCpu: 1 } };
  const first = loadConfig();                       // reads { maxCpu: 1 }
  store.orgOverrides = { org_a: { maxCpu: 1, regions: ['us-east'] } }; // a writer commits
  const second = loadConfig();                      // that writer's own reload
  await drainNewestFirst(first, second);
  expect(cfgJson<Record<string, Record<string, unknown>>>(K.ORG_OVERRIDES)).toEqual(store.orgOverrides);
});

test('concurrent callers share one queued reload, and each sees a read issued after its call', async () => {
  store.orgOverrides = { org_a: { maxCpu: 1 } };
  const running = loadConfig();
  const calls: Promise<void>[] = [];
  for (let v = 2; v <= 6; v++) {
    store.orgOverrides = { org_a: { maxCpu: v } };
    const want = v;
    calls.push(loadConfig().then(() => {
      expect((cfgJson<Record<string, Record<string, number>>>(K.ORG_OVERRIDES) ?? {}).org_a?.maxCpu).toBeGreaterThanOrEqual(want);
    }));
  }
  await drainNewestFirst(running, ...calls);
  expect(cfgJson<Record<string, Record<string, number>>>(K.ORG_OVERRIDES)).toEqual({ org_a: { maxCpu: 6 } });
});
