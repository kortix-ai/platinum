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
import { cfgNumber, effectiveConfig, K } from './config';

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

// The MEASURED RAM backstop. RAM was the only resource with an accounting
// ceiling (ram_alloc_ratio) and nothing watching the real number — CPU has the
// pair (cpu_alloc_ratio + host_cpu_refuse_pct) and disk has the pair
// (disk_allocated_gb + the 90% fsAvail floor). That asymmetry is why the RAM
// ratio could never be raised: past the ratio there was no observation at all.
test('hostHealthGate refuses on MEASURED memory, fail-open on the un-rolled fleet', () => {
  const s = render(hostHealthGate());
  expect(s).toContain("metadata->>'mem_used_pct'");
  // FAIL-OPEN at 0 — NOT fail-closed at 100 like cpu_used_pct. The CP ships
  // before the hosts roll, so on day one EVERY host omits this key; a
  // fail-closed COALESCE would refuse the entire fleet on deploy. This exact
  // literal is the whole safety property, so assert the rendered form.
  expect(s).toContain("COALESCE((metadata->>'mem_used_pct')::float, 0)");
  expect(s).not.toContain("COALESCE((metadata->>'mem_used_pct')::float, 100)");
  // Operator-tunable like the cpu twin (bound param, not a literal) so the
  // threshold moves via admin config with no redeploy.
  const params = new PgDialect().sqlToQuery(hostHealthGate()).params;
  expect(params).toContain(cfgNumber(K.RAM_REFUSE_PCT));
  expect(cfgNumber(K.RAM_REFUSE_PCT)).toBe(90);
  const def = effectiveConfig().find((d) => d.key === K.RAM_REFUSE_PCT)!;
  expect([def.min, def.max]).toEqual([1, 100]);   // same bounds as the cpu twin
});

// THE COUPLING. ram_alloc_ratio may exceed 1.0 — i.e. SELL MORE GUEST RAM THAN
// THE HOST HAS — only while something measures real memory and refuses
// placement on it. Measured on prod 2026-08-13/14: a cold-booted guest is 16.7%
// resident (35,821 MB of 215,040 MB declared, 76 guests) but a RESTORED one is
// 100.1% (32,800 MB of 32,768 MB, 7 guests), so overcommit is only ever backed
// by the current cold/restore mix — a property no accounting ceiling can see and
// only the measured gate can observe. Delete the gate and the ratio must go back
// to a pure reserve in the same commit; that is what this test enforces.
test('ram_alloc_ratio can express overcommit, and only while the measured gate exists', () => {
  const def = effectiveConfig().find((d) => d.key === K.RAM_ALLOC_RATIO)!;
  expect(def.max).toBe(1.5);            // > 1.0 ⇒ overcommittable
  expect(def.min).toBe(0.5);
  // The BOUND moved, the fleet did not: raising the ceiling must never be a
  // silent capacity change. 0.8 stays until an operator ramps it deliberately.
  expect(def.default).toBe(0.8);
  expect(cfgNumber(K.RAM_ALLOC_RATIO)).toBe(0.8);
  if ((def.max ?? 0) > 1.0) {
    const s = render(hostHealthGate());
    expect(s, 'overcommit without a measured RAM refuse is unshippable').toContain("metadata->>'mem_used_pct'");
    // …and on the shared knob, not a frozen literal: an operator who ramps the
    // ratio must be able to tighten the refuse in the same admin panel.
    const params = new PgDialect().sqlToQuery(hostHealthGate()).params;
    expect(params).toContain(cfgNumber(K.RAM_REFUSE_PCT));
  }
});

// The measured RAM refuse is deliberately NOT on the pinned-host paths, and that
// is a decision rather than an oversight: scheduleOnHost and reserveCapacity
// back /start, /resize, /clone and /fork of a box that ALREADY lives on the
// host, and /start has no migrate fallback — refusing there turns host memory
// pressure into a 503 on an existing customer sandbox. Same call ram_alloc_ratio
// already made (see the "Raw ceiling on purpose" comments). Fenced here so a
// later "consistency" cleanup has to argue with it first.
test('the measured RAM refuse gates NEW placement only, never the pinned-host paths', () => {
  const SRC = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');
  const code = SRC.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  // Two USES, and only two. hostHealthGate is the DECISION — every consumer
  // inherits it from there (candidate WHERE, /status), so there is no second
  // copy of the decision to drift. placementExclusions is the REPORT: it
  // classifies which predicate a ready host failed so a refusal can say why,
  // and it has to name the same thresholds to do that. Drift there mis-labels
  // an exclusion; it can never mis-place a sandbox, which is the thing this
  // test exists to prevent.
  //
  // A third, narrow use (2026-10-15): reserveCapacity lets a RESIDENT /start use
  // the overcommit headroom new placement gets, and that headroom is only safe
  // under the measured guard. It must stay an OR alternative AFTER the raw line,
  // so below the raw line a resident start is never measured-refused.
  const uses = code.match(/\$\{hostRamRefusePct\(\)\}/g) ?? [];
  expect(uses.length).toBe(3);
  // Bounded by the next export: the old end marker was a // comment, which the
  // filter above strips, so the slice silently ran to the end of the file.
  const repStart = code.indexOf('export async function placementExclusions');
  const report = code.slice(repStart, code.indexOf('\nexport ', repStart + 1));
  expect((report.match(/\$\{hostRamRefusePct\(\)\}/g) ?? []).length).toBe(1);
  const gate = code.slice(code.indexOf('export const hostHealthGate'), code.indexOf('const WORST_CASE_ROOTFS_BYTES'));
  expect(gate).toContain('hostRamRefusePct()');
  // …no hand-inlined copy on scheduleOnHost, the way cpu% has one…
  const onHost = code.slice(code.indexOf('export async function scheduleOnHost'), code.indexOf('export type CapacityReservation'));
  expect(onHost.includes('mem_used_pct')).toBe(false);
  expect(onHost.includes('hostCpuRefusePct()')).toBe(true);      // the cpu twin IS there — proves the slice is real
  // …and on reserveCapacity only inside the overcommit extension, behind the raw line
  // (for resident starts and, since 2026-10-17, clone/fork placement alike).
  const reserve = code.slice(code.indexOf('export function capacityReservationSQL'), code.indexOf('export async function reserveCapacity'));
  // Both the ordinary reservation and atomic START use this exact gate.
  const wrapper = code.slice(code.indexOf('export async function reserveCapacity'), code.indexOf('export async function releaseCapacity'));
  expect(wrapper).toContain('dbOrTx.execute(capacityReservationSQL(hostId, req))');
  const policy = readFileSync(join(import.meta.dir, 'hostCommandPolicy.ts'), 'utf8');
  expect(policy).toContain('capacityReservationSQL(');
  expect(reserve).toMatch(/\(ram_total_mb - ram_allocated_mb\) >= \$\{req\.ramMb\}\s*\n\s*OR \(\(ram_total_mb \* \$\{ramAllocRatioSql\(\)\} - ram_allocated_mb\) >= \$\{req\.ramMb\}\s*\n\s*AND COALESCE\(\(metadata->>'mem_used_pct'\)::float, 100\) < \$\{hostRamRefusePct\(\)\}\)\)/);
  expect((reserve.match(/\$\{hostRamRefusePct\(\)\}/g) ?? []).length).toBe(1);
  // residentStartFits is that same rule as a pure function, for /resume's
  // "can the source take its own box back" decision. Same shape: the raw line
  // first, the measured guard only on the overcommit alternative.
  const fits = code.slice(code.indexOf('export function residentStartFits'), code.indexOf('\nexport ', code.indexOf('export function residentStartFits') + 1));
  expect(fits).toMatch(/h\.ramTotalMb - h\.ramAllocatedMb >= box\.ramMb\s*\n\s*\|\| \(h\.ramTotalMb \* ramAllocRatioFor\(h\.pool, h\.gpuTotal\) - h\.ramAllocatedMb >= box\.ramMb && memUsedPct < hostRamRefusePct\(\)\)/);
});

// Same contract as the load1 test below, for the memory key. This is the bug
// class that let the load gate sit inert for months: a predicate reading a key
// no writer sets is unconditionally true and looks perfectly healthy.
test('the memory key the gate reads is the key the heartbeat writes', () => {
  const readKey = render(hostHealthGate()).match(/metadata->>'([a-zA-Z0-9_]*mem[a-zA-Z0-9_]*)'/i)?.[1];
  expect(readKey).toBeTruthy();
  const hostsSrc = readFileSync(join(import.meta.dir, 'api', 'hosts.ts'), 'utf8');
  const code = hostsSrc.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  expect(code).toContain(`md.${readKey}`);
  // …and the heartbeat must actually ACCEPT the field: a Zod schema that drops
  // memUsedPct would leave the assignment above permanently unreachable.
  expect(code).toContain('memUsedPct: z.number()');
  expect(code).toContain('body.memUsedPct !== undefined ||');   // the metadata-branch presence gate
});

// THE ROLLBACK TRAP. hostMemMetric.int.test.ts proves this end-to-end against a
// real heartbeat and a real DB, and that is the test that matters — but it SKIPS
// when no Postgres is reachable, which is every laptop. This is the always-on
// backstop for the one line it cannot afford to lose.
//
// Every other assignment in that metadata block only ever writes, so a metric
// that STOPS being reported keeps its last value forever. Freshness does not
// catch it: a rolled-BACK agent still sends cpuUsedPct, so the branch is still
// entered and last_heartbeat still refreshes. A host that spiked to 92% and was
// then rolled back would be refused by the gate permanently, with a green
// dashboard and no code path able to clear it.
test('a mem_used_pct that stops being reported is DELETED, not frozen', () => {
  const hostsSrc = readFileSync(join(import.meta.dir, 'api', 'hosts.ts'), 'utf8');
  const lines = hostsSrc.split('\n').filter((l) => !l.trim().startsWith('//'));
  const i = lines.findIndex((l) => l.includes('md.mem_used_pct ='));
  expect(i, 'the heartbeat must still write mem_used_pct').toBeGreaterThan(-1);
  // Exact adjacency, not "a delete appears somewhere in the file": the clear has
  // to be the else of THIS assignment, or a beat without the field silently
  // leaves the stale value in place.
  expect(lines[i + 1].trim()).toBe('else delete md.mem_used_pct;');
  // The precedent, five lines above, that makes this the house pattern rather
  // than a one-off: cgroupIsolationCordon already strips keys it stopped owning.
  expect(hostsSrc).toContain('for (const k of cgDecision.strip) delete md[k]');
});

// DELTA PINNED, NOT CLOSED. The replica-aware cross-host resume target picker in
// api/sandboxes.ts hand-rolls its health predicates instead of embedding
// hostHealthGate(), and it has never checked disk / load / cordon. That gap
// pre-dates this branch. What could NOT ship is a memory refuse the resume path
// routes straight around — it picks a DIFFERENT host, so it is new placement by
// any honest reading — so the memory clause was added there and the remaining
// three omissions are pinned here. Any change to that set trips this test and
// has to be argued for in writing.
test('the replica resume picker carries the memory refuse and no silent extras', () => {
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  const code = src.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('--')).join('\n');
  const i = code.indexOf('FROM sandbox_replicas r');
  expect(i, 'the replica picker must still exist').toBeGreaterThan(-1);
  const q = code.slice(i, code.indexOf('LIMIT 1', i));
  // Present: the measured memory refuse, on the SHARED knob (not a literal 90,
  // which would ignore an operator retune), and FAIL-OPEN — fail-closed here
  // would make every replica ineligible until the whole fleet rolls, silently
  // disabling replica-aware resume in favour of the ~190 s cold-fetch path.
  expect(q).toContain('hostRamRefusePct()');
  expect(q).toContain("COALESCE((h.metadata->>'mem_used_pct')::float, 0)");
  expect(q).not.toContain("COALESCE((h.metadata->>'mem_used_pct')::float, 100)");
  // Knowingly ABSENT. Adding any of these changes which hosts a cross-host
  // resume accepts — a real improvement, but a separate change with its own
  // blast radius. Deleting this expectation is how you declare you have made it.
  for (const omitted of ['fsAvailBytes', 'load1', 'cordoned']) {
    expect(q, `${omitted} is a KNOWN omission — update this pin if you close it`).not.toContain(omitted);
  }
});

// A refusal nobody can explain is an outage report. The first time this gate
// fires, the operator sees a host that takes no work, with a fresh heartbeat and
// (before this) no memory number anywhere outside the hosts row. Both read
// surfaces must carry it, and the ADMIN one must carry the live threshold too —
// a hardcoded 90 in the UI goes wrong the moment the knob is retuned.
test('mem_used_pct reaches /metrics and the admin capacity panel', () => {
  const server = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
  expect(server).toContain("(metadata->>'mem_used_pct')::float, -1");   // -1 = unreported, NOT 0
  expect(server).toContain('aec_host_mem_used_pct');
  expect(server).toContain('...memLines,');                            // actually emitted

  const admin = readFileSync(join(import.meta.dir, 'api', 'admin.ts'), 'utf8');
  expect(admin).toContain("(h.metadata->>'mem_used_pct')::float AS mem_used_pct");
  expect(admin).toContain('mem_used_pct_max');
  expect(admin).toContain('mem_refuse_pct: cfgNumber(K.RAM_REFUSE_PCT)');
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
  const start = SRC.indexOf('function allocationStatement(');
  expect(start).toBeGreaterThanOrEqual(0);
  const cand = SRC.slice(start, SRC.indexOf('/** The on-disk template dir', start));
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
  // The sweep is an allow-list of the reasons it set itself (#1579): host_reset
  // must never be on it.
  // To the END of the statement, not a fixed window: the allow-list sits past 2000 chars.
  const u0 = SRC.indexOf('const uncordoned');
  const uncordon = SRC.slice(u0, SRC.indexOf('`);', u0));
  const allow = uncordon.match(/COALESCE\(h\.metadata->>'cordonReason', ''\) IN \(([^)]*)\)/)?.[1];
  expect(allow, 'auto-uncordon allow-list present').toBeTruthy();
  expect(allow).not.toContain("'host_reset'");
});

// THE VM SLICE LINE (2026-10-17). The host line above measures the HOST, which also
// carries the 8 GiB hugetlb reservation, host services and kernel memory, so on a
// 386 GB prod host it refuses only at ~327 GB of guest RAM, while pt-vms.slice's
// MemoryHigh (309 GB) throttles every tenant from ~85% host used. The CP was
// therefore able to admit new RAM into a host whose tenants were already stalled
// (giga load.memory_pressure; research_notes/autoeng-loop/giga-findings.md).
test('hostHealthGate also refuses on the VM slice against its own MemoryHigh, fail-open', () => {
  const s = render(hostHealthGate());
  expect(s).toContain("COALESCE((metadata->>'vm_slice_mem_pct')::float, 0)");
  // fail-OPEN: an agent that predates the metric (or a slice without MemoryHigh) omits it
  expect(s).not.toContain("COALESCE((metadata->>'vm_slice_mem_pct')::float, 100)");
  const params = new PgDialect().sqlToQuery(hostHealthGate()).params;
  expect(params).toContain(cfgNumber(K.VM_SLICE_REFUSE_PCT));
  expect(cfgNumber(K.VM_SLICE_REFUSE_PCT)).toBe(95);
  const def = effectiveConfig().find((d) => d.key === K.VM_SLICE_REFUSE_PCT)!;
  // the reading may pass 100 (the slice over MemoryHigh), so the knob may too
  expect([def.min, def.max]).toEqual([1, 1000]);
});

test('the slice key the gate reads is the key the heartbeat writes, and is DELETED when not reported', () => {
  const hostsSrc = readFileSync(join(import.meta.dir, 'api', 'hosts.ts'), 'utf8');
  const lines = hostsSrc.split('\n').filter((l) => !l.trim().startsWith('//'));
  const code = lines.join('\n');
  expect(code).toContain('vmSliceMemPct: z.number().min(0).max(1000)');
  expect(code).toContain('body.vmSliceMemPct !== undefined ||');   // the metadata-branch presence gate
  const i = lines.findIndex((l) => l.includes('md.vm_slice_mem_pct ='));
  expect(i, 'the heartbeat must write vm_slice_mem_pct').toBeGreaterThan(-1);
  // the rollback trap again: a value a rolled-back agent stopped sending must not refuse forever
  expect(lines[i + 1].trim()).toBe('else delete md.vm_slice_mem_pct;');
});

test('the slice refuse gates NEW placement only, like the host one', () => {
  const SRC = readFileSync(join(import.meta.dir, 'scheduler.ts'), 'utf8');
  const code = SRC.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  // the decision (hostHealthGate) and the report (placementExclusions): nothing else
  expect((code.match(/\$\{vmSliceRefusePct\(\)\}/g) ?? []).length).toBe(2);
  const gate = code.slice(code.indexOf('export const hostHealthGate'), code.indexOf('const WORST_CASE_ROOTFS_BYTES'));
  expect(gate).toContain('vmSliceRefusePct()');
  const repStart = code.indexOf('export async function placementExclusions');
  const report = code.slice(repStart, code.indexOf('\nexport ', repStart + 1));
  expect(report).toContain("THEN 'vm_slice_memory_high'");
  // a box that already lives on the host must still start: /start has no migrate fallback
  for (const [from, to] of [['export async function scheduleOnHost', 'export async function reserveCapacity'],
                            ['export async function reserveCapacity', 'export async function releaseCapacity']]) {
    expect(code.slice(code.indexOf(from), code.indexOf(to)).includes('vm_slice_mem_pct')).toBe(false);
  }
});
