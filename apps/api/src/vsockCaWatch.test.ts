import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { caChangeWatch } from './vsockCaWatch';

test('a bundle file whose mtime moved reads as changed, once per window', async () => {
  let t = 0; let m = 100;
  const w = caChangeWatch('/x', 10_000, async () => m, () => t);
  await w.loaded();
  expect(await w.changed()).toBe(false);          // inside the window: not even looked at
  t = 10_000; expect(await w.changed()).toBe(false); // looked: same mtime
  m = 200; t = 15_000; expect(await w.changed()).toBe(false); // the window restarted at 10 s
  t = 20_000; expect(await w.changed()).toBe(true);
  await w.loaded();                                // the reload records the new mtime
  t = 30_000; expect(await w.changed()).toBe(false);
});

test('a bundle that appears after a missing one reads as changed', async () => {
  let t = 0; let m = -1;
  const w = caChangeWatch('/x', 1000, async () => m, () => t);
  await w.loaded();
  m = 5; t = 1000;
  expect(await w.changed()).toBe(true);
});

// Two control-plane nodes (us-east 2026-12-22): a cert the other node accepted is synced into this node's file.
test('a real file rewritten by a sync is seen on the next look', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-vsock-ca-'));
  const file = join(dir, 'vsock-ca.pem');
  writeFileSync(file, 'A\n'); utimesSync(file, 1_700_000_000, 1_700_000_000);
  let t = 0;
  const w = caChangeWatch(file, 10_000, undefined, () => t);
  await w.loaded();
  writeFileSync(file, 'A\nB\n'); utimesSync(file, 1_700_000_100, 1_700_000_100);
  t = 10_000;
  expect(await w.changed()).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe('A\nB\n');
});

test('invmAgent reloads the cached bundle when its file changed, recording the mtime before the read', () => {
  const src = readFileSync(join(import.meta.dir, 'invmAgent.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export async function vsockProxyTLSOpts('), src.indexOf('export function reloadVsockProxyTLS('));
  expect(fn).toContain('if (!VSOCK_CA_WATCH || !(await VSOCK_CA_WATCH.changed())) return _vsockProxyTLS;');
  expect(fn.indexOf('VSOCK_CA_WATCH.loaded()')).toBeGreaterThan(-1);
  expect(fn.indexOf('VSOCK_CA_WATCH.loaded()')).toBeLessThan(fn.indexOf('fs.readFile(VSOCK_PROXY_CA)'));
});
