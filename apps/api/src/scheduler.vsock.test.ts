// Tests for the vsock-cid collision backstop (R4).
//
// allocVsockCid probes for a free cid but the probe and the row write aren't
// atomic, so two placements onto the SAME host can draw the same random cid and
// the loser hits a 23505 on sandboxes_host_vsock_cid_uniq. Before the fix the
// per-org spawn lock only serialized same-org spawns, so a cross-org collision
// fell through to a raw 500. writeWithVsockCid + isVsockCidCollision turn that
// into a transparent re-roll.
//
// Two layers:
//  1. Unit — the helpers, over a stubbed db (allocVsockCid's probe always finds
//     the cid free, so each call returns a fresh random cid).
//  2. Source guards — the four write sites are wired through the backstop.

import { test, expect } from 'bun:test';
import { mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// allocVsockCid probe returns [] → "cid is free", so it returns on the first roll.
// Counted, so a test can say whether the probe ran.
let probes = 0;
mock.module('./db/client', () => ({ db: { execute: async () => { probes++; return []; } } }));

const { isVsockCidCollision, writeWithVsockCid } = await import('./scheduler');

const vsockErr = { code: '23505', constraint_name: 'sandboxes_host_vsock_cid_uniq' };
const nameErr = { code: '23505', constraint_name: 'sandboxes_org_name_uniq' };

// ── isVsockCidCollision ─────────────────────────────────────────────────────

test('isVsockCidCollision matches the per-host vsock index only', () => {
  expect(isVsockCidCollision(vsockErr)).toBe(true);
  expect(isVsockCidCollision({ code: '23505', constraint: 'sandboxes_host_vsock_cid_uniq' })).toBe(true);
  expect(isVsockCidCollision(nameErr)).toBe(false);          // name race ≠ vsock race
  expect(isVsockCidCollision({ code: '23505' })).toBe(false); // some other 23505
  expect(isVsockCidCollision({ code: '40001' })).toBe(false); // serialization, not us
  expect(isVsockCidCollision(null)).toBe(false);
});

// ── writeWithVsockCid ───────────────────────────────────────────────────────

test('success on first try returns the cid that was written', async () => {
  let calls = 0;
  let written = -1;
  const cid = await writeWithVsockCid('host_1', async (c) => { calls++; written = c; });
  expect(calls).toBe(1);
  expect(cid).toBe(written);
  expect(cid).toBeGreaterThanOrEqual(100);
});

test('re-rolls on a vsock 23505 and returns the cid that finally landed', async () => {
  const tried: number[] = [];
  let n = 0;
  const cid = await writeWithVsockCid('host_1', async (c) => {
    tried.push(c);
    if (n++ < 2) throw vsockErr; // collide twice, then succeed
  });
  expect(tried.length).toBe(3);  // two re-rolls
  expect(cid).toBe(tried[2]);    // returns the winning cid, not an earlier one
  for (const c of tried) expect(c).toBeGreaterThanOrEqual(100);
});

test('a non-vsock error propagates immediately without retrying', async () => {
  let calls = 0;
  await expect(
    writeWithVsockCid('host_1', async () => { calls++; throw nameErr; }),
  ).rejects.toMatchObject({ constraint_name: 'sandboxes_org_name_uniq' });
  expect(calls).toBe(1); // no re-roll on an unrelated constraint
});

test('gives up after a bounded number of persistent collisions', async () => {
  let calls = 0;
  await expect(
    writeWithVsockCid('host_1', async () => { calls++; throw vsockErr; }),
  ).rejects.toMatchObject({ code: '23505' });
  expect(calls).toBe(5); // bounded — does not spin forever on a saturated host
});

// ── firstUnprobed (org setting spawnFewerRoundTrips: clone and fork) ─────────

test('firstUnprobed: the first cid goes out without the probe; a collision re-rolls WITH it', async () => {
  probes = 0;
  const tried: number[] = [];
  let n = 0;
  const cid = await writeWithVsockCid('host_1', async (c) => {
    tried.push(c);
    if (n++ === 0) throw vsockErr; // the unprobed cid was taken: the unique index said so
  }, { firstUnprobed: true });
  expect(tried.length).toBe(2);
  expect(cid).toBe(tried[1]);
  for (const c of tried) { expect(c).toBeGreaterThanOrEqual(100); expect(c).toBeLessThan(1_000_100); }
  expect(probes).toBe(1); // the first attempt sent none, the re-roll one
});

test('firstUnprobed: one write, no probe, on the common path; without it, one probe first', async () => {
  probes = 0;
  await writeWithVsockCid('host_1', async () => {}, { firstUnprobed: true });
  expect(probes).toBe(0);
  await writeWithVsockCid('host_1', async () => {});
  expect(probes).toBe(1);
});

// ── source guards: the four write sites are wired through the backstop ───────

const SBX = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
const RETRY = readFileSync(join(import.meta.dir, 'db/retry.ts'), 'utf8');

test('the standalone write sites (restore, clone, fork) go through writeWithVsockCid', () => {
  const n = (SBX.match(/writeWithVsockCid\(/g) ?? []).length;
  expect(n).toBeGreaterThanOrEqual(3);
});

test('the create transaction opts into vsock-collision retries', () => {
  // Terminal admission adds a classified rollback-only fallback. CID and
  // pre-COMMIT connection failures remain retryable after that classification.
  const retry = SBX.match(/alsoRetry: \(e\) => \{([\s\S]*?)\n    \} \}/)?.[1];
  expect(retry).toBeDefined();
  expect(retry!).toContain("terminalGates && (e?.code === 'PTA01' || e?.code === 'PTA04')");
  expect(retry!).toContain('return isVsockCidCollision(e) || (!spawnBodyDone && !spawnCommitDispatched && isTransientDbConnectionError(e))');
});

test('no raw allocVsockCid write site remains in the handlers', () => {
  // The import was dropped; only a comment may still mention the name.
  expect(/await allocVsockCid\(/.test(SBX)).toBe(false);
});

test('withRetry supports the alsoRetry opt-in', () => {
  expect(/alsoRetry\?\:\s*\(e: any\) => boolean/.test(RETRY)).toBe(true);
});
