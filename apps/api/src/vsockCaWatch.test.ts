import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { caChangeWatch } from './vsockCaWatch';

test('a bundle file whose mtime moved reads as changed, once per window', async () => {
  let t = 0; let m = 100;
  const w = caChangeWatch('/x', 10_000, async () => m, () => t);
  w.record(await w.stamp());
  expect(await w.changed()).toBe(false);              // inside the window: not even looked at
  t = 10_000; expect(await w.changed()).toBe(false);  // looked: same mtime
  m = 200; t = 15_000; expect(await w.changed()).toBe(false); // the window restarted at 10 s
  t = 20_000; expect(await w.changed()).toBe(true);
  w.record(await w.stamp());                          // the reload records the new mtime
  t = 30_000; expect(await w.changed()).toBe(false);
});

test('a clock that went backwards is a passed window, not a frozen one', async () => {
  let t = 50_000; let m = 1;
  const w = caChangeWatch('/x', 10_000, async () => m, () => t);
  w.record(await w.stamp());
  m = 2; t = 1_000;
  expect(await w.changed()).toBe(true);
});

test('the recorded mtime is the one handed to record(), not the latest stamp', async () => {
  // Two loads overlap: A stamps m1, the file changes, B stamps m2; A's read is the one cached.
  let t = 0; let m = 1;
  const w = caChangeWatch('/x', 1000, async () => m, () => t);
  const a = await w.stamp(); m = 2; await w.stamp();
  w.record(a);
  t = 1000;
  expect(await w.changed()).toBe(true);                // the cached bytes are older than the file
});

test('a real file rewritten by a sync is seen on the next look', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-vsock-ca-'));
  const file = join(dir, 'vsock-ca.pem');
  writeFileSync(file, 'A\n'); utimesSync(file, 1_700_000_000, 1_700_000_000);
  let t = 0;
  const w = caChangeWatch(file, 10_000, undefined, () => t);
  w.record(await w.stamp());
  writeFileSync(file, 'A\nB\n'); utimesSync(file, 1_700_000_100, 1_700_000_100);
  t = 10_000;
  expect(await w.changed()).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe('A\nB\n');
});
