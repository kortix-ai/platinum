// The enrollment inventory contract, pinned from both ends.
//
// WHY THIS FILE EXISTS: the storage-node installer and the storage-node control
// plane were built on separate branches and their enrollment contracts never
// met. InventoryBody is .strict() and the installer posted a payload with a
// different vocabulary, so POST /internal/storage-nodes/enrollment/inventory
// answered 400 for every box that ever ran it — and the shapes could drift
// again the same way, silently, because nothing joined them.
//
// WHAT IS REAL HERE AND WHAT IS RECORDED. The *code path* is real: this runs
// infra/scripts/install-storage-node.sh's own build_inventory_json — the actual
// python probe, sourced out of the actual script — and parses what it writes
// with the actual InventoryBody zod object imported from the route. Neither
// side is re-described in this file, so neither side can be right here and
// wrong in production.
//
// The *hardware* is recorded, not live: storageNodeInventoryContract.fixture.ts
// is a read-only capture of midday-hot-storage (see its header). A running
// installer reads lsblk/findmnt/ip/sysfs/by-id; here those are replayed from
// the capture through the same seams the script exposes for the purpose
// (SYSFS_ROOT, DEV_DISK_BY_ID_DIR, DEV_MD_DIR, OS_RELEASE_PATH,
// PROC_MEMINFO_PATH, PROC_SWAPS_PATH) plus PATH stubs for the three commands.
//
// So this proves: given the facts a real box presents, the installer builds a
// payload the control plane accepts, and the control plane still rejects a
// payload with a field nobody agreed to. It does not prove that the probe reads
// a live kernel correctly — only running it on a box does that, and it has
// been.

import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { InventoryBody } from './api/storageNodes';
import { MIDDAY_HOT_STORAGE_PROBE, type StorageNodeProbeFixture } from './storageNodeInventoryContract.fixture';

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..');
const INSTALLER = join(REPO_ROOT, 'infra', 'scripts', 'install-storage-node.sh');

const NODE_NAME = 'midday-hot-storage';
const LISTEN = '100.110.106.21:18055';

/**
 * Replay one recorded box through the installer's own probe.
 *
 * Returns whatever build_inventory_json wrote, parsed as JSON and otherwise
 * untouched — deliberately `unknown`, so the only thing in this file that may
 * decide the payload is well-formed is InventoryBody itself.
 */
function buildInventory(fixture: StorageNodeProbeFixture): unknown {
  const dir = mkdtempSync(join(tmpdir(), 'pt-storage-inventory-'));
  try {
    const write = (rel: string, body: string) => {
      const path = join(dir, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
      return path;
    };

    // /sys, rebuilt with its symlink topology intact. parent_disk_of() reads
    // the parent of /sys/class/block/<part>'s REAL location, so a flat tree of
    // plain directories would silently answer "block" for every member and the
    // md fingerprint this fixture exists to exercise would be meaningless.
    const sysfs = join(dir, 'sys');
    for (const [name, entry] of Object.entries(fixture.sysfs)) {
      const real = join(sysfs, entry.real.replace(/^\//, ''));
      mkdirSync(real, { recursive: true });
      if (entry.partition) writeFileSync(join(real, 'partition'), '1\n');
      for (const slave of entry.slaves) mkdirSync(join(real, 'slaves', slave), { recursive: true });
      const classBlock = join(sysfs, 'class', 'block');
      mkdirSync(classBlock, { recursive: true });
      symlinkSync(relative(classBlock, real), join(classBlock, name));
      mkdirSync(join(sysfs, 'block', name, 'holders'), { recursive: true });
      for (const holder of entry.holders) mkdirSync(join(sysfs, 'block', name, 'holders', holder), { recursive: true });
    }

    // The by-id and /dev/md links are dangling on purpose: nothing resolves
    // them to a real device, and nothing needs to — by_id_for() and
    // foreign_homehost() compare realpath() strings, and realpath of a
    // dangling link is still the target path it names.
    const byIdDir = join(dir, 'dev', 'disk', 'by-id');
    mkdirSync(byIdDir, { recursive: true });
    for (const [name, target] of Object.entries(fixture.byId)) symlinkSync(target, join(byIdDir, name));
    const devMdDir = join(dir, 'dev', 'md');
    mkdirSync(devMdDir, { recursive: true });
    for (const [name, target] of Object.entries(fixture.devMd)) symlinkSync(target, join(devMdDir, name));

    const lsblkJson = write('probe/lsblk.json', JSON.stringify(fixture.lsblkJson));
    const findmntJson = write('probe/findmnt.json', JSON.stringify(fixture.findmntJson));
    const ipJson = write('probe/ip-addr.json', JSON.stringify(fixture.ipAddrJson));
    const targets = write('probe/findmnt-targets.tsv',
      Object.entries(fixture.findmntTarget).map(([path, source]) => `${path}\t${source}\n`).join(''));
    const swaps = write('probe/swaps', fixture.procSwaps);
    const osRelease = write('probe/os-release', fixture.osRelease);
    const meminfo = write('probe/meminfo', fixture.procMeminfo);

    // PATH stubs for the three commands the probe shells out to. `findmnt`
    // serves both forms the probe uses: -J for the filesystem tree, and
    // `-n -o SOURCE --target P` for the OS-role lookup (exit 1 with no output
    // for a path the recorded box had no answer for, which is what real findmnt
    // does for a path that does not exist).
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    const stub = (name: string, body: string) => {
      const path = join(bin, name);
      writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(path, 0o755);
    };
    stub('lsblk', `[ "$1" = -J ] && { cat ${JSON.stringify(lsblkJson)}; exit 0; }\nexit 1`);
    stub('findmnt', [
      `if [ "$1" = -J ]; then cat ${JSON.stringify(findmntJson)}; exit 0; fi`,
      `if [ "$1" = -n ] && [ "$2" = -o ] && [ "$3" = SOURCE ] && [ "$4" = --target ]; then`,
      `  awk -F'\\t' -v p="$5" '$1==p{print $2; hit=1} END{exit !hit}' ${JSON.stringify(targets)}; exit $?`,
      `fi`,
      `exit 1`,
    ].join('\n'));
    stub('ip', `[ "$1" = -j ] && { cat ${JSON.stringify(ipJson)}; exit 0; }\nexit 1`);

    const out = join(dir, 'inventory.json');
    const script = [
      'set -euo pipefail',
      `source ${JSON.stringify(INSTALLER)}`,
      `INSTALL_TEMP_DIR=${JSON.stringify(join(dir, 'work'))}`,
      'mkdir -p "$INSTALL_TEMP_DIR"',
      `NODE_ID_ARG=${JSON.stringify(NODE_NAME)}`,
      `LISTEN_ADDR=${JSON.stringify(LISTEN)}`,
      `SYSFS_ROOT=${JSON.stringify(sysfs)}`,
      `DEV_DISK_BY_ID_DIR=${JSON.stringify(byIdDir)}`,
      `DEV_MD_DIR=${JSON.stringify(devMdDir)}`,
      `OS_RELEASE_PATH=${JSON.stringify(osRelease)}`,
      `PROC_MEMINFO_PATH=${JSON.stringify(meminfo)}`,
      `PROC_SWAPS_PATH=${JSON.stringify(swaps)}`,
      `build_inventory_json ${JSON.stringify(out)}`,
    ].join('\n');
    const run = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
    });
    expect(run.stderr + run.stdout, 'the installer probe failed').toBe('');
    expect(run.status).toBe(0);
    return JSON.parse(readFileSync(out, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const inventory = buildInventory(MIDDAY_HOT_STORAGE_PROBE);

test('the payload the installer actually builds parses as InventoryBody', () => {
  const parsed = InventoryBody.safeParse(inventory);
  // The whole failure this file exists for reads as a wall of zod issues, so
  // print them rather than a bare `false !== true`.
  expect(parsed.success ? null : JSON.stringify(parsed.error.issues, null, 2)).toBe(null);
});

test('.strict() is doing its job — one field nobody agreed to is a 400', () => {
  // The negative half. Without it, "it parses" would also be true of a schema
  // that had been quietly loosened to passthrough, and the drift this file
  // guards against would be invisible again.
  const withStray = { ...(inventory as Record<string, unknown>), tailscale_status: '{"Self":{}}' };
  const parsed = InventoryBody.safeParse(withStray);
  expect(parsed.success).toBe(false);
  expect(JSON.stringify(parsed.success ? [] : parsed.error.issues)).toContain('tailscale_status');
});

test('a stray field nested inside a device is refused too, not just a top-level one', () => {
  const body = structuredClone(inventory) as any;
  body.devices[0].by_id_paths = ['/dev/disk/by-id/nvme-x'];
  expect(InventoryBody.safeParse(body).success).toBe(false);
});

// ── What the payload has to SAY, not just what shape it is ──────────────────
//
// A schema check alone would pass for a probe that reported an empty devices
// list and no addresses. These are the facts the control plane's own guards
// read, checked against what this box really is.

test('both physical disks come back is_os_disk — the guard the old payload could not answer', () => {
  const devices = (inventory as any).devices as any[];
  const disks = devices.filter((d) => d.kind === 'disk');
  expect(disks.map((d) => d.name).sort()).toEqual(['nvme0n1', 'nvme1n1']);
  // / and /boot are RAID1 arrays over partitions of BOTH disks, and /boot/efi
  // is a plain partition of nvme0n1. Every one of them is an OS role, so
  // neither disk is erasable and the box has no device target at all — which is
  // the true state of midday-hot-storage and the reason directory mode exists.
  for (const disk of disks) expect(disk.is_os_disk).toBe(true);
  for (const device of devices) expect(device.blocked_reasons.length).toBeGreaterThan(0);
});

test('every device carries a canonical by-id path, and an array is pinned by its uuid', () => {
  const devices = (inventory as any).devices as any[];
  for (const device of devices) expect(device.by_id.startsWith('/dev/disk/by-id/')).toBe(true);
  const arrays = devices.filter((d) => d.kind === 'md');
  expect(arrays.length).toBe(2);
  for (const array of arrays) {
    // md-name-* moves with the hostname and md0/md127 renumbering is what by-id
    // exists to survive, so only the array UUID is an identity worth pinning.
    expect(array.by_id.startsWith('/dev/disk/by-id/md-uuid-')).toBe(true);
    // Members are pinned by the SERIAL of the physical disk under them, which
    // is what makes an md fingerprint stronger than a disk one.
    expect(array.members.length).toBe(2);
    for (const member of array.members) {
      expect(member.parent_disk).toMatch(/^nvme[01]n1$/);
      expect(member.parent_serial).toMatch(/^S6F7NU0T8003(69|83)$/);
    }
    expect(array.foreign_homehost).toBe(false);
  }
});

test('the tailnet address is reported private and the public one is not', () => {
  const addresses = (inventory as any).addresses as any[];
  const tailnet = addresses.find((a) => a.address === '100.110.106.21');
  // 100.64.0.0/10 is CGNAT, which Python's is_private does NOT cover. Getting
  // this wrong reports the only address the fleet can reach this box on as
  // public, and the panel's endpoint picker (which filters on `private`) offers
  // an empty list.
  expect(tailnet).toMatchObject({ iface: 'tailscale0', family: 'inet', private: true });
  expect(addresses.find((a) => a.address === '51.159.203.252')).toMatchObject({ family: 'inet', private: false });
  // Loopback and link-local are never offered: the control plane refuses a
  // loopback endpoint outright, and a link-local address needs a zone index no
  // URL carries.
  expect(addresses.some((a) => a.address.startsWith('127.') || a.address === '::1')).toBe(false);
  expect(addresses.some((a) => a.address.toLowerCase().startsWith('fe80'))).toBe(false);
});

test('the root filesystem is an approvable directory target, sized by the box', () => {
  const filesystems = (inventory as any).filesystems as any[];
  const root = filesystems.find((f) => f.is_root);
  expect(root.mount).toBe('/');
  expect(root.read_only).toBe(false);
  const headroom = (inventory as any).headroom;
  expect(headroom).toEqual({ min_free_gib: 64, min_free_pct: 10 });
  // The number the control plane now approves against, recomputed here from the
  // reported inputs and the reported rule: if the box ever changed the formula
  // without changing `headroom`, an approval at usable_bytes would be clamped
  // on the box and this is where that shows up.
  const expected = root.avail_bytes
    - headroom.min_free_gib * 1024 ** 3
    - Math.floor((root.size_bytes * headroom.min_free_pct) / 100);
  expect(root.usable_bytes).toBe(expected);
  expect(root.usable_bytes).toBeGreaterThan(700 * 1024 ** 3);
  // Pseudo filesystems are never candidates.
  expect(filesystems.some((f) => f.fstype === 'tmpfs' || f.fstype === 'squashfs')).toBe(false);
});

test('the box identifies itself, and none of it is trusted for anything', () => {
  const body = inventory as any;
  expect(body.node_name).toBe(NODE_NAME);
  expect(body.listen).toBe(LISTEN);
  expect(body.agent_version).toBe('installer');
  expect(body.os).toBe('Ubuntu 24.04.3 LTS');
  expect(body.ram_bytes).toBe(63376228 * 1024);
});
