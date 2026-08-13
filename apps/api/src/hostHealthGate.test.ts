// Fence for the host-saturation CONTAINMENT added after the 2026-07-21 archive
// storm. That day a host was disk-saturated (92%) + load-30 and could no longer
// boot guests, but the scheduler kept placing on it because the only refuse
// signal was cpu_used_pct (66.8% < 85%). These guardrails must never regress:
//   - the placement gate refuses on disk / load-per-core / cordon, not just cpu%
//   - the reconciler cordons a host where boots are not finishing, or that is
//     disk-critical, via a metadata flag (NOT state='draining'), and self-heals.
//     ("can't boot guests" was retired from that alert on 2026-08-13 — it named
//     a cause the CP has no signal for; see the message tests below.)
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
//
// NOTE (2026-08-05): these assertions read the RENDERED SQL, so they must be
// updated in the same commit as the formula. They were not when the gate moved
// from count(*) × 40 GiB to summed per-sandbox ceilings, and the branch shipped
// red. The behavioral counterpart in scheduler.placement.int.test.ts now executes
// the real fragment instead of a hand-copy, so the SEMANTICS are pinned there.
test('scheduler diskOverProvisionGate caps committed rootfs vs real disk (fail-open)', () => {
  const s = render(diskOverProvisionGate());
  // Uses the host's REAL disk (fsTotalBytes), NOT the under-counting
  // disk_allocated_gb / disk_total_gb columns.
  expect(s).toContain('fsTotalBytes');
  expect(s).toContain('diskUsage');
  // Per-sandbox ceilings SUMMED — NOT count(*) × a flat worst case. The old form
  // charged every box the pessimistic 40 GiB and refused hosts with real headroom;
  // the ceiling a rootfs.ext4 can actually reach is its template's built size or
  // its requested disk_gb, whichever is larger.
  expect(s).toContain('SUM(GREATEST(');
  expect(s).toContain('t.total_size_bytes');                          // template ceiling …
  expect(s).toContain('s.disk_gb::bigint * 1073741824');               // … vs requested disk
  expect(s).toContain('LEFT JOIN "templates" t ON t.id = s.template_id');
  expect(s).toContain('s.host_id = "hosts".id');   // correlated to the candidate host
  // The 40 GiB worst case binds TWICE and both uses are load-bearing:
  //   1. COALESCE(t.total_size_bytes, 40 GiB) — a template with no recorded size
  //      is charged the worst case. GREATEST IGNORES NULLs, so without this
  //      COALESCE a legacy row would silently cost only its disk_gb.
  //   2. + 40 GiB — reserves room for the box we're about to place, which has no
  //      row on the host yet.
  const params = new PgDialect().sqlToQuery(diskOverProvisionGate()).params;
  expect(params.filter((p) => p === 40 * 1024 * 1024 * 1024)).toHaveLength(2);
  expect(params).toContain(0.85);                     // DISK_OVERCOMMIT_SAFE_FRAC
  // SUM over zero rows is NULL — an empty host must project 0, not NULL.
  expect(/SUM\([\s\S]*\)\), 0\)/.test(s)).toBe(true);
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
  // Match the CALL, not its exact argument text — asserting the literal
  // `diskOverProvisionGate()` is how this test broke when the incoming box
  // started being sized instead of charged a flat constant.
  expect(/\$\{diskOverProvisionGate\(/.test(cand)).toBe(true);
  // The box being placed must be sized, not charged a fixed worst case: create
  // accepts disk_gb up to 100, so a flat 40 GiB would let a host with 50 GiB of
  // headroom admit a 100 GiB rootfs.
  expect(cand.includes('incomingRootfsCeiling(req.diskGb)')).toBe(true);
  // … but NOT in the pinned-host paths — resuming a sandbox that already lives on
  // a host must never be blocked by a fleet-level over-commit refuse.
  const onHost = SRC.slice(SRC.indexOf('export async function scheduleOnHost'), SRC.indexOf('export async function releaseCapacity'));
  expect(onHost.includes('diskOverProvisionGate')).toBe(false);   // scheduleOnHost + reserveCapacity
});

test('reconciler cordon: symptom-based, metadata-flag (not drain), self-healing', () => {
  const SRC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const i = SRC.indexOf('§3.9 Host CORDON');
  expect(i, 'cordon step present').toBeGreaterThan(-1);
  // Bound the slice to exactly the SYMPTOM-BASED cordon step, which is now its
  // own exported function ending where cycle() begins. The hardware-reset
  // containment (§1.6b) stays outside it — that step deliberately DOES drain,
  // and conflating the two is the whole point of this boundary.
  const end = SRC.indexOf('async function cycle(', i);
  expect(end, 'cordon step precedes cycle()').toBeGreaterThan(i);
  // Comments are prose, not behaviour: a claim in a WHY block must never be
  // able to satisfy a source guard. This step's comments quote its own SQL.
  const seg = SRC.slice(i, end).split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  // slow-boot symptom: ≥2 sandboxes stuck starting/provisioning with no ip past 90s
  expect(seg).toContain("s.state IN ('starting','provisioning')");
  expect(seg).toContain('internal_ip IS NULL');
  // Both limbs still cordon…
  expect(seg).toContain('verdict.slow_boot OR verdict.disk_pct > 90');
  // …but the slow-boot limb may no longer fire on queue depth alone. It is
  // spawn QUEUE DEPTH, which the host's own gates manufacture, so on prod it
  // cordoned hosts that had just completed 11/14/18 boots and — being
  // fleet-correlated — took all three hosts out of placement on 2026-08-13.
  // "Can't boot guests" now requires the host to be completing NO boots, and a
  // placeable peer must remain or the cordon is refused.
  expect(/stuck_boots >= 2 AND boot_progress = 0 AND healthy_peers >= 1/.test(seg)).toBe(true);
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

// The FIRING CONDITION, pinned separately from the wording so that changing what
// the alert SAYS can never quietly change when it fires. 2026-08-13 rewrote the
// message; these are the terms it must not have touched.
test('reconciler cordon: the slow-boot firing condition is unchanged', () => {
  const SRC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const i = SRC.indexOf('§3.9 Host CORDON');
  const seg = SRC.slice(i, SRC.indexOf('async function cycle(', i))
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  // Anchored to the CLAUSE, not the literal: `INTERVAL '90 seconds'` also
  // appears in the peer-liveness check, so a bare toContain() passes happily
  // while the boot deadline moves. (It did — caught by mutation, not by luck.)
  expect(seg).toContain("s.created_at) < NOW() - INTERVAL '90 seconds'");   // wedged-boot deadline
  expect(seg).toContain("hc.finished_at > NOW() - INTERVAL '10 minutes'");  // boot-progress window
  expect(/stuck_boots >= 2 AND boot_progress = 0 AND healthy_peers >= 1/.test(seg)).toBe(true);
  // I/O pressure is REPORTED by this step, never a term in the verdict. It is
  // absent on any host-agent that hasn't rolled, so a gate keyed on it would
  // decide by rollout order — and a storm pressures every host at once, which
  // is the fleet-wide trip the peer guard exists to prevent.
  const verdict = seg.slice(seg.indexOf('), verdict AS ('), seg.indexOf('RETURNING'));
  expect(verdict).not.toContain('io_pressure');
});

// The message may not assert a cause the query did not measure. On 2026-08-13
// prod ams-1 was paged as "can't boot guests" while booting a test guest in
// 897 ms; all four "wedged" boots later finished 'done'. The CP has no boot-
// capability signal at all — 897 ms boots and 12-minute reflink clones are
// identical to every number in this step.
test('reconciler cordon: the message states measurements, not a diagnosis', () => {
  const SRC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const i = SRC.indexOf('§3.9 Host CORDON');
  // Comments are prose and may quote the retired claim to explain it; only the
  // code that BUILDS the message is fenced here.
  const seg = SRC.slice(i, SRC.indexOf('async function cycle(', i))
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  for (const claim of [/can'?t boot/i, /cannot boot/i, /unable to boot/i]) {
    expect(seg).not.toMatch(claim);
  }
  expect(seg).toContain('sandboxes wedged in starting/provisioning >90s');
  expect(seg).toContain('0 boots completed here in 10 min');
  // Unknown must read as unknown. COALESCE-to-zero here would print "0%" for a
  // host that never reported, which is the innocent-looking value.
  expect(seg).toContain('host I/O pressure not reported by this agent');
});

// The 2026-08-13 fix added a metric, and this repo has already lost one to a
// name mismatch (md.load1 vs metadata->>'loadAvg1' — the scheduler's load gate
// never fired, for months). Pin all three hops of the new one: the host-agent
// sends it, the CP's schema accepts it, the cordon reads what the CP wrote.
test('io pressure: host-agent wire name → heartbeat schema → the key the cordon reads', () => {
  const REPO = join(import.meta.dir, '../../..');
  const AGENT = readFileSync(join(REPO, 'hosts/host-agent/cmd/host-agent/main.go'), 'utf8');
  const HOSTS = readFileSync(join(import.meta.dir, 'api', 'hosts.ts'), 'utf8');
  const RECON = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  // 1. the agent publishes it on the heartbeat body …
  expect(AGENT).toContain('body["ioPressurePct"]');
  // 2. … under a name the heartbeat schema accepts (an unknown key is not
  //    merely ignored: HeartbeatBody.parse throws and the whole beat is lost) …
  expect(HOSTS).toContain('ioPressurePct: z.number()');
  // 3. … the metadata write is REACHED on a beat carrying only this field. The
  //    whole md write sits behind one "did anything interesting arrive" guard,
  //    and the first beat after an agent restart carries no cpuUsedPct at all
  //    (readCPUUsedAndStealPct primes on its first call), so a metric left out
  //    of that guard is dropped exactly when the host has just come back.
  const guard = HOSTS.split('\n').find((l) => l.includes('body.cpuUsedPct !== undefined ||'));
  expect(guard).toBeTruthy();
  expect(guard).toContain('body.ioPressurePct !== undefined');
  // 4. … and is stored under the key the cordon actually reads back.
  const writeKey = HOSTS.match(/md\.(\w*io_pressure\w*)\s*=/)?.[1];
  expect(writeKey).toBeTruthy();
  expect(RECON).toContain(`h.metadata->>'${writeKey}'`);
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
