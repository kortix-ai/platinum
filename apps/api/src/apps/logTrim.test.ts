// Whose turn it is when many VMs hang. No database and no guest: both are stood in for, and time runs 50 times as fast.
// Run: bun test src/apps/logTrim.test.ts
import { expect, mock, test } from 'bun:test';

const HANG_MS = 40, TICK_MS = 100;
let vms: { id: string; app: string; startedAt: string }[] = [];
mock.module('../db/client', () => ({ db: { execute: async () => vms }, sql: {}, url: '' }));
const asked = new Map<string, number>();
const answers = new Map<string, (n: number) => Promise<{ ok: boolean; size: number }>>();
let now = 0, most = 0;
const agent = { ...(await import('../invmAgent')) };
mock.module('../invmAgent', () => ({ ...agent, upkeepInvm: async (id: string, op: { op: string }) => {
  if (op.op === 'exec') return { ok: true, exit_code: 0 };
  const n = (asked.get(id) ?? 0) + 1;
  asked.set(id, n);
  most = Math.max(most, ++now);
  try {
    if (answers.has(id)) return await answers.get(id)!(n);
    await Bun.sleep(HANG_MS);
    throw new Error('no answer');
  } finally { now--; }
} }));
const { LOG_TRIM, logTrimTick, looking } = await import('./logTrim');

test('2,000 VMs that hang hold up neither a file that grows fast nor one that failed once', async () => {
  Object.assign(LOG_TRIM, { everyMs: 60_000 / 50, slowMs: 1_000 / 50 });
  const vm = (id: string) => ({ id, app: id, startedAt: '1' });
  vms = [...Array.from({ length: 2000 }, (_, i) => vm(`hangs-${i}`)), vm('grows'), vm('failed-once')];
  let size = 0, leads = true;
  const total = () => [...asked.values()].reduce((a, b) => a + b);
  answers.set('grows', async () => ({ ok: true, size: size += 50e6 }));
  answers.set('failed-once', async (n) => { if (n === 1) throw new Error('a blip'); return { ok: true, size: 1 }; });
  const ticks = async (n: number) => { for (let i = 0; i < n; i++) { await Promise.all([logTrimTick(() => leads), Bun.sleep(TICK_MS)]); } };

  // A new leader knows none of them: one look at each takes 2,000 / 64 x 40 ms.
  await ticks(16);
  expect([...asked.values()].filter(Boolean)).toHaveLength(2002);
  expect(most).toBeLessThanOrEqual(64 + 16 + 8);
  // And a second one, after a minute. From then on it is known which file grows fast, and who hangs.
  await ticks(18);
  expect(asked.get('failed-once')).toBeGreaterThanOrEqual(2);
  const before = asked.get('grows')!, hung = [...asked].filter(([id]) => id.startsWith('hangs')).reduce((s, [, n]) => s + n, 0);
  most = 0;
  await ticks(10);
  expect(asked.get('grows')! - before).toBeGreaterThanOrEqual(9);
  expect([...asked].filter(([id]) => id.startsWith('hangs')).reduce((s, [, n]) => s + n, 0)).toBeGreaterThan(hung); // they still hang
  expect(most).toBeLessThanOrEqual(8 + 2); // in their own slots

  // Another control plane leads: what is lined up is not begun.
  leads = false;
  const under = looking.size, then = total();
  expect(under).toBeGreaterThan(0);
  await Promise.all(looking);
  await logTrimTick(() => leads);
  expect([looking.size, total()]).toEqual([0, then]);
}, 30_000);
