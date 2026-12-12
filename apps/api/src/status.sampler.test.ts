// The status sampler's one round (status.ts sampleOnce): a non-green sample reaches Better Stack only once
// it is stored, i.e. only what the public page shows, and a process that is shutting down samples nothing.
// Prod 2026-11-20 00:58:40: the outgoing colour of a blue-green swap, already drained and off its lease,
// probed its own teardown, paged "status.api ... major_outage: unavailable", then failed to store it.
import { beforeEach, expect, test } from 'bun:test';
import { sampleOnce, sampleWithDeadline, stopStatusSampler, __resetStatusSamplerForTests, type Level } from './status';

const comp = (key: string, status: Level, detail = status === 'operational' ? 'operational' : 'unavailable') =>
  ({ key, name: key, status, detail });
const outage = [comp('api', 'major_outage'), comp('compute', 'operational'), comp('provisioning', 'operational')];
const green = [comp('api', 'operational'), comp('compute', 'operational'), comp('provisioning', 'operational')];

function deps(comps: typeof green, opts: { storeFails?: boolean; stopWhileComputing?: boolean } = {}) {
  const events: string[] = [];
  return {
    events,
    d: {
      compute: async () => { events.push('compute'); if (opts.stopWhileComputing) stopStatusSampler(); return comps; },
      store: async () => { events.push('store'); if (opts.storeFails) throw new Error('CONNECTION_ENDED'); },
      alert: (key: string, _line: string, _c: string, status: Level) => { events.push(`alert ${key} ${status}`); },
      warn: () => {},
    },
  };
}

beforeEach(() => __resetStatusSamplerForTests());

test('a non-green sample is sent after it is stored', async () => {
  const { events, d } = deps(outage);
  expect(await sampleOnce(d)).toBe('stored');
  expect(events).toEqual(['compute', 'store', 'alert api major_outage']);
});

test('a green sample is stored and sends nothing', async () => {
  const { events, d } = deps(green);
  await sampleOnce(d);
  expect(events).toEqual(['compute', 'store']);
});

test('a sample that could not be stored is not sent (the public page never showed it)', async () => {
  const { events, d } = deps(outage, { storeFails: true });
  await expect(sampleOnce(d)).rejects.toThrow('CONNECTION_ENDED');
  expect(events).toEqual(['compute', 'store']);
});

test('once shutdown has begun, nothing is probed, stored or sent', async () => {
  stopStatusSampler();
  const { events, d } = deps(outage);
  expect(await sampleOnce(d)).toBe('stopping');
  expect(events).toEqual([]);
});

test('a sample whose probe ran into the shutdown is dropped, not stored or sent', async () => {
  const { events, d } = deps(outage, { stopWhileComputing: true });
  expect(await sampleOnce(d)).toBe('stopping');
  expect(events).toEqual(['compute']);
});

// Prod us-east 2026-11-29: a statement on a dead socket held the sampler for 16 min.
test('a sample that never answers is abandoned at the deadline; one that answers is returned', async () => {
  expect(await sampleWithDeadline(new Promise<'stored'>(() => {}), 20)).toBe('timeout');
  expect(await sampleWithDeadline(Promise.resolve('stored' as const), 20)).toBe('stored');
  await expect(sampleWithDeadline(Promise.reject(new Error('ETIMEDOUT')), 20)).rejects.toThrow('ETIMEDOUT');
  // A failure after the deadline is logged, never an unhandled rejection.
  let fail!: (e: Error) => void;
  expect(await sampleWithDeadline(new Promise<'stored'>((_, rej) => { fail = rej; }), 10)).toBe('timeout');
  fail(new Error('late'));
  await Bun.sleep(5);
});
