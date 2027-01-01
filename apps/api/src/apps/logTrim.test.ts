// Whose turn it is when many VMs hang, or the database does. No database and no guest: both are stood in for, and time
// runs 50 times as fast.
// Run: bun test src/apps/logTrim.test.ts
import { expect, mock, setSystemTime, test } from 'bun:test';

const FASTER = 50, HANG_MS = 2_000 / FASTER, TICK_MS = 8_000 / FASTER;
let vms: { id: string; app: string; startedAt: string }[] = [], listed = async () => vms;
mock.module('../db/client', () => ({ db: { execute: () => listed() }, sql: {}, url: '' }));
/** When each VM was looked at, and how often it was told to trim. */
const looks = new Map<string, number[]>(), trims = new Map<string, number>();
const answers = new Map<string, (n: number) => Promise<{ ok: boolean; size: number }>>();
let now = 0, most = 0, trimTakes = async () => {};
const agent = { ...(await import('../invmAgent')) };
mock.module('../invmAgent', () => ({ ...agent, upkeepInvm: async (id: string, op: { op: string }) => {
  if (op.op === 'exec') {
    trims.set(id, (trims.get(id) ?? 0) + 1);
    if (id === 'grows') await trimTakes();
    return { ok: true, exit_code: 0, stdout: '1:1\n' };
  }
  looks.set(id, [...looks.get(id) ?? [], performance.now()]);
  most = Math.max(most, ++now);
  try {
    if (answers.has(id)) return await answers.get(id)!(looks.get(id)!.length);
    await Bun.sleep(HANG_MS);
    throw new Error('no answer');
  } finally { now--; }
} }));
const { LOG_TRIM, logTrimTick, underWay } = await import('./logTrim');
LOG_TRIM.slowMs /= FASTER;
let leads = true;
const ticks = async (n: number) => { for (let i = 0; i < n; i++) await Promise.all([logTrimTick(() => leads), Bun.sleep(TICK_MS)]); };
const vm = (id: string) => ({ id, app: id, startedAt: '1' });
const times = (id: string) => looks.get(id)?.length ?? 0;
const hung = () => [...looks].filter(([id]) => id.startsWith('hangs')).reduce((s, [, at]) => s + at.length, 0);
let size = 0;
answers.set('grows', async () => ({ ok: true, size: size += 50e6 }));

test('2,000 VMs that hang hold up neither a file that grows nor one that failed once', async () => {
  vms = [...Array.from({ length: 2000 }, (_, i) => vm(`hangs-${i}`)), vm('grows'), vm('failed-once')];
  answers.set('failed-once', async (n) => { if (n === 1) throw new Error('a blip'); return { ok: true, size: 1 }; });

  // A new leader knows none of them: one look at each takes 2,000 / 64 x 2 s, and these two are the last.
  await ticks(10);
  expect(looks.size).toBe(2002);
  expect(most).toBeLessThanOrEqual(64 + 8);
  // The others are asked once more. That holds up no file that is known to grow, and one that failed with them no longer
  // than they do.
  const n1 = times('grows');
  await ticks(8);
  expect(times('grows') - n1).toBeGreaterThanOrEqual(7);
  expect(times('failed-once')).toBeGreaterThanOrEqual(2);
  // From then on it is known who hangs.
  await ticks(4);
  const before = [times('grows'), times('failed-once'), hung()];
  most = 0;
  await ticks(6);
  expect(times('grows') - before[0]!).toBeGreaterThanOrEqual(5);
  expect(times('failed-once') - before[1]!).toBeGreaterThanOrEqual(5);
  expect(hung()).toBeGreaterThan(before[2]!); // they are still asked
  expect(most).toBeLessThanOrEqual(8 + 2); // in slots of their own

  // Another control plane leads: what is lined up is not begun.
  leads = false;
  const n = hung();
  expect(underWay.size).toBeGreaterThan(0);
  await Promise.all(underWay);
  await logTrimTick(() => leads);
  expect([underWay.size, hung()]).toEqual([0, n]);
  leads = true;
}, 30_000);

test('a trim that drags does not hold up the next look at the file, and is not asked for twice at once', async () => {
  vms = [vm('grows')];
  let done = () => {};
  trimTakes = () => new Promise((r) => { done = r; });
  while (underWay.size) { done(); await Promise.all(underWay); }
  await ticks(1);
  const [l, t] = [times('grows'), trims.get('grows')!];
  await ticks(5);
  expect([times('grows') - l, trims.get('grows')! - t]).toEqual([5, 0]);
  done(); trimTakes = async () => {};
  await ticks(2);
  expect(trims.get('grows')! - t).toBeGreaterThanOrEqual(1);
}, 30_000);

test('the time between two looks at a VM is at most 10 s, its wait for an answer that comes late included', async () => {
  expect(LOG_TRIM.tickMs + LOG_TRIM.statMs).toBeLessThanOrEqual(10_000);
  vms = Array.from({ length: 2000 }, (_, i) => vm(`well-${i}`));
  for (const { id } of vms) answers.set(id, async () => { await Bun.sleep(1); return { ok: true, size: 1 }; });
  await ticks(6);
  await Promise.all(underWay);
  const gaps = vms.flatMap(({ id }) => looks.get(id)!.slice(1).map((at, i) => at - looks.get(id)![i]!));
  expect(gaps.length).toBeGreaterThanOrEqual(5 * 2000);
  expect(Math.max(...gaps)).toBeLessThan(10_000 / FASTER * 1.5); // on a machine that runs other tests as well
}, 30_000);

test('a list of the VMs that does not come holds up the looks for two minutes, and is not what runs now when it comes after all', async () => {
  const usual = listed, old = [vm('gone')];
  let comes = () => {};
  listed = async () => { listed = usual; await new Promise<void>((r) => { comes = r; }); return old; };
  const first = logTrimTick();
  vms = [vm('runs')];
  for (const { id } of [...old, ...vms]) answers.set(id, async () => ({ ok: true, size: 1 }));
  try {
    await ticks(2);
    expect(times('runs')).toBe(0);
    setSystemTime(Date.now() + 120_000);
    await ticks(1);
    expect(times('runs')).toBe(1);
    comes();
    await first; await Promise.all(underWay);
    expect(times('gone')).toBe(0);
  } finally { comes(); setSystemTime(); }
}, 30_000);
