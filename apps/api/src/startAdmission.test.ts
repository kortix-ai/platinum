import { beforeEach, describe, expect, test } from 'bun:test';
import { _resetStartAdmissionForTests, admitResidentStart, defaultAdmissionDeps, type AdmissionDeps, type HostStartLoad } from './startAdmission';

// A fake host: a clock the test advances, a set of in-flight starts the test
// controls, and a measured CPU it can flip. The queue's waiters are passed to
// load() as `exclude`, exactly as the DB query excludes them.
function fakeHost(opts: { slots?: number; slotsSaturated?: number; cpu?: number | null; maxQueue?: number } = {}) {
  let t = 0;
  const inflight = new Map<string, string>(); // sandboxId → orgId
  const state = { cpu: opts.cpu ?? 10 as number | null };
  const deps: AdmissionDeps = {
    async load(_hostId, exclude): Promise<HostStartLoad> {
      const byOrg = new Map<string, number>();
      let n = 0;
      for (const [sid, org] of inflight) {
        if (exclude.includes(sid)) continue;
        byOrg.set(org, (byOrg.get(org) ?? 0) + 1);
        n++;
      }
      return { inFlight: n, inFlightByOrg: byOrg, cpuUsedPct: state.cpu };
    },
    now: () => t,
    sleep: async (ms) => { t += ms; await new Promise((r) => setTimeout(r, 0)); },
    slots: () => opts.slots ?? 8,
    slotsSaturated: () => opts.slotsSaturated ?? 2,
    cpuRefusePct: () => 85,
    maxQueue: () => opts.maxQueue ?? 64,
  };
  return { deps, inflight, state, advance: (ms: number) => { t += ms; } };
}

describe('resident-start admission', () => {
  beforeEach(() => _resetStartAdmissionForTests());

  test('a free host admits at once', async () => {
    const h = fakeHost();
    const r = await admitResidentStart({ hostId: 'h1', orgId: 'o1', sandboxId: 's1', waitMs: 30_000 }, h.deps);
    expect(r).toMatchObject({ admitted: true, waitedMs: 0 });
  });

  test('a SATURATED host still admits up to its saturated slot count — no instant 503', async () => {
    const h = fakeHost({ cpu: 98, slotsSaturated: 2 });
    h.inflight.set('busy1', 'o9');
    const r = await admitResidentStart({ hostId: 'h1', orgId: 'o1', sandboxId: 's1', waitMs: 30_000 }, h.deps);
    expect(r.admitted).toBe(true);
  });

  test('full slots: waits, then is admitted when a start finishes', async () => {
    const h = fakeHost({ cpu: 98, slotsSaturated: 1 });
    h.inflight.set('busy1', 'o9');
    const p = admitResidentStart({ hostId: 'h1', orgId: 'o1', sandboxId: 's1', waitMs: 30_000 }, h.deps);
    // The in-flight start completes after the waiter has polled a few times.
    setTimeout(() => h.inflight.delete('busy1'), 0);
    const r = await p;
    expect(r.admitted).toBe(true);
    if (r.admitted) expect(r.waitedMs).toBeGreaterThan(0);
  });

  test('bounded wait: times out with a retryable refusal', async () => {
    const h = fakeHost({ cpu: 98, slotsSaturated: 1 });
    h.inflight.set('busy1', 'o9');
    const r = await admitResidentStart({ hostId: 'h1', orgId: 'o1', sandboxId: 's1', waitMs: 2_000 }, h.deps);
    expect(r).toMatchObject({ admitted: false, reason: 'start_queue_timeout' });
    if (!r.admitted) {
      expect(r.waitedMs).toBeGreaterThanOrEqual(2_000);
      expect(r.retryAfterS).toBeGreaterThan(0);
    }
  });

  for (const step of [-1000, 1000]) {
    test(`wall-clock correction ${step} ms neither extends admission nor expires it early`, async () => {
      const h = fakeHost({ cpu: 98, slotsSaturated: 1 });
      h.inflight.set('busy', 'other-org');
      const wallNow = Date.now;
      let shifted = false;
      const release = step > 0 ? setTimeout(() => h.inflight.delete('busy'), 25) : undefined;
      const began = performance.now();
      try {
        const result = await admitResidentStart(
          { hostId: 'h1', orgId: 'o1', sandboxId: 's1', waitMs: 150 },
          {
            ...h.deps,
            now: defaultAdmissionDeps.now,
            sleep: defaultAdmissionDeps.sleep,
            load: async (hostId, exclude) => {
              const snapshot = await h.deps.load(hostId, exclude);
              if (!shifted) {
                shifted = true;
                Date.now = () => wallNow() + step;
              }
              return snapshot;
            },
          },
        );
        expect(result.admitted).toBe(step > 0);
        if (step < 0) {
          expect(result).toMatchObject({ reason: 'start_queue_timeout', retryAfterS: 5 });
          expect(performance.now() - began).toBeLessThan(800);
        }
      } finally {
        Date.now = wallNow;
        clearTimeout(release);
      }
    });
  }

  test('bounded queue: past max waiters a start is refused at once', async () => {
    const h = fakeHost({ cpu: 98, slotsSaturated: 1, maxQueue: 2 });
    h.inflight.set('busy1', 'o9');
    const a = admitResidentStart({ hostId: 'h1', orgId: 'o1', sandboxId: 's1', waitMs: 5_000 }, h.deps);
    const b = admitResidentStart({ hostId: 'h1', orgId: 'o1', sandboxId: 's2', waitMs: 5_000 }, h.deps);
    const c = await admitResidentStart({ hostId: 'h1', orgId: 'o1', sandboxId: 's3', waitMs: 5_000 }, h.deps);
    expect(c).toMatchObject({ admitted: false, reason: 'start_queue_full', waitedMs: 0 });
    await Promise.all([a, b]);
  });

  test('a storm drains through the slots: every start is admitted, none beyond the bound at once', async () => {
    const h = fakeHost({ cpu: 98, slotsSaturated: 3 });
    let peak = 0;
    const starts = Array.from({ length: 14 }, (_, i) => (async () => {
      const r = await admitResidentStart({ hostId: 'h1', orgId: `o${i % 2}`, sandboxId: `s${i}`, waitMs: 60_000 }, h.deps);
      if (!r.admitted) return r;
      h.inflight.set(`s${i}`, `o${i % 2}`);
      peak = Math.max(peak, h.inflight.size);
      // The start takes a while on the host, then leaves 'starting'.
      await h.deps.sleep(700);
      h.inflight.delete(`s${i}`);
      return r;
    })());
    const results = await Promise.all(starts);
    expect(results.every((r) => r.admitted)).toBe(true);
    expect(peak).toBeLessThanOrEqual(3);
  });

  test('fair across orgs: the org with fewer starts in flight goes first', async () => {
    const h = fakeHost({ cpu: 98, slotsSaturated: 3 });
    // Org A already holds 2 of the 3 slots; one slot is free.
    h.inflight.set('a1', 'oA');
    h.inflight.set('a2', 'oA');
    const order: string[] = [];
    const first = admitResidentStart({ hostId: 'h1', orgId: 'oA', sandboxId: 'a3', waitMs: 10_000 }, h.deps)
      .then((r) => { order.push('a3'); return r; });
    const second = admitResidentStart({ hostId: 'h1', orgId: 'oB', sandboxId: 'b1', waitMs: 10_000 }, h.deps)
      .then((r) => { order.push('b1'); if (r.admitted) h.inflight.set('b1', 'oB'); return r; });
    // B arrived later but holds nothing on the host: it takes the free slot.
    const rb = await second;
    expect(rb.admitted).toBe(true);
    h.inflight.delete('a1');
    const ra = await first;
    expect(ra.admitted).toBe(true);
    expect(order[0]).toBe('b1');
  });

  test('one host full does not hold back another host', async () => {
    const h = fakeHost({ cpu: 98, slotsSaturated: 1 });
    h.inflight.set('busy1', 'o9');
    // h2's load comes from the same fake, but exclude/byHost is keyed by host in prod;
    // here a separate fake proves queues are per host.
    const h2 = fakeHost({ cpu: 10 });
    const r2 = await admitResidentStart({ hostId: 'h2', orgId: 'o1', sandboxId: 's9', waitMs: 1_000 }, h2.deps);
    expect(r2.admitted).toBe(true);
    const r1 = await admitResidentStart({ hostId: 'h1', orgId: 'o1', sandboxId: 's1', waitMs: 500 }, h.deps);
    expect(r1.admitted).toBe(false);
  });
});
