// Memory ACCOUNTING-DOMAIN contract for /v1/sandboxes/:id/metrics (issue #335).
//
// /metrics published `mem_used_mb` and `mem_total_mb` as sibling fields, which
// reads as "used out of total". They are not from the same domain:
//
//   mem_total_mb  = sandboxes.ram_mb                       — SPEC (guest-assigned RAM)
//   mem_used_mb   = round(metadata.res.memCurrentBytes/MiB) — HOST cgroup v2,
//                   the host-agent's read of
//                   pt-vm-<id>-<nanos>.scope/memory.current (cgroupResStatsFor)
//
// The VM scope's ceiling is deliberately MemoryMax = ram_mb*2 + 256 MiB
// (cgroup.go) because memory.current legitimately holds, on top of the guest's
// faulted-in RAM: host page cache of the rootfs image (CH does buffered
// virtio-blk I/O), CH's own RSS, page tables and kernel slab. So the host number
// reaches ~2x the guest number BY DESIGN, and `mem_used_mb` inherits that.
//
// Numbers below are from a live dev run on allen-metal, 2026-08-01, a 2048 MiB
// sandbox with NO nested KVM — the guest wrote a 2.2 GB file, which pushed host
// page cache into the VM's memcg while the guest itself stayed ~90% free:
//
//   API    mem_total_mb=2048  mem_used_mb=4259   (208%)
//   guest  MemTotal=2009772 kB  MemAvailable=1805648 kB  (~199 MiB actually used)
//   host   memory.current=4465528832 (4258 MiB)  memory.max=4352 MiB  CH RSS=1989 MiB
//
// (Issue #335 blames nested KVM. It is not required — plain buffered disk I/O
// on a stock template reproduces it in ~90 seconds.)
//
// THE FIX is not to clamp `mem_used_mb` to `mem_total_mb` — that would report
// 2048/2048 while the guest sat 90% free, which reads as OOM and is a worse lie.
// It is to publish the denominator that belongs with it: `mem_limit_mb`, the
// scope's own memory.max. memory.current can never exceed memory.max (the
// kernel throttles at memory.high and OOM-kills at memory.max), so the ratio is
// bounded by the kernel rather than by convention.
//
// Switching the pair to the GUEST domain was considered and rejected: it needs
// a new in-VM agent op, and that agent is baked into the rootfs at build time
// with no fleet-update path (UPGRADE.md), so every existing sandbox, warm-pool
// snapshot and customer template would keep reporting nothing. It would also
// discard the only signal for host-side throttling — the live VM above logged
// `memory.events: high 1272` while the guest reported itself healthy.
//
// Run: bun test src/liveUtil.memdomain.test.ts
import { test, expect } from 'bun:test';
import { liveUtil } from './api/sandboxes';

// memory.max for a 2048 MiB sandbox = 2048*2 + 256 = 4352 MiB. Live-confirmed
// on allen-metal: memory.max = 4563402752 bytes exactly.
const MEMORY_MAX_BYTES = 4563402752;

const fresh = (memBytes: number, limitBytes: number | null = MEMORY_MAX_BYTES) => ({
  state: 'running',
  ramMb: 2048,
  cpu: 2,
  metadata: {
    res: {
      at: new Date().toISOString(),
      cpuPct: 1,
      memCurrentBytes: memBytes,
      ...(limitBytes == null ? {} : { memLimitBytes: limitBytes }),
    },
  },
});

// Mirrors the /:id/metrics response composition so the test asserts the
// PUBLISHED contract, not just the helper.
const metrics = (sbx: any) => {
  const live = liveUtil(sbx);
  return {
    cpu_count: sbx.cpu,
    mem_total_mb: sbx.ramMb,
    mem_used_mb: live?.mem_used_mb ?? null,
    mem_limit_mb: live?.mem_limit_mb ?? null,
  };
};

// ---------------------------------------------------------------------------
// The contract: `mem_used_mb` ships with a denominator from its OWN domain, and
// that ratio never exceeds 100%.
// ---------------------------------------------------------------------------

test('CONTRACT: mem_used_mb never exceeds mem_limit_mb (live-observed 4258 MiB case)', () => {
  const m = metrics(fresh(4465528832));
  expect(m.mem_used_mb).not.toBeNull();
  expect(m.mem_limit_mb).not.toBeNull();
  expect(m.mem_used_mb!).toBeLessThanOrEqual(m.mem_limit_mb!);
});

test('CONTRACT: used/limit stays within 0..100% at the live-observed 208%-of-spec peak', () => {
  const m = metrics(fresh(4465528832));
  expect(m.mem_used_mb! / m.mem_limit_mb!).toBeLessThanOrEqual(1);
  // ...while the OLD pairing is still >100%, which is precisely why
  // mem_used_mb / mem_total_mb must not be read as a ratio.
  expect(m.mem_used_mb! / m.mem_total_mb).toBeGreaterThan(1);
});

test('CONTRACT: the issue\'s own numbers (8 GiB box reporting 12055 MiB) are in range', () => {
  // 8192 MiB spec → memory.max = 8192*2 + 256 = 16640 MiB.
  const eightGiB = {
    state: 'running', ramMb: 8192, cpu: 4,
    metadata: { res: {
      at: new Date().toISOString(), cpuPct: 1,
      memCurrentBytes: 12055 * 1024 * 1024,
      memLimitBytes: 16640 * 1024 * 1024,
    } },
  };
  const m = metrics(eightGiB);
  expect(m.mem_used_mb).toBe(12055);
  expect(m.mem_limit_mb).toBe(16640);
  expect(m.mem_used_mb!).toBeLessThanOrEqual(m.mem_limit_mb!);
});

test('mem_limit_mb is null on a pre-field host-agent — no invented denominator', () => {
  // Hosts roll independently of the CP, so the field must degrade to null
  // rather than fall back to a number from the wrong domain.
  const m = metrics(fresh(279756800, null));
  expect(m.mem_used_mb).toBe(267);
  expect(m.mem_limit_mb).toBeNull();
});

// ---------------------------------------------------------------------------
// Characterisation: the conversions themselves were never wrong.
// ---------------------------------------------------------------------------

test('unit conversion is a clean bytes → MiB, no ×1000 slip', () => {
  expect(liveUtil(fresh(1 * 1024 * 1024))!.mem_used_mb).toBe(1);
  expect(liveUtil(fresh(4465528832))!.mem_used_mb).toBe(Math.round(4465528832 / (1024 * 1024)));
  expect(liveUtil(fresh(4465528832))!.mem_limit_mb).toBe(4352);
});

test('mem_total_mb remains the SPEC value (deliberately unchanged)', () => {
  // Five other surfaces publish spec RAM — both vendor-compat adapters, billing
  // ram_gb_hours, org quota accounting, and the dashboard spec chips — and they
  // must keep agreeing with it.
  expect(metrics(fresh(4465528832)).mem_total_mb).toBe(2048);
});

test('the host number may still exceed the SPEC ram — that is the design, not a bug', () => {
  const m = metrics(fresh(MEMORY_MAX_BYTES));
  expect(m.mem_used_mb).toBe(4352);
  expect(m.mem_used_mb!).toBeGreaterThan(m.mem_total_mb);      // by design: ram*2+256
  expect(m.mem_used_mb!).toBeLessThanOrEqual(m.mem_limit_mb!); // but never over its own ceiling
});
