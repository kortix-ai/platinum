// "Claim this machine's usable maximum", pinned from both ends.
//
// A directory-mode storage node is a guest on somebody else's filesystem, and
// the capacity it may claim is a pool: free space, minus an absolute OS reserve
// and a percentage safety margin. That pool is computed TWICE — once here, from
// the inventory the box reported, so an approval can propose a number; and once
// on the box, from live free space, when the plan is applied. A capacity of
// 'max' is only safe if the two land on the SAME INTEGER: a control plane that
// rounds one way proposes a capacity the box then clamps, and one that rounds
// the other strands the difference. That is exactly how a hand-typed 700 GB sat
// on a box with a 720 GiB pool.
//
// So the installer's own `usable_directory_capacity_bytes` is sourced out of
// the real script and run against the same inputs as the TypeScript one. No
// third copy of the formula is written in this file.

import { test, expect } from 'bun:test';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  usableDirectoryCapacityBytes,
  inventoryHeadroom,
  directoryCapacityMaxBytes,
  directoryCapacityProposals,
  registerCapacityCeiling,
  STORAGE_NODE_MIN_CAPACITY_BYTES,
} from './api/storageNodes';

const INSTALLER = join(resolve(import.meta.dir, '..', '..', '..'), 'infra', 'scripts', 'install-storage-node.sh');
const GIB = 1024 ** 3;
const HEADROOM = { minFreeGiB: 64, minFreePct: 10 };

/** The installer's own function, on the installer's own terms. */
function shellUsableBytes(fsSize: number, fsAvail: number, ours = 0): number | null {
  const run = spawnSync('bash', ['-c', [
    'set -euo pipefail',
    `source ${JSON.stringify(INSTALLER)}`,
    `usable_directory_capacity_bytes ${fsSize} ${fsAvail} ${ours}`,
  ].join('\n')], { encoding: 'utf8' });
  if (run.status !== 0) return null;
  return Number(run.stdout.trim());
}

/** A minimal inventory in the vocabulary the box actually posts. */
function inventoryWith(filesystems: Array<Record<string, unknown>>, headroom: unknown = { min_free_gib: 64, min_free_pct: 10 }) {
  return { filesystems, ...(headroom === undefined ? {} : { headroom }) };
}

// ── The two halves of the rule agree, exactly ───────────────────────────────

test('the control plane and the installer compute the identical pool', () => {
  const cases: Array<[number, number]> = [
    // midday-hot-storage: a 933 GiB root filesystem, which is the whole reason
    // this exists — the approved 700000000000 left ~73 GB of pool unclaimed.
    [1_001_562_161_152, 941_988_532_224],
    // Round numbers, and deliberately awkward ones: the margin is the half of
    // the rule that truncates, so a size that is not a multiple of 100 is where
    // a second implementation would disagree by a byte.
    [933 * GIB, 880 * GIB],
    [1_001_562_161_153, 941_988_532_223],
    [4 * 1024 * GIB, 3_999_999_999_999],
    [200 * GIB, 199 * GIB],
    [99, 99],
  ];
  for (const [size, avail] of cases) {
    const ours = Math.floor(avail / 7);
    const mine = usableDirectoryCapacityBytes(size, avail, HEADROOM, ours);
    const theirs = shellUsableBytes(size, avail, ours);
    // The shell prints nothing and fails when the pool is empty; this side
    // returns the number and lets the caller decide, so only a positive pool
    // is comparable — and an empty one has to be empty on both sides.
    if (mine > 0) expect(theirs).toBe(mine);
    else expect(theirs).toBeNull();
  }
});

test('the pool is the free space minus BOTH reserves, never one of them', () => {
  const size = 1_001_562_161_152;
  const avail = 941_988_532_224;
  const usable = usableDirectoryCapacityBytes(size, avail, HEADROOM);
  expect(usable).toBe(avail - 64 * GIB - Math.floor((size * 10) / 100));
  expect(usable).toBeLessThan(avail - 64 * GIB);
  expect(usable).toBeLessThan(avail - Math.floor(size / 10));
  // Once the node is completely full, the filesystem still has both reserves.
  expect(avail - usable).toBe(64 * GIB + Math.floor(size / 10));
});

test('a filesystem that cannot cover the reserve and the margin has no pool', () => {
  expect(usableDirectoryCapacityBytes(70 * GIB, 65 * GIB, HEADROOM)).toBeLessThanOrEqual(0);
  expect(shellUsableBytes(70 * GIB, 65 * GIB)).toBeNull();
});

// ── Resolving the sentinel against an inventory ─────────────────────────────

test("'max' resolves to the pool of the mount it names", () => {
  const inventory = inventoryWith([
    { mount: '/', size_bytes: 1_001_562_161_152, avail_bytes: 941_988_532_224, read_only: false },
    { mount: '/boot', size_bytes: 1_063_256_064, avail_bytes: 800_000_000, read_only: false },
  ]);
  const root = directoryCapacityMaxBytes(inventory, '/');
  expect(root).toBe(941_988_532_224 - 64 * GIB - Math.floor((1_001_562_161_152 * 10) / 100));
  expect(root).toBe(773_112_839_373);
  // More than the 700000000000 a human typed, which is the stranded capacity.
  expect(root!).toBeGreaterThan(700_000_000_000);
  // /boot cannot cover a 64 GiB reserve, so it is not a max-mode target.
  expect(directoryCapacityMaxBytes(inventory, '/boot')).toBeNull();
});

test("'max' refuses a mount that is absent, read-only, or below the minimum", () => {
  const inventory = inventoryWith([
    { mount: '/', size_bytes: 1_001_562_161_152, avail_bytes: 941_988_532_224, read_only: true },
    { mount: '/data', size_bytes: 70 * GIB, avail_bytes: 65 * GIB, read_only: false },
    { mount: '/tiny', size_bytes: 70 * GIB, avail_bytes: 64 * GIB + 7 * GIB + 500_000, read_only: false },
  ]);
  expect(directoryCapacityMaxBytes(inventory, '/')).toBeNull();
  expect(directoryCapacityMaxBytes(inventory, '/nope')).toBeNull();
  expect(directoryCapacityMaxBytes(inventory, '/data')).toBeNull();
  // Positive, but not a capacity anything should be enrolled with.
  const tiny = usableDirectoryCapacityBytes(70 * GIB, 64 * GIB + 7 * GIB + 500_000, HEADROOM);
  expect(tiny).toBeGreaterThan(0);
  expect(tiny).toBeLessThan(STORAGE_NODE_MIN_CAPACITY_BYTES);
  expect(directoryCapacityMaxBytes(inventory, '/tiny')).toBeNull();
});

test('the headroom the box reported is the headroom applied to it', () => {
  // The installer's two constants are static in a file served byte-verbatim, so
  // a control plane whose limits have been tuned must still compute the number
  // the box will reproduce.
  expect(inventoryHeadroom(inventoryWith([], { min_free_gib: 128, min_free_pct: 5 })))
    .toEqual({ minFreeGiB: 128, minFreePct: 5 });
  const size = 1_001_562_161_152;
  const avail = 941_988_532_224;
  const inventory = inventoryWith(
    [{ mount: '/', size_bytes: size, avail_bytes: avail, read_only: false }],
    { min_free_gib: 128, min_free_pct: 5 },
  );
  expect(directoryCapacityMaxBytes(inventory, '/'))
    .toBe(avail - 128 * GIB - Math.floor((size * 5) / 100));
  // A box that predates the field falls back to the configured limits, which
  // installStorageNodeSh.guards.test.ts pins to the script's own constants.
  expect(inventoryHeadroom(inventoryWith([], undefined))).toEqual(HEADROOM);
  expect(inventoryHeadroom(inventoryWith([], { min_free_gib: 'lots' }))).toEqual(HEADROOM);
});

test('every approvable mount comes back with the capacity max would give it', () => {
  const inventory = inventoryWith([
    { mount: '/', size_bytes: 1_001_562_161_152, avail_bytes: 941_988_532_224, read_only: false },
    { mount: '/boot', size_bytes: 1_063_256_064, avail_bytes: 800_000_000, read_only: false },
    { mount: '/mnt/data', size_bytes: 4 * 1024 * GIB, avail_bytes: 4 * 1000 * GIB, read_only: false },
    { mount: '/mnt/ro', size_bytes: 4 * 1024 * GIB, avail_bytes: 4 * 1000 * GIB, read_only: true },
  ]);
  expect(directoryCapacityProposals(inventory)).toEqual([
    { mount: '/', capacity_bytes: 773_112_839_373 },
    { mount: '/mnt/data', capacity_bytes: usableDirectoryCapacityBytes(4 * 1024 * GIB, 4 * 1000 * GIB, HEADROOM) },
  ]);
  expect(directoryCapacityProposals(undefined)).toEqual([]);
  expect(directoryCapacityProposals({ filesystems: 'nope' })).toEqual([]);
});

// ── What a box may report back ──────────────────────────────────────────────

test('a plan-mode approval is still an exact ceiling at register', () => {
  const plan = { target_kind: 'directory', mount: '/', data_root: '/var/lib/platinum-storage/objects' };
  const inventory = inventoryWith([{ mount: '/', size_bytes: 1_001_562_161_152, avail_bytes: 941_988_532_224, read_only: false }]);
  expect(registerCapacityCeiling(plan, inventory, 700_000_000_000)).toBe(700_000_000_000);
  expect(registerCapacityCeiling({ ...plan, target_kind: 'device' }, inventory, 700_000_000_000)).toBe(700_000_000_000);
  expect(registerCapacityCeiling(null, inventory, 700_000_000_000)).toBe(700_000_000_000);
});

test('a max-mode approval lets the box report what the filesystem physically is, and no more', () => {
  const plan = { target_kind: 'directory', mount: '/', capacity_mode: 'max', data_root: '/var/lib/platinum-storage/objects' };
  const inventory = inventoryWith([{ mount: '/', size_bytes: 1_001_562_161_152, avail_bytes: 941_988_532_224, read_only: false }]);
  // Free space can legitimately grow between the inventory and the apply, so
  // the box resolving MORE than the proposal is the approved outcome — but it
  // cannot invent a disk.
  expect(registerCapacityCeiling(plan, inventory, 773_112_839_373)).toBe(1_001_562_161_152);
  // An inventory that cannot answer never widens the check.
  expect(registerCapacityCeiling(plan, inventoryWith([]), 773_112_839_373)).toBe(773_112_839_373);
  expect(registerCapacityCeiling(plan, undefined, 773_112_839_373)).toBe(773_112_839_373);
});
