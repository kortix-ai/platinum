// The high-water mark has to survive the thing it describes.
//
// The excursion alert is correct and it is not enough. It fires on real
// 250-550 MB/s climbs, and it fires IN THE SAME SECOND as the kill — detection
// is not mitigation, and nothing downstream of it can act in time. What it can
// still do is leave evidence, and that is exactly what it did not do:
//
//   - `rssPeak` lives in the process the kernel killed, so the successor starts
//     at zero and the restart reads as a healthy cold start.
//   - `systemctl show -p MemoryPeak` reads the unit's CURRENT invocation, so
//     after a restart it describes the successor. That is not a subtlety: it is
//     how a process killed at 2 GB was triaged from a reported `245.3M`.
//
// So the peak is written to the state directory, which systemd creates before
// ExecStart and which outlives the process — the same directory and the same
// argument as selfHeal.ts's handover budget.

import { expect, test, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  previousPeak, peakPersistenceFailed, __resetMemoryWatch, __peakStateForTest,
} from './memoryWatch';

const SAVED = process.env.STATE_DIRECTORY;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wsf-peak-'));
  process.env.STATE_DIRECTORY = dir;
  __resetMemoryWatch();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (SAVED === undefined) delete process.env.STATE_DIRECTORY; else process.env.STATE_DIRECTORY = SAVED;
});

const GB = 1024 ** 3;

test('the state directory systemd hands the unit is where the record goes', () => {
  expect(__peakStateForTest.path()).toBe(`${dir}/cp-memory-peak.json`);
  // A colon-separated list is legal in StateDirectory=; the first entry is ours.
  process.env.STATE_DIRECTORY = `${dir}:/var/lib/other`;
  expect(__peakStateForTest.path()).toBe(`${dir}/cp-memory-peak.json`);
  // No StateDirectory at all — the shared path the blue-green unit already uses.
  delete process.env.STATE_DIRECTORY;
  expect(__peakStateForTest.path()).toBe('/var/lib/platinum/cp-memory-peak.json');
});

test('a peak written by a previous life is what the successor reports', async () => {
  // Exactly the measured excursion: 0.13 -> 0.97 -> 1.46 -> 1.98 GB, one second
  // apart, then the kill. Each new high is written from the FAST loop, so the
  // record ends at the last sample before the process died, not at the last
  // 30 s report.
  let t = 1_000_000;
  for (const gb of [0.13, 0.97, 1.46, 1.98]) {
    await __peakStateForTest.persist(Math.round(gb * GB), 2 * GB, t);
    t += 2_000;
  }
  // The kill. A brand-new process, with none of the predecessor's memory.
  __resetMemoryWatch();
  expect(previousPeak(), 'a fresh process knows nothing until it reads the file').toBeNull();
  await __peakStateForTest.load();
  const p = previousPeak();
  expect(p).not.toBeNull();
  expect(p!.peakBytes).toBe(Math.round(1.98 * GB));
  expect(p!.limitBytes).toBe(2 * GB);
  expect(p!.peakAt).toBe(new Date(1_006_000).toISOString());
});

test('a record this process wrote itself is not reported as a predecessor', async () => {
  await __peakStateForTest.persist(GB, 2 * GB, 1_000_000);
  // No reset, so this is the same life. Reporting our own peak as "the previous
  // instance reached" would be a lie of exactly the kind this exists to stop.
  await __peakStateForTest.load();
  expect(previousPeak()).toBeNull();
});

test('the write is throttled, so ordinary serving does not write every second', async () => {
  await __peakStateForTest.persist(GB, 2 * GB, 1_000_000);
  // A 1 MB wobble is not a new high worth a write, and neither is a second
  // sample inside the minimum interval.
  await __peakStateForTest.persist(GB + 1_000_000, 2 * GB, 1_010_000);
  await __peakStateForTest.persist(2 * GB, 2 * GB, 1_000_500);
  __resetMemoryWatch();
  await __peakStateForTest.load();
  expect(previousPeak()!.peakBytes).toBe(GB);
});

test('a corrupt or empty record reads as "not known", never as zero and never as a throw', async () => {
  for (const junk of ['', 'not json', '{}', '{"peakBytes":0}', '{"peakBytes":"big"}', '{"peakBytes":-1}']) {
    writeFileSync(join(dir, 'cp-memory-peak.json'), junk);
    __resetMemoryWatch();
    await __peakStateForTest.load();
    expect(previousPeak(), `junk record ${JSON.stringify(junk)}`).toBeNull();
  }
});

test('no record at all is "not known" — a first boot is not a peak of zero', async () => {
  await __peakStateForTest.load();
  expect(previousPeak()).toBeNull();
});

test('an unwritable state directory is reported, not fatal', async () => {
  // A control plane that refuses to boot because it could not write its own
  // postmortem file is strictly worse than the failure it was recording.
  // A path whose parent is a FILE: Bun.write creates missing directories, so a
  // merely-absent directory is not a failure — ENOTDIR is.
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'not a directory');
  process.env.STATE_DIRECTORY = join(blocker, 'under');
  expect(peakPersistenceFailed()).toBe(false);
  await __peakStateForTest.persist(GB, 2 * GB, 1_000_000);
  expect(peakPersistenceFailed(), 'the failure must be visible on /metrics').toBe(true);
});
