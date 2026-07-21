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
import { hostHealthGate } from './scheduler';

const render = (frag: any) => new PgDialect().sqlToQuery(frag).sql;

test('scheduler hostHealthGate refuses on disk + load + cordon (not just cpu%)', () => {
  const s = render(hostHealthGate());
  expect(s).toContain('cpu_used_pct');   // pre-existing cpu refuse still there
  expect(s).toContain('diskUsage');       // disk hard-floor …
  expect(s).toContain('fsAvailBytes');    // … computed (1 - fsAvail/fsTotal)×100
  expect(s).toContain('fsTotalBytes');    // … NOT a usedPct field (that's vmDisk)
  expect(s).toContain('90');              // … at the 90% hard-floor (raw literal)
  expect(s).toContain('loadAvg1');        // load saturation …
  expect(s).toContain('cpu_total');       // … per-core (loadAvg1 / cpu_total)
  expect(s).toContain('cordoned');        // reconciler cordon flag excluded
  // Fail-OPEN on the new signals: a missing metric COALESCEs to a passing value,
  // so a metadata gap can never refuse the whole fleet (0 <= 90, 0 <= load cap).
  expect(s).toContain('COALESCE');
});

test('reconciler cordon: symptom-based, metadata-flag (not drain), self-healing', () => {
  const SRC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const i = SRC.indexOf('Host CORDON');
  expect(i, 'cordon step present in cycle()').toBeGreaterThan(-1);
  // Bound the slice to exactly the cordon step (it ends where the backup step
  // begins) so we don't read the auto-drain step's `SET state='draining'`.
  const end = SRC.indexOf('3.6) Continuous backup', i);
  const seg = SRC.slice(i, end > i ? end : i + 3800);
  // slow-boot symptom: ≥2 sandboxes stuck starting/provisioning with no ip past 90s
  expect(seg).toContain("s.state IN ('starting','provisioning')");
  expect(seg).toContain('internal_ip IS NULL');
  expect(/stuck_boots >= 2 OR[\s\S]*disk_pct > 90/.test(seg)).toBe(true);
  // cordon = a metadata flag, NOT a drain (draining would cold-migrate → MORE load)
  expect(seg).toContain("'cordoned', 'true'");
  expect(seg.includes("SET state = 'draining'")).toBe(false);
  // hysteresis: only uncordon well under the threshold so it can't flap
  expect(/disk_pct < 82/.test(seg)).toBe(true);
  expect(seg).toContain("'slow_boot_cordon'");
  expect(seg).toContain("'host_uncordoned'");
});
