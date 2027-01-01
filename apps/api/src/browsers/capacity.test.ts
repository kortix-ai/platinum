// The pure half of GET /v1/browsers/limits `available` (capacity.ts, limits.ts): how many browsers
// one host takes, the region's sum, and the org pool's cap over it. No database; the SQL that
// picks the hosts and reads their room is capacity.int.test.ts.
import { expect, test } from 'bun:test';
import { browsersAcrossHosts, browsersOnHost, committedRootfs, type HostRoom } from './capacity';
import { availableBrowsers } from './limits';
import { BROWSER_SANDBOX } from './image';

const GIB = 1024 ** 3;
const size = BROWSER_SANDBOX; // 2 vCPU, 2048 MB, 10 GB
const rootfs = { incomingBytes: 40 * GIB, committedBytes: 10 * GIB };
const roomy = { cpu: 1000, ramMb: 1_000_000, diskGb: 10_000, rootfsBytes: null };
const host = (r: Partial<HostRoom>): HostRoom => ({ ...roomy, ...r });

test('free RAM spread across hosts that each hold less than one browser places none, however much it adds up to', () => {
  // 16 hosts with 1.9 GB each: 30.4 GB free, and no host fits a 2 GB browser.
  const fragmented = Array.from({ length: 16 }, () => host({ ramMb: 1945 }));
  expect(fragmented.reduce((s, h) => s + h.ramMb, 0)).toBeGreaterThan(30_000);
  expect(browsersAcrossHosts(fragmented, size, rootfs)).toBe(0);
  // The same with vCPU: 1.5 free on each of 20 hosts.
  expect(browsersAcrossHosts(Array.from({ length: 20 }, () => host({ cpu: 1.5 })), size, rootfs)).toBe(0);
});

test('a host takes the fewest any one resource allows, and the region is the sum of its hosts', () => {
  expect(browsersOnHost(host({ ramMb: 10_240 }), size, rootfs)).toBe(5);         // RAM: 10240 / 2048
  expect(browsersOnHost(host({ cpu: 7.6 }), size, rootfs)).toBe(3);              // vCPU: 7.6 / 2, floored
  expect(browsersOnHost(host({ diskGb: 45 }), size, rootfs)).toBe(4);            // disk: 45 / 10
  // The over-provision guard: 40 GiB charged at placement, 10 GiB committed after. 75 GiB of room
  // passes the first (75 >= 40), the second (65), the third (55), the fourth (45), not a fifth (35).
  expect(browsersOnHost(host({ rootfsBytes: 75 * GIB }), size, rootfs)).toBe(4);
  expect(browsersOnHost(host({ rootfsBytes: 39 * GIB }), size, rootfs)).toBe(0);
  expect(browsersOnHost(host({ rootfsBytes: null }), size, rootfs)).toBe(488);   // no disk size reported: no line (RAM binds)
  // Over-allocated (a negative room) is none, never a negative count.
  expect(browsersOnHost(host({ ramMb: -4096 }), size, rootfs)).toBe(0);
  expect(browsersOnHost(host({ cpu: Number.NaN }), size, rootfs)).toBe(0);
  const mixed = [host({ ramMb: 10_240 }), host({ cpu: 7.6 }), host({ ramMb: 1945 }), host({ rootfsBytes: 75 * GIB })];
  expect(browsersAcrossHosts(mixed, size, rootfs)).toBe(5 + 3 + 0 + 4);
  expect(browsersAcrossHosts([], size, rootfs)).toBe(0);
});

test("a placed browser commits what the guard's own sum reads: the template's size or its disk, the worst case only with no size", () => {
  // GREATEST(COALESCE(t.total_size_bytes, 40 GiB), disk_gb GiB), scheduler.ts committedRootfsBytes.
  expect(committedRootfs(10, 0)).toBe(10 * GIB);             // a recorded 0 commits the disk, not the worst case
  expect(committedRootfs(10, null)).toBe(40 * GIB);          // no size recorded: the worst case
  expect(committedRootfs(10, undefined)).toBe(40 * GIB);     // no template at all: the same
  expect(committedRootfs(10, 2 * GIB)).toBe(10 * GIB);       // smaller than the disk: the disk
  expect(committedRootfs(10, 12 * GIB)).toBe(12 * GIB);      // larger than the disk: the template
  expect(committedRootfs(10, -1)).toBe(10 * GIB);
  // 80 GiB of room, each placement charged 40 GiB: a 0-byte template's browser commits 10 GiB once
  // placed, so the fifth still passes (80 - 4 x 10 = 40 >= 40). At the worst case only two did.
  const room = host({ rootfsBytes: 80 * GIB });
  expect(browsersOnHost(room, size, { incomingBytes: 40 * GIB, committedBytes: committedRootfs(10, 0) })).toBe(5);
  expect(browsersOnHost(room, size, { incomingBytes: 40 * GIB, committedBytes: 40 * GIB })).toBe(2);
});

test("available is the org pool's room, and no more than the region's hosts take", () => {
  expect(availableBrowsers(15, 0)).toBe(0);    // the Dev soak: the pool had room for 15, no host for one
  expect(availableBrowsers(2, 12)).toBe(2);    // the org's own cap binds
  expect(availableBrowsers(15, 12)).toBe(12);  // the hosts bind
  expect(availableBrowsers(-3, 12)).toBe(0);   // an org over its pool (a lowered tier)
  expect(availableBrowsers(15, null)).toBe(15); // the region's room could not be read: the pool's alone
});
