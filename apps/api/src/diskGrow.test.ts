// Live disk grow (diskGrow.ts, host-agent disk_grow.go): the sizing rule and
// the guards that keep the control plane and the host agreeing.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { autoGrowTargetGb, growNotLanded, GROW_UNSUPPORTED } from './diskGrow';
import { OP_TAP_CLASS } from './hostCommandPolicy';

const read = (p: string) => readFileSync(join(import.meta.dir, p), 'utf8');

test('an auto-grow adds half, at least 10 GB, and stops at the cap', () => {
  expect(autoGrowTargetGb(40, 100)).toBe(60);
  expect(autoGrowTargetGb(60, 100)).toBe(90);
  expect(autoGrowTargetGb(90, 100)).toBe(100);
  expect(autoGrowTargetGb(10, 100)).toBe(20);
  expect(autoGrowTargetGb(100, 100)).toBeNull();
  expect(autoGrowTargetGb(40, 0)).toBeNull();
  expect(autoGrowTargetGb(40, 40)).toBeNull();
});

test('a grow has landed once the guest reports nearly the whole disk', () => {
  const GIB = 2 ** 30;
  expect(growNotLanded(60, 39 * GIB)).toBe(true);
  expect(growNotLanded(60, 59 * GIB)).toBe(false);
  // No report yet is not evidence of anything.
  expect(growNotLanded(60, null)).toBe(false);
  expect(growNotLanded(60, 0)).toBe(false);
});

test('the refusal prefix is byte-identical on both sides', () => {
  const go = read('../../../hosts/host-agent/cmd/host-agent/disk_grow.go');
  expect(go.includes(`const growDiskUnsupported = ${JSON.stringify(GROW_UNSUPPORTED)}`)).toBe(true);
  expect(read('buildRetry.ts').includes(`'${GROW_UNSUPPORTED}'`), 'the benign classifier names the same prefix').toBe(true);
});

test('grow_disk acts on a live TAP-less op and is wired end to end', () => {
  expect(OP_TAP_CLASS['sandbox.grow_disk']).toBe('no-tap');
  expect(read('../../../hosts/host-agent/cmd/host-agent/main.go').includes('case "sandbox.grow_disk":')).toBe(true);
  expect(read('../../../hosts/invm-agent/cmd/invm-agent/main.go').includes('case "grow_rootfs":')).toBe(true);
  expect(read('api/hosts.ts').includes("origCmd?.op === 'sandbox.grow_disk'"), 'completion settles the grow').toBe(true);
  expect(read('reconciler.ts').includes('autoGrowDisks()'), 'the reconciler drives auto-grow and re-sends').toBe(true);
});

test('auto-grow is off unless configured', () => {
  const cfg = read('config.ts');
  const i = cfg.indexOf("'limits.disk_autogrow_max_gb':");
  expect(i).toBeGreaterThan(-1);
  expect(cfg.slice(i, cfg.indexOf('\n', i)).includes('default: 0,')).toBe(true);
});

test('a running sandbox grows its disk live, before the cold-boot claim', () => {
  const sbx = read('api/sandboxes.ts');
  const h = sbx.slice(sbx.indexOf(".post('/:id/resize'"), sbx.indexOf("// ── snapshots ──"));
  const live = h.indexOf('growRunningDisk(');
  expect(live).toBeGreaterThan(-1);
  expect(live < h.indexOf("SET state = 'starting'"), 'the live branch returns before a running box is claimed for a cold boot').toBe(true);
  // A running box changes cpu/ram only through the live path (liveResize.ts),
  // never in the same request as a disk grow.
  expect(h.includes("'one_live_change'")).toBe(true);
});
