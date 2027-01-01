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

test('a root disk waits for its next start on the host refusal that says so, and on an old agent', async () => {
  const { growWaitsForStart, GROW_LATER, hostGrowsRootDisks, ROOT_DISK_GROW_CAP_KEY } = await import('./diskGrow');
  const go = read('../../../hosts/host-agent/cmd/host-agent/disk_grow.go');
  expect(go.includes(`const growDiskLater = ${JSON.stringify(GROW_LATER)}`)).toBe(true);
  expect(read('../../../hosts/host-agent/cmd/host-agent/main.go').includes(`"${ROOT_DISK_GROW_CAP_KEY}"`)).toBe(true);
  expect(read('buildRetry.ts').includes(`'${GROW_LATER}'`), 'the benign classifier names the later prefix').toBe(true);
  expect(growWaitsForStart(GROW_LATER + 'the root disk started on a 80 GB device; it grows to 200 GB at its next start')).toBe(true);
  expect(growWaitsForStart(GROW_UNSUPPORTED + 'the root disk is a volume')).toBe(true);
  expect(growWaitsForStart(GROW_UNSUPPORTED + 'its root filesystem\'s 4 MB journal is too small')).toBe(false);
  expect(growWaitsForStart(undefined)).toBe(false);
  expect(hostGrowsRootDisks({ rootDiskGrowV: 1 })).toBe(true);
  expect(hostGrowsRootDisks({})).toBe(false);
  expect(hostGrowsRootDisks(null)).toBe(false);
});

test('the guest grows a root disk to the size asked, never to its whole device', () => {
  expect(read('../../../hosts/invm-agent/cmd/invm-agent/main.go').includes('case "grow_rootfs_to":')).toBe(true);
  const go = read('../../../hosts/host-agent/cmd/host-agent/disk_grow.go');
  const root = go.slice(go.indexOf('func growGuestRootFSTo('), go.indexOf('func resize2fsTo('));
  expect(root.includes('"grow_rootfs_to"')).toBe(true);
  expect(root.includes('Op: "grow_rootfs"'), 'grow_rootfs fills the whole device').toBe(false);
});

test('autogrow: a root-volume sandbox is on by default up to its root cap; its own setting wins; never past the cap', async () => {
  const { autogrowMaxGb } = await import('./diskGrow');
  const { rootDiskCapGb, orgSpecLimits } = await import('./config');
  const org = 'org_autogrow_unit';
  const rootCap = rootDiskCapGb(org);
  expect(rootCap).toBe(Math.min(500, orgSpecLimits(org).maxDiskGb * 5));
  expect(autogrowMaxGb(org, {}, true)).toBe(rootCap);
  expect(autogrowMaxGb(org, { diskAutogrow: { maxGb: 0 } }, true)).toBe(0);
  expect(autogrowMaxGb(org, { diskAutogrow: { maxGb: 30 } }, true)).toBe(Math.min(30, rootCap));
  expect(autogrowMaxGb(org, { diskAutogrow: { maxGb: 100000 } }, true)).toBe(rootCap);
  // An ordinary sandbox keeps the global default (off).
  expect(autogrowMaxGb(org, {}, false)).toBe(0);
});

test('how full a guest disk is: its bytes, or its own percent, whichever is fuller', async () => {
  const { guestDiskUsedPct } = await import('./diskGrow');
  const GIB = 2 ** 30;
  // A percent that ran behind its bytes (2026-10-28: main2 reported 63% with ~20% free).
  expect(guestDiskUsedPct({ usedPct: 63, totalBytes: 500 * GIB, availBytes: 100 * GIB })).toBe(80);
  expect(guestDiskUsedPct({ usedPct: 91, totalBytes: 100 * GIB, availBytes: 50 * GIB })).toBe(91);
  // Only one of the two.
  expect(guestDiskUsedPct({ usedPct: 95, totalBytes: 80 * GIB })).toBe(95);
  expect(guestDiskUsedPct({ totalBytes: 100 * GIB, availBytes: 5 * GIB })).toBe(95);
  expect(guestDiskUsedPct({ totalBytes: 0, availBytes: 0 })).toBeNull();
  expect(guestDiskUsedPct(null)).toBeNull();
});

test('an auto-grow starts from the bigger of disk_gb and the filesystem the guest has', async () => {
  const { autoGrowBaseGb } = await import('./diskGrow');
  const GIB = 2 ** 30;
  expect(autoGrowBaseGb(100, 225 * GIB)).toBe(225);
  expect(autoGrowBaseGb(100, 98 * GIB)).toBe(100);
  expect(autoGrowBaseGb(100, null)).toBe(100);
  expect(autoGrowTargetGb(autoGrowBaseGb(100, 225 * GIB), 500)).toBe(338);
});
