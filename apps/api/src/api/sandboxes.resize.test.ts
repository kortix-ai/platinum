// Fence for in-place resize (2026-06-03). Resize cold-boots a stopped sandbox
// at a new cpu/ram/disk from its PRESERVED overlay (resize = restart).
// These are source guards on the invariants that, if broken, cause real harm:
//  - capacity MUST be reserved for the new size (else resize overcommits the host)
//  - resize MUST only run on a stopped OR failed-start sandbox (never a live/
//    starting one) — but a failed-start box IS resizable so a cold boot from its
//    intact overlay can recover it instead of stranding the workspace
//  - disk MUST only grow (offline resize2fs can't shrink populated fs safely)
//  - host-agent startVM MUST skip the clone when rootfs==overlay (else it wipes
//    the user's disk by cp-ing the overlay onto itself)
//  - the sandbox.resize_boot op MUST exist (the cold-boot path)
// Behavior is verified e2e on prod (1c/512m/2g -> 2c/1024m/4g: guest nproc 1->2,
// MemTotal ~459->961MB, root 2->4GB, data preserved); these lock it in cheaply.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SBX = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
const HOSTS = readFileSync(join(import.meta.dir, 'hosts.ts'), 'utf8');
const HOST_AGENT = readFileSync(join(import.meta.dir, '../../../../hosts/host-agent/cmd/host-agent/main.go'), 'utf8');

function resizeHandler(): string {
  const i = SBX.indexOf(".post('/:id/resize'");
  expect(i, '/resize endpoint must exist').toBeGreaterThan(-1);
  // slice to the next route definition
  const j = SBX.indexOf("\n  .", i + 10);
  return SBX.slice(i, j === -1 ? SBX.length : j);
}

test('/resize reserves capacity for the new size (no overcommit)', () => {
  expect(/reserveCapacity\(/.test(resizeHandler()), 'resize must reserveCapacity for the new size').toBe(true);
});

test('/resize runs on stopped OR failed-start (recover a stranded box), rejects others', () => {
  const h = resizeHandler();
  // A failed-start box with an intact overlay must be recoverable via cold boot,
  // not permanently stranded (it can't /start — no snapshot to resume).
  expect(h.includes("sbx.state !== 'stopped' && sbx.state !== 'failed-start'"), 'resize must reject only non-(stopped|failed-start) sandboxes').toBe(true);
  expect(h.includes('sandbox_not_resizable'), 'with the sandbox_not_resizable code').toBe(true);
});

test('/resize refuses to shrink disk', () => {
  const h = resizeHandler();
  expect(h.includes('newDisk < sbx.diskGb'), 'resize must reject disk shrink').toBe(true);
  expect(h.includes('disk_shrink_unsupported')).toBe(true);
});

test('/resize enqueues the cold-boot op, not a resume', () => {
  const h = resizeHandler();
  expect(h.includes('sandbox.resize_boot'), 'resize must enqueue sandbox.resize_boot').toBe(true);
  expect(h.includes("op: 'sandbox.start'"), 'resize must NOT use the resume op').toBe(false);
});

test('host-agent startVM skips the clone when rootfs IS the overlay (no data wipe)', () => {
  expect(/rootfsPath != overlayPath/.test(HOST_AGENT), 'startVM must guard the reflink clone with rootfsPath != overlayPath').toBe(true);
});

test('host-agent has the sandbox.resize_boot op', () => {
  expect(HOST_AGENT.includes('case "sandbox.resize_boot":'), 'host-agent must handle sandbox.resize_boot').toBe(true);
});

// FAA hardening guards (2026-06-03) — the failure modes we covered before they bit:

test('resize_boot discards the stop-snap ONLY after a successful boot (failure keeps it)', () => {
  const i = HOST_AGENT.indexOf('case "sandbox.resize_boot":');
  const j = HOST_AGENT.indexOf('case "sandbox.warm_chunks":', i);
  const seg = HOST_AGENT.slice(i, j);
  const startVMAt = seg.indexOf('startVM(');
  const removeAt = seg.indexOf('os.RemoveAll(filepath.Join(jailDir, "stop-snap")');
  expect(startVMAt, 'startVM must be called in resize_boot').toBeGreaterThan(-1);
  expect(removeAt, 'resize_boot must still remove the stale snap (on success)').toBeGreaterThan(-1);
  // The deletion must come AFTER the boot — deleting it first would make a failed
  // resize unrecoverable (no snapshot left to fall back to).
  expect(removeAt > startVMAt, 'stop-snap deletion must be AFTER startVM, not before').toBe(true);
});

test('/resize releases capacity + reverts if enqueue fails (no leak / stuck starting)', () => {
  const h = resizeHandler();
  expect(h.includes('releaseCapacity('), '/resize must release capacity on enqueue failure').toBe(true);
  expect(h.includes('resize_prev'), '/resize must stash the prior size for failure recovery').toBe(true);
});

test('a failed resize_boot reverts to stopped at the prior size (recoverable, not stranded)', () => {
  // hosts.ts completion handler: failed-start + op=resize_boot → revert via resize_prev.
  expect(/origCmd\?\.op === 'sandbox\.resize_boot'/.test(HOSTS), 'completion handler must special-case resize_boot').toBe(true);
  expect(HOSTS.includes('resize_prev'), 'handler must read resize_prev to revert the size').toBe(true);
  expect(/u\.state = 'stopped'/.test(HOSTS), 'failed resize must become stopped (recoverable), not stay failed-start').toBe(true);
});

// A live grow refused because the root filesystem's journal was too small
// (diskGrow.unsupported) tells the caller to stop and resize. That cold boot
// gives the filesystem a journal that can grow online (host-agent
// rootfs_journal.go), so it must also forget the refusal; otherwise /resize on
// the running box keeps answering 409 and auto-grow skips it for good.
test('a stopped /resize forgets a refused live grow', () => {
  const h = resizeHandler();
  expect(/- 'diskGrow'\) \|\| jsonb_build_object\(\s*'resize_prev'/.test(h), 'the cold-boot resize must drop metadata.diskGrow').toBe(true);
});
