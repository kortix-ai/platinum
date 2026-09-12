import { describe, expect, test } from 'bun:test';
import { mergeJuicefsOrgOverride, mergeJuicefsTierConfig } from './admin';
import { juicefsDevelopmentEnvironment } from '../config';

describe('JuiceFS admin configuration merges', () => {
  test('tier edits preserve local, object-FUSE and unrelated tier keys', () => {
    const before = {
      t2: {
        maxCpu: 8,
        localVolumeMaxCount: 3,
        sharedVolumeMaxCount: 7,
        sharedVolumeAllowRwMount: true,
        futureProductToggle: 'keep-me',
        juicefsVolumeMaxCount: 0,
      },
      enterprise: { localVolumeMaxCount: 20 },
    };
    const next = mergeJuicefsTierConfig(before, 't2', {
      juicefsVolumeMaxCount: 4,
      juicefsVolumeMaxTotalGiB: 80,
      juicefsGitProjectMaxCount: 2,
      juicefsVolumeAllowRwMount: true,
    }) as any;
    expect(next.t2).toMatchObject({
      maxCpu: 8, localVolumeMaxCount: 3, sharedVolumeMaxCount: 7,
      sharedVolumeAllowRwMount: true, futureProductToggle: 'keep-me',
      juicefsVolumeMaxCount: 4, juicefsVolumeMaxTotalGiB: 80,
      juicefsGitProjectMaxCount: 2,
      juicefsVolumeAllowRwMount: true,
    });
    expect(next.enterprise).toEqual(before.enterprise);
  });

  test('org grant and override preserve every unrelated product field', () => {
    const before = {
      org_a: {
        tier: 't2', localVolumes: true, localVolumeMaxCount: 2,
        sharedVolumes: true, sharedVolumeMaxCount: 5, billingOverride: 'observe',
      },
      org_b: { sharedVolumes: true },
    };
    const next = mergeJuicefsOrgOverride(before, 'org_a', {
      grant: true,
      patch: { juicefsVolumeMaxCount: 3, juicefsVolumeMaxInodes: 1000 },
    }) as any;
    expect(next.org_a).toMatchObject({
      tier: 't2', localVolumes: true, localVolumeMaxCount: 2,
      sharedVolumes: true, sharedVolumeMaxCount: 5, billingOverride: 'observe',
      juicefsVolumes: true, juicefsVolumeMaxCount: 3, juicefsVolumeMaxInodes: 1000,
    });
    expect(next.org_b).toEqual(before.org_b);
  });

  test('reset removes only JuiceFS fields and leaves an explicit revoke intact', () => {
    const before = {
      org_a: {
        tier: 't3', localVolumes: true, sharedVolumes: true,
        juicefsVolumes: true, juicefsVolumeMaxCount: 9, juicefsVolumeMaxInodes: 9_000,
        juicefsVolumeAllowRwMount: true,
      },
    };
    const reset = mergeJuicefsOrgOverride(before, 'org_a', { reset: true, grant: false }) as any;
    expect(reset.org_a).toEqual({ tier: 't3', localVolumes: true, sharedVolumes: true, juicefsVolumes: false });
  });

  test('Development is a separate fail-closed deployment boundary', () => {
    expect(juicefsDevelopmentEnvironment({ PT_JUICEFS_ENVIRONMENT: 'development' })).toBe(true);
    expect(juicefsDevelopmentEnvironment({ PT_JUICEFS_ENVIRONMENT: 'staging' })).toBe(false);
    expect(juicefsDevelopmentEnvironment({})).toBe(false);
  });
});
