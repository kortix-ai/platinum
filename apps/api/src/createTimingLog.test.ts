import { expect, test } from 'bun:test';
import { CREATE_TIMING_KEEP, recentCreateTimings, recordCreateTiming } from './createTimingLog';

test('keeps the newest lines, newest first, narrowed by org and time', async () => {
  for (let i = 0; i < CREATE_TIMING_KEEP + 3; i++) {
    recordCreateTiming({ sandboxId: `sbx_${i}`, orgId: i % 2 ? 'org_a' : 'org_b', hostId: 'host_1', line: `total=${i}` });
  }
  const all = recentCreateTimings({ limit: CREATE_TIMING_KEEP + 10 });
  expect(all.length).toBe(CREATE_TIMING_KEEP);
  expect(all[0]!.sandboxId).toBe(`sbx_${CREATE_TIMING_KEEP + 2}`);
  expect(all.at(-1)!.sandboxId).toBe('sbx_3');
  const a = recentCreateTimings({ orgId: 'org_a', limit: 2 });
  expect(a.map((t) => t.orgId)).toEqual(['org_a', 'org_a']);
  await Bun.sleep(5);
  const cut = new Date().toISOString();
  await Bun.sleep(5);
  recordCreateTiming({ sandboxId: 'sbx_new', orgId: 'org_a', hostId: 'host_1', line: 'total=1' });
  expect(recentCreateTimings({ since: cut }).map((t) => t.sandboxId)).toEqual(['sbx_new']);
});
