// Whose VM sends traces is looked up a few at a time, kept for a while, and never held past a size.
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { KNOWN_MS, type Known, LOOKUPS, senders } from './otlpSenders';

afterEach(() => { setSystemTime(); });
const who = (secrets: string[] | null = []): Known => ({ orgId: 'org_1', appId: 'app_1', sandboxId: 'sbx_1', release: 1, secrets });

test('a thousand new VMs at once are a few lookups, and the others are told at once', async () => {
  let under = 0, most = 0;
  const s = senders(async () => { most = Math.max(most, ++under); await Bun.sleep(5); under--; return who(); });
  const first = Array.from({ length: 1_000 }, (_, i) => s.of(`vm_${i}`));
  expect([first.filter(Boolean).length, most]).toEqual([LOOKUPS, LOOKUPS]);
  // One that is looked up already is not one more.
  expect(s.of('vm_0')).toBe(first[0]!);
  await Promise.all(first);
  expect([s.of('vm_0'), s.of('vm_999')]).toEqual([first[0]!, expect.any(Promise)]);
});

test('one that failed is asked for again, and gives its place back', async () => {
  let down = true;
  const s = senders(async () => { if (down) throw new Error('no database'); return who(); });
  for (let i = 0; i < 3 * LOOKUPS; i++) await expect(s.of('vm')).rejects.toThrow('no database');
  down = false;
  expect(await s.of('vm')).toEqual(who());
});

test('an answer is good for its time and not longer', async () => {
  let release = 1, asked = 0;
  const s = senders(async () => { asked++; return { ...who(), release }; }), t = Date.now();
  await s.of('vm'); release = 2;
  setSystemTime(t + KNOWN_MS - 100); expect((await s.of('vm'))!.release).toBe(1);
  setSystemTime(t + KNOWN_MS + 100); expect((await s.of('vm'))!.release).toBe(2);
  expect(asked).toBe(2);
});

test('what is kept has a size, however long the secrets are and however many VMs there were', async () => {
  const long = ['x'.repeat(100_000)], s = senders(async (id) => (id === 'gone' ? null : who(long)), 1_000_000);
  for (let i = 0; i < 50; i++) { await s.of(`vm_${i}`); expect(s.holds().bytes).toBeLessThanOrEqual(1_000_000); }
  expect(s.holds().vms).toBe(4);
  // The newest are the ones that stay.
  expect(await Promise.all([49, 48, 47, 46].map((i) => s.of(`vm_${i}`)!.then((k) => k!.secrets === long)))).toEqual([true, true, true, true]);
  const small = senders(async () => null, 100_000);
  for (let i = 0; i < 1_000; i++) await small.of(`vm_${i}`);
  expect(small.holds().bytes).toBeLessThanOrEqual(100_000);
  // One that is too much by itself is used, and not kept.
  const one = senders(async () => who(long), 1_000);
  expect((await one.of('vm'))!.secrets).toBe(long);
  expect(one.holds()).toEqual({ vms: 0, bytes: 0 });
});
