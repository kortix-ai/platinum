// Fence for the cgroup-isolation report + cordon path.
//
// The host-agent silently falls back to a bare exec when systemd-run is absent
// or pt-vms.slice is not loaded: CH then runs with no MemoryMax/CPUQuota and
// inherits system.slice/platinum-host-agent.service, so a guest OOM can take
// the agent with it. The heartbeat now carries that state and the CP decides.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cgroupIsolationCordon } from './cgroupIsolation';

const HEALTHY  = { vmSlice: true,  buildSlice: true,  reason: '' };
const DEGRADED = { vmSlice: false, buildSlice: false, reason: 'pt-vms.slice not loaded', uncappedVMs: 3 };

test('cgroupIsolation is optional on the heartbeat body and shape-checked when present', async () => {
  // The schema is module-private; drive it through the exported route's zod by
  // re-parsing the same declaration from source is brittle, so assert the two
  // properties that matter via the pure decision fn plus a source pin.
  const SRC = readFileSync(join(import.meta.dir, 'hosts.ts'), 'utf8');
  const body = SRC.slice(SRC.indexOf('const HeartbeatBody'), SRC.indexOf('const CompleteBody'));
  expect(body).toContain('cgroupIsolation: z.object(');
  expect(body).toContain('vmSlice:      z.boolean()');
  expect(body).toContain('uncappedVMs:  z.number().int().nonnegative().optional()');
  // Optional => an older agent that sends nothing still passes validation.
  expect(/cgroupIsolation: z\.object\(\{[\s\S]*?\}\)\.optional\(\)/.test(body)).toBe(true);
  // …and the metadata write must be reached on a tick where this is the ONLY
  // field present, or the signal is silently dropped.
  //
  // Pinned WITHOUT the trailing `) {`: that made the assertion mean "and is the
  // last term in the disjunction", which is not the property being protected
  // and which every later field added to that guard breaks. (2026-08-14, the
  // CH-identity field.) What matters is that the term is there at all.
  expect(SRC).toContain('|| body.cgroupIsolation !== undefined');
});

test('undefined report is UNKNOWN, never degraded', () => {
  expect(cgroupIsolationCordon({}, undefined, true)).toEqual({ patch: {}, strip: [], event: null });
});

test('degraded is recorded but not enforced unless PT_REQUIRE_CGROUP_ISOLATION', () => {
  expect(cgroupIsolationCordon({}, DEGRADED, false)).toEqual({ patch: {}, strip: [], event: null });
});

test('degraded + required cordons the host', () => {
  const now = new Date('2026-07-22T10:00:00.000Z');
  const d = cgroupIsolationCordon({}, DEGRADED, true, now);
  expect(d.event).toBe('cordon');
  expect(d.patch).toEqual({
    cordoned: 'true',
    cordonReason: 'cgroup_isolation',
    cordonedAt: now.toISOString(),
  });
  expect(d.strip).toEqual([]);
});

test('still degraded while already cordoned by us is an idempotent no-op (no duplicate event)', () => {
  const md = { cordoned: 'true', cordonReason: 'cgroup_isolation', cordonedAt: 'x' };
  expect(cgroupIsolationCordon(md, DEGRADED, true)).toEqual({ patch: {}, strip: [], event: null });
});

test('never steals another subsystem cordon', () => {
  const md = { cordoned: 'true', cordonReason: 'disk_pressure_cordon', cordonedAt: 'x' };
  // degraded: do not overwrite the other reason
  expect(cgroupIsolationCordon(md, DEGRADED, true)).toEqual({ patch: {}, strip: [], event: null });
  // healthy: do not CLEAR the other subsystem's cordon either
  expect(cgroupIsolationCordon(md, HEALTHY, true)).toEqual({ patch: {}, strip: [], event: null });
});

test('healthy heartbeat clears our own cordon', () => {
  const md = { cordoned: 'true', cordonReason: 'cgroup_isolation', cordonedAt: 'x' };
  const d = cgroupIsolationCordon(md, HEALTHY, true);
  expect(d.event).toBe('uncordon');
  expect(d.strip).toEqual(['cordoned', 'cordonReason', 'cordonedAt']);
  // Uncordon does not need the env flag: turning enforcement off must not strand
  // a host that we cordoned earlier.
  expect(cgroupIsolationCordon(md, HEALTHY, false).event).toBe('uncordon');
});

test('applying the decision preserves unrelated metadata siblings', () => {
  const md: any = { cpu_used_pct: 42.5, s3Configured: true, cordoned: 'true', cordonReason: 'cgroup_isolation' };
  const d = cgroupIsolationCordon(md, HEALTHY, true);
  for (const [k, v] of Object.entries(d.patch)) md[k] = v;
  for (const k of d.strip) delete md[k];
  expect(md).toEqual({ cpu_used_pct: 42.5, s3Configured: true });
});

test('reconciler auto-uncordon must not clear a cgroup-isolation cordon', () => {
  const SRC = readFileSync(join(import.meta.dir, '..', 'reconciler.ts'), 'utf8');
  const i = SRC.indexOf('const uncordoned = await db.execute');
  expect(i).toBeGreaterThan(-1);
  // Slice to the END of the statement rather than a fixed byte window. The
  // block grows as each exemption is documented (a 'probation' exclusion landed
  // 2026-08-05), and a fixed window quietly starts asserting against a
  // TRUNCATED query — reporting a regression in predicates that are still
  // there, just past the cutoff.
  const end = SRC.indexOf('`);', i);
  expect(end).toBeGreaterThan(i);
  const seg = SRC.slice(i, end);
  // The guard: disk/boot health says nothing about whether pt-vms.slice is loaded.
  expect(seg).toContain("COALESCE(h.metadata->>'cordonReason', '') <> 'cgroup_isolation'");
  // Probation is exempt for a related reason: this step clears on the ABSENCE
  // of failed_start events, but a cordoned host is handed no work, so absence
  // is guaranteed and proves nothing. Only a real boot lifts probation.
  expect(seg).toContain("COALESCE(h.metadata->>'cordonReason', '') <> 'probation'");
  // …and the health predicates it replaces are untouched.
  expect(seg).toContain('health.stuck_boots = 0');
  expect(seg).toContain('health.disk_pct < 82');
  expect(seg).toContain('health.recent_fails = 0');
});

test('the degraded event kind is outside the reconciler auto-drain allow-list', () => {
  const EV = readFileSync(join(import.meta.dir, '..', 'hostEvents.ts'), 'utf8');
  expect(EV).toContain("'cgroup_isolation_degraded'");
  const REC = readFileSync(join(import.meta.dir, '..', 'reconciler.ts'), 'utf8');
  // Auto-drain cold-migrates live VMs; an isolation regression must never trigger it.
  const drain = REC.slice(REC.indexOf("'self_test_fail'"), REC.indexOf("'self_test_fail'") + 400);
  expect(drain.includes('cgroup_isolation_degraded')).toBe(false);
});
