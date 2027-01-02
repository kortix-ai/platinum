// Build placement must not fail the customer over a missed heartbeat.
//
// pickHealthyBuildHost demanded a heartbeat < 60s old, full stop. The cadence is
// ~15s, so a host-agent restart (every host ROLL does one), a CP<->host blip or
// a beat delayed under load made the only answer a hard 503 with no retry.
// Kortix saw 6 in 14 days and read them as "Platinum build capacity runs out" —
// there is no capacity check in that path at all.
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILD_HOST_FRESH_S, BUILD_HOST_TOLERANCE_S } from './api/templates';

// Mirrors reconciler.ts's HOST_LOST_GRACE_MS. Kept as a literal on purpose: if
// someone lowers the reconciler's grace, this test fails and forces the pair to
// be reconsidered together rather than silently drifting into a state where
// builds land on hosts the CP has already written off.
const HOST_LOST_GRACE_S = 10 * 60;

describe('build host liveness tiers', () => {
  test('the tolerance never exceeds the reconciler host-lost grace', () => {
    // If this inverts, a build can be placed on a host the CP considers LOST —
    // the command would sit until the stall detector reaps it, turning a 30s
    // retry into a multi-minute dead end.
    expect(BUILD_HOST_TOLERANCE_S).toBeLessThan(HOST_LOST_GRACE_S);
  });

  test('the fallback is genuinely wider than fresh, or it does nothing', () => {
    expect(BUILD_HOST_TOLERANCE_S).toBeGreaterThan(BUILD_HOST_FRESH_S);
  });

  test('fresh tolerates a real gap in the ~15s heartbeat cadence', () => {
    // Four missed beats before we even consider a host non-fresh.
    expect(BUILD_HOST_FRESH_S).toBeGreaterThanOrEqual(45);
  });

  test('the fallback covers a host-agent roll (restart + self-test + register)', () => {
    // Observed roll gap is well under a minute; 5 min is comfortable headroom
    // without reaching into host-lost territory.
    expect(BUILD_HOST_TOLERANCE_S).toBeGreaterThanOrEqual(120);
  });
});

test('register drops railpackV, ownStoreV, registryLoginV, repoTokenV, siteFolderV and vmBuildV, so an agent rolled back below one is no longer sent the builds that need it', () => {
  const src = readFileSync(join(import.meta.dir, 'api', 'hosts.ts'), 'utf8');
  const reg = src.slice(src.indexOf('const registrationMetadataUpdate')).split(';\n')[0]!; // the statement, however long
  for (const key of ['railpackV', 'ownStoreV', 'registryLoginV', 'repoTokenV', 'siteFolderV', 'vmBuildV']) expect(reg.split(`- '${key}'`).length - 1, key).toBe(2);
});
