import { expect, test } from 'bun:test';
import { createWaitSampler, WAIT_INTERVAL_MS, WAIT_KEEP, WAIT_BYTES, waitSamplingExpiryError } from './dbWaitSampling';

const sample = { groups: [{ pool: 'request', state: 'active', wait: 'lock', count: 2, maxAgeMs: 5000 }], blocked: 2, blockers: 1, hidden: 0 };

test('off, expired, nonleader and overlong activation never ask the database', async () => {
  let reads = 0, now = 10000, until = 0, leader = true;
  const s = createWaitSampler({ read: async () => { reads++; return sample; }, until: () => until, leader: () => leader, now: () => now });
  await s.tick(); until = now - 1; await s.tick(); until = now + 3600001; await s.tick();
  until = now + 5000; leader = false; await s.tick(); expect(reads).toBe(0);
  leader = true; await s.tick(); expect(reads).toBe(1);
  now += 5001; await s.tick(); expect(reads).toBe(1);
  expect(waitSamplingExpiryError(0, now)).toBeNull();
  for (const bad of [NaN, -1, 1.5, '20000', now + 3600001]) expect(waitSamplingExpiryError(bad, now)).not.toBeNull();
});

test('single flight, disabled in-flight work is discarded, and failures have no raw error', async () => {
  let finish!: (value: typeof sample) => void, until = 20000;
  let reads = 0;
  const s = createWaitSampler({ until: () => until, leader: () => true, now: () => 10000,
    read: () => { reads++; return new Promise(resolve => { finish = resolve; }); } });
  const first = s.tick(); await s.tick(); expect(reads).toBe(1); expect(s.history().skippedBusy).toBe(1);
  until = 0; finish(sample); await first; expect(s.history().samples).toHaveLength(0);
  const broken = createWaitSampler({ until: () => 20000, leader: () => true, now: () => 10000,
    read: async () => { throw new Error('secret query token private-org'); } });
  await broken.tick(); expect(broken.history().samples[0]?.outcome).toBe('error');
  expect(JSON.stringify(broken.history())).not.toMatch(/secret|query|token|private-org/);
});

test('bounded history, fixed values only and a throttled log only while a meaningful wait exists', async () => {
  let now = 10000;
  const lines: string[] = [];
  const s = createWaitSampler({ until: () => now + 60000, leader: () => true, now: () => now,
    read: async () => sample, log: line => lines.push(line) });
  for (let i = 0; i < WAIT_KEEP + 5; i++) { await s.tick(); now += WAIT_INTERVAL_MS; }
  const h = s.history(); expect(h.samples.length).toBeLessThanOrEqual(WAIT_KEEP);
  expect(h.bytes).toBeLessThanOrEqual(WAIT_BYTES); expect(h.evicted).toBeGreaterThan(0);
  expect(lines.length).toBeLessThanOrEqual(Math.ceil((WAIT_KEEP + 5) * WAIT_INTERVAL_MS / 30000));
  expect(lines[0]).toContain('[db.wait]');
  const quiet: string[] = [];
  const q = createWaitSampler({ until: () => now + 60000, leader: () => true, now: () => now,
    read: async () => ({ groups: [{ pool: 'request', state: 'idle', wait: 'client', count: 2, maxAgeMs: 90000 }], blocked: 0, blockers: 0, hidden: 0 }), log: l => quiet.push(l) });
  await q.tick(); expect(quiet).toHaveLength(0);
  q.stop(); await q.tick(); expect(q.history().samples).toHaveLength(1);
});

test('byte cap and sanitization hold even with 400 groups and unrecognized values', async () => {
  const groups = Array.from({ length: 500 }, () => ({ pool: 'private-org', state: 'secret-query', wait: 'token-address', count: Infinity, maxAgeMs: -1 }));
  const s = createWaitSampler({ until: () => 20000, leader: () => true, now: () => 10000,
    read: async () => ({ groups, blocked: NaN, blockers: -2, hidden: Infinity }) });
  for (let i=0; i<200; i++) await s.tick();
  const h = s.history();
  expect(h.bytes).toBeLessThanOrEqual(WAIT_BYTES); expect(h.evicted).toBeGreaterThan(0);
  expect(h.samples[0]?.groups).toHaveLength(400);
  expect(h.samples[0]?.groups[0]).toEqual({ pool: 'other', state: 'other', wait: 'other', count: 0, maxAgeMs: 0 });
  expect(JSON.stringify(h)).not.toMatch(/private|secret|token|address/);
});
