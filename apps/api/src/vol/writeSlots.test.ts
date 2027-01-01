import { describe, expect, test } from 'bun:test';
import { volumeWriteSlotState, withVolumeWriteSlot } from './writeSlots';

const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => { open = r; });
  return { p, open };
};

describe('withVolumeWriteSlot', () => {
  test('at most 4 writers of one volume run at once; the rest wait in order, holding nothing', async () => {
    const order: number[] = [];
    const gates = Array.from({ length: 6 }, gate);
    const runs = gates.map((g, i) => withVolumeWriteSlot('vol_a', async () => { order.push(i); await g.p; return i; }));
    await Bun.sleep(5);
    expect(order).toEqual([0, 1, 2, 3]);
    expect(volumeWriteSlotState('vol_a')).toEqual({ held: 4, waiting: 2 });
    gates[1].open();
    await Bun.sleep(5);
    expect(order).toEqual([0, 1, 2, 3, 4]);
    for (const g of gates) g.open();
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(volumeWriteSlotState('vol_a')).toEqual({ held: 0, waiting: 0 });
  });

  test('another volume never waits on this one', async () => {
    const g = gate();
    const busy = Array.from({ length: 5 }, () => withVolumeWriteSlot('vol_b', () => g.p));
    expect(await withVolumeWriteSlot('vol_c', async () => 'ran')).toBe('ran');
    g.open();
    await Promise.all(busy);
  });

  test('a writer that throws gives its slot back', async () => {
    await expect(withVolumeWriteSlot('vol_d', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(volumeWriteSlotState('vol_d')).toEqual({ held: 0, waiting: 0 });
    expect(await withVolumeWriteSlot('vol_d', async () => 1)).toBe(1);
  });
});

// Host commit submits end on the same volume row lock as the /v1 writers, so
// they are capped too (prod 2026-10-30: host submits waited 30 s in the lock
// queue, each holding a pooled connection, and came back 503). Their pool is
// separate: a /v1 writer holds its slot across a gateway call, and a host
// submit queued behind it could deadlock if that call ever waited on one.
test('host commit submits take a write slot of their own pool', async () => {
  const src = await Bun.file(new URL('./hostApi.ts', import.meta.url)).text();
  const submit = src.slice(src.indexOf('export async function hostSubmitCommit'), src.indexOf('async function commitAuthority'));
  expect(submit).toContain('withVolumeWriteSlot(`host:${b.volumeId}`, () => withRetry(() => submitCommit({');
});

describe('the process-wide class cap (limits.vol_write_global_slots)', () => {
  test('across many volumes, no more than the cap run at once; the rest wait in order', async () => {
    const { volumeWriteClassState } = await import('./writeSlots');
    const cap = 8;   // the config default
    const gates = Array.from({ length: cap + 3 }, gate);
    let running = 0, peak = 0;
    const runs = gates.map((g, i) => withVolumeWriteSlot(`vol_many_${i}`, async () => { running++; peak = Math.max(peak, running); await g.p; running--; return i; }));
    await Bun.sleep(5);
    expect(running).toBe(cap);
    expect(volumeWriteClassState().api).toEqual({ held: cap, waiting: 3 });
    for (const g of gates) g.open();
    expect(await Promise.all(runs)).toEqual(gates.map((_, i) => i));
    expect(peak).toBe(cap);
    expect(volumeWriteClassState().api).toEqual({ held: 0, waiting: 0 });
  });

  test('a wait outside the class slot lets other volumes run, and the cap still holds once it is over', async () => {
    const { volumeWriteClassState, withoutClassSlot } = await import('./writeSlots');
    const cap = 8;
    const waits = Array.from({ length: cap + 4 }, gate), ends = gate();
    let running = 0, peak = 0;
    const runs = waits.map((g, i) => withVolumeWriteSlot(`vol_wait_${i}`, async () => {
      await withoutClassSlot(() => g.p);
      running++; peak = Math.max(peak, running);
      await ends.p;
      running--;
    }));
    await Bun.sleep(5);
    expect(volumeWriteClassState().api).toEqual({ held: 0, waiting: 0 });   // all of them wait, none holds a slot
    expect(await withVolumeWriteSlot('vol_wait_other', async () => 'ran')).toBe('ran');
    for (const g of waits) g.open();
    await Bun.sleep(5);
    expect(volumeWriteClassState().api).toEqual({ held: cap, waiting: 4 });
    ends.open();
    await Promise.all(runs);
    expect(peak).toBe(cap);
    expect(volumeWriteClassState().api).toEqual({ held: 0, waiting: 0 });
    // A wait that throws takes its slot back too.
    await expect(withVolumeWriteSlot('vol_wait_0', () => withoutClassSlot(async () => { throw new Error('gone'); }))).rejects.toThrow('gone');
    expect(volumeWriteClassState().api).toEqual({ held: 0, waiting: 0 });
  });

  test('one writer\'s waits may nest but not overlap, and none of it moves the count', async () => {
    const { volumeWriteClassState, withoutClassSlot } = await import('./writeSlots');
    const idle = { held: 0, waiting: 0 };
    await withVolumeWriteSlot('vol_nest', async () => {
      expect(await withoutClassSlot(() => withoutClassSlot(async () => volumeWriteClassState().api))).toEqual(idle);
      expect(volumeWriteClassState().api).toEqual({ held: 1, waiting: 0 });
    });
    // The second call is refused; the writer ends while its first still waits.
    const g = gate();
    let first!: Promise<string>;
    await expect(withVolumeWriteSlot('vol_overlap', () => Promise.all([
      first = withoutClassSlot(async () => { await g.p; return 'late'; }),
      withoutClassSlot(async () => 'second'),
    ]))).rejects.toThrow('overlap');
    expect(volumeWriteClassState().api).toEqual(idle);
    g.open();
    expect(await first).toBe('late');
    expect(volumeWriteClassState().api).toEqual(idle);
  });

  test('the wait to take the slot again is counted as a slot wait', async () => {
    const { volumeWriteClassState, withoutClassSlot, writeSlotWaitMs } = await import('./writeSlots');
    const wait = gate(), full = gate();
    const writer = withVolumeWriteSlot('vol_timed', async () => {
      await withoutClassSlot(() => wait.p);
      return writeSlotWaitMs();
    });
    await Bun.sleep(5);
    const others = Array.from({ length: 8 }, (_, i) => withVolumeWriteSlot(`vol_fill_${i}`, () => full.p));
    await Bun.sleep(5);
    wait.open();
    await Bun.sleep(60);
    expect(volumeWriteClassState().api).toEqual({ held: 8, waiting: 1 });
    full.open();
    expect(await writer).toBeGreaterThanOrEqual(50);
    await Promise.all(others);
  });

  test('host submits have their own class: a full /v1 class never blocks them', async () => {
    const { volumeWriteClassState } = await import('./writeSlots');
    const g = gate();
    const api = Array.from({ length: 10 }, (_, i) => withVolumeWriteSlot(`vol_full_${i}`, () => g.p));
    await Bun.sleep(5);
    expect(volumeWriteClassState().api.waiting).toBeGreaterThan(0);
    expect(await withVolumeWriteSlot('host:vol_full_0', async () => 'host ran')).toBe('host ran');
    g.open();
    await Promise.all(api);
  });
});
