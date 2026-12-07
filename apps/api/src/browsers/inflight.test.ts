import { expect, test } from 'bun:test';
import { inFlightOnce } from './inflight';

test('reads of one browser while its probe runs share that probe; the next read starts a new one', async () => {
  const once = inFlightOnce<string, boolean>();
  let started = 0;
  let release!: (v: boolean) => void;
  const probe = () => { started++; return new Promise<boolean>((r) => { release = r; }); };
  // A dashboard and an agent read the same stalled browser while one probe waits in the guest.
  const reads = [once('sbx_a', probe), once('sbx_a', probe), once('sbx_a', probe)];
  expect(started).toBe(1);
  release(false);
  expect(await Promise.all(reads)).toEqual([false, false, false]);
  // Done: the next read asks the guest again.
  const next = once('sbx_a', probe);
  expect(started).toBe(2);
  release(true);
  expect(await next).toBe(true);
});

test('another browser never waits on this one\'s probe, and a failed probe is not kept', async () => {
  const once = inFlightOnce<string, boolean>();
  let started = 0;
  const hang = () => { started++; return new Promise<boolean>(() => {}); };
  void once('sbx_a', hang);
  expect(await once('sbx_b', async () => { started++; return true; })).toBe(true);
  expect(started).toBe(2);
  await expect(once('sbx_c', async () => { throw new Error('exec failed'); })).rejects.toThrow('exec failed');
  expect(await once('sbx_c', async () => true)).toBe(true);
});
