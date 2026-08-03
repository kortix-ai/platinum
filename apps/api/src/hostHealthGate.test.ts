// Fence for the host-saturation CONTAINMENT added after the 2026-07-21 archive
// storm. That day a host was disk-saturated (92%) + load-30 and could no longer
// boot guests, but the scheduler kept placing on it because the only refuse
// signal was cpu_used_pct (66.8% < 85%). These guardrails must never regress:
//   - the placement gate refuses on disk / load-per-core / cordon, not just cpu%
//   - the reconciler cordons a host that can't boot guests (slow boots) or is
//     disk-critical, via a metadata flag (NOT state='draining'), and self-heals.
import { test, expect } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostHealthGate, diskOverProvisionGate } from './scheduler';

const render = (frag: any) => new PgDialect().sqlToQuery(frag).sql;

test('scheduler hostHealthGate refuses on disk + load + cordon (not just cpu%)', () => {
  const s = render(hostHealthGate());
  expect(s).toContain('cpu_used_pct');   // pre-existing cpu refuse still there
  expect(s).toContain('diskUsage');       // disk hard-floor …
  expect(s).toContain('fsAvailBytes');    // … computed (1 - fsAvail/fsTotal)×100
  expect(s).toContain('fsTotalBytes');    // … NOT a usedPct field (that's vmDisk)
  expect(s).toContain('90');              // … at the 90% hard-floor (raw literal)
  expect(s).toContain("'load1'");         // load saturation …
  expect(s).toContain('cpu_total');       // … per-core (load1 / cpu_total)
  // This assertion used to read toContain('loadAvg1') — and THAT IS WHY THE BUG
  // SURVIVED. Nothing writes `loadAvg1`; api/hosts.ts writes `md.load1` from the
  // heartbeat's loadAvg1 FIELD, and /metrics + the admin panel both read
  // `load1`. So COALESCE(NULL, 0) made the predicate unconditionally true and
  // the gate never once refused a placement — while this test happily fenced the
  // wrong key in place. Verified on prod 2026-08-03: load1 populated on all
  // three hosts, loadAvg1 NULL on all three.
  expect(s).not.toContain('loadAvg1');
  expect(s).toContain('cordoned');        // reconciler cordon flag excluded
  // Fail-OPEN on the new signals: a missing metric COALESCEs to a passing value,
  // so a metadata gap can never refuse the whole fleet (0 <= 90, 0 <= load cap).
  expect(s).toContain('COALESCE');
});

// Fence for the OVER-PROVISION guard added after the 2026-07-21 prod host .121
// ENOSPC scare: 35 running boxes, each a thin-provisioned rootfs.ext4 able to
// grow to ~42.9 GB, summed far past the disk — pure thin-provision overcommit.
// hostHealthGate only refuses on disk ALREADY used > 90%; it CANNOT see the
// unwritten commitment, and disk_allocated_gb sums the tiny REQUESTED disk_gb,
// not the ext4 grow-to-fit ceiling. diskOverProvisionGate closes that gap.
test('scheduler diskOverProvisionGate caps committed rootfs vs real disk (fail-open)', () => {
  const s = render(diskOverProvisionGate());
  // Uses the host's REAL disk (fsTotalBytes), NOT the under-counting
  // disk_allocated_gb / disk_total_gb columns.
  expect(s).toContain('fsTotalBytes');
  expect(s).toContain('diskUsage');
  // Count-based worst-case projection: live sandboxes on the host + 1 (the box
  // we're about to place), each × the worst-case per-sandbox rootfs footprint.
  expect(s).toContain('count(*)');
  expect(s).toContain('s.host_id = "hosts".id');   // correlated to the candidate host
  expect(s).toContain('+ 1');                        // reserves room for the new box
  // The 40 GiB worst-case cap (binds as a param) and 0.85 safe fraction.
  expect(render(diskOverProvisionGate()).length).toBeGreaterThan(0);
  const params = new PgDialect().sqlToQuery(diskOverProvisionGate()).params;
  expect(params).toContain(40 * 1024 * 1024 * 1024);  // WORST_CASE_ROOTFS_BYTES
  expect(params).toContain(0.85);                     // DISK_OVERCOMMIT_SAFE_FRAC
  // Only counts sandboxes whose rootfs actually occupies host disk — mirrors
  // reconcileHostCapacity's live set (stopped/archived reclaim their ext4).
  expect(s).toContain("s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')");
  // FAIL-OPEN: a host that hasn't shipped fsTotalBytes (NULLIF → NULL RHS) must
  // pass, so a metadata gap can never refuse the whole fleet — COALESCE(..., true).
  expect(s).toContain('NULLIF');
  expect(s).toContain('COALESCE');
  expect(/COALESCE\([\s\S]*,\s*true\)/.test(s)).toBe(true);
});

test('scheduler wires the over-provision guard into NEW placement only, not resume', () => {
  const SRC = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');
  // Embedded in the candidate WHERE of the anywhere-placement query …
  const cand = SRC.slice(SRC.indexOf('async function tryAllocateOnAnyHost'), SRC.indexOf('export async function schedule('));
  expect(cand.includes('${diskOverProvisionGate()}')).toBe(true);
  // … but NOT in the pinned-host paths — resuming a sandbox that already lives on
  // a host must never be blocked by a fleet-level over-commit refuse.
  const onHost = SRC.slice(SRC.indexOf('export async function scheduleOnHost'), SRC.indexOf('export async function releaseCapacity'));
  expect(onHost.includes('diskOverProvisionGate')).toBe(false);   // scheduleOnHost + reserveCapacity
});

test('reconciler cordon: symptom-based, metadata-flag (not drain), self-healing', () => {
  const SRC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const i = SRC.indexOf('Host CORDON');
  expect(i, 'cordon step present in cycle()').toBeGreaterThan(-1);
  // Bound the slice to exactly the SYMPTOM-BASED cordon step. It ends where the
  // hardware-reset containment (§1.6b) begins — that step deliberately DOES
  // drain, and conflating the two is the whole point of this boundary.
  const hwReset = SRC.indexOf('1.6b) HARDWARE-RESET CONTAINMENT', i);
  const backup = SRC.indexOf('3.6) Continuous backup', i);
  const end = [hwReset, backup].filter((x) => x > i).sort((a, b) => a - b)[0] ?? i + 3800;
  const seg = SRC.slice(i, end);
  // slow-boot symptom: ≥2 sandboxes stuck starting/provisioning with no ip past 90s
  expect(seg).toContain("s.state IN ('starting','provisioning')");
  expect(seg).toContain('internal_ip IS NULL');
  expect(/stuck_boots >= 2 OR[\s\S]*disk_pct > 90/.test(seg)).toBe(true);
  // A SYMPTOM cordon is a metadata flag, NOT a drain: slow boots and disk
  // pressure mean the host is already struggling, and cold-migrating off it
  // would add MORE load to the thing that is failing. It also self-heals, so
  // draining would thrash.
  //
  // The hardware-reset cordon (§1.6b) is the deliberate exception and lives
  // outside this slice: a host throwing uncorrected CPU cache errors is not
  // busy, it is dying — evacuating its stopped sandboxes is the entire point,
  // and that cordon is sticky rather than self-healing.
  expect(seg).toContain("'cordoned', 'true'");
  expect(seg.includes("SET state = 'draining'")).toBe(false);
  // hysteresis: only uncordon well under the threshold so it can't flap
  expect(/disk_pct < 82/.test(seg)).toBe(true);
  expect(seg).toContain("'slow_boot_cordon'");
  expect(seg).toContain("'host_uncordoned'");
});

// The gate reads a metadata key that something else has to WRITE. Nothing in the
// type system connects those two, which is exactly how they drifted for months.
// Pin the contract: whatever key the gate reads must be the key the heartbeat
// handler writes.
test('the load key the gate reads is the key the heartbeat writes', () => {
  const gate = render(hostHealthGate());
  const hostsSrc = readFileSync(join(import.meta.dir, 'api', 'hosts.ts'), 'utf8');
  const readKey = gate.match(/metadata->>'([a-zA-Z0-9_]*load[a-zA-Z0-9_]*)'/i)?.[1];
  expect(readKey).toBeTruthy();
  // The writer assigns `md.<key> = ...` in the heartbeat handler.
  expect(hostsSrc).toContain(`md.${readKey}`);
});

// The counterpart to the assertion above: hardware-reset containment MUST drain,
// and must NOT be self-healing. Pinned because the two cordons look alike and a
// well-meaning cleanup could collapse them into one.
test('hardware-reset containment drains, and its cordon is sticky', () => {
  const SRC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const i = SRC.indexOf('1.6b) HARDWARE-RESET CONTAINMENT');
  expect(i, 'hardware-reset containment present in cycle()').toBeGreaterThan(-1);
  const seg = SRC.slice(i, i + 6000);
  expect(seg).toContain('phantom_reaped');            // the crash signature
  expect(seg).toContain("SET state = 'draining'");    // …does evacuate
  expect(seg).toContain('healthy_peers');             // …but never to nowhere
  expect(seg).toContain("'host_reset'");
  // Sticky: the un-cordon sweep must refuse to clear it, like cgroup_isolation.
  const uncordon = SRC.slice(SRC.indexOf('const uncordoned'), SRC.indexOf('const uncordoned') + 2000);
  expect(uncordon).toContain("<> 'host_reset'");
});
