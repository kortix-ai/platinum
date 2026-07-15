import { describe, expect, test } from 'bun:test';
import { canSweepFailed, guestMountObservation, guestMountStatus, publicSandboxMetadata, spawnProvenance } from './sandboxContracts';

describe('spawn provenance', () => {
  test('hydrates restore and cold-boot metadata', () => {
    expect(spawnProvenance({ __platinum_spawn_via: 'restore' }))
      .toEqual({ via: 'restore', warm: true });
    expect(spawnProvenance({ __platinum_spawn_via: 'cold-boot' }))
      .toEqual({ via: 'cold-boot', warm: false });
  });

  test('ignores absent or forged values', () => {
    expect(spawnProvenance(null)).toBeNull();
    expect(spawnProvenance({ __platinum_spawn_via: 'warm' })).toBeNull();
  });


  test('keeps the storage key internal', () => {
    expect(publicSandboxMetadata({ user: 'visible', __platinum_spawn_via: 'restore' }))
      .toEqual({ user: 'visible' });
  });
});

describe('failed sandbox sweep authorization', () => {
  test.each([
    [{ role: 'admin' }, true],
    [{ role: 'org', orgRole: 'owner' }, true],
    [{ role: 'org', orgRole: 'admin' }, true],
    [{ role: 'org', orgRole: 'member' }, false],
    [{ role: 'org' }, false],
    [{ role: 'admin', hostId: 'host_1' }, false],
  ] as const)('%o -> %s', (auth, allowed) => {
    expect(canSweepFailed(auth as any)).toBe(allowed);
  });
});

describe('guest mount observability', () => {
  test('distinguishes mounted, degraded, and unobservable', () => {
    expect(guestMountObservation('running', { exit_code: 0 })).toBe(true);
    expect(guestMountObservation('running', { exit_code: 1 })).toBe(false);
    expect(guestMountObservation('running', null)).toBeNull();
    expect(guestMountObservation('stopped', { exit_code: 0 })).toBeNull();
    expect(guestMountStatus(true)).toBe('mounted');
    expect(guestMountStatus(false)).toBe('degraded');
    expect(guestMountStatus(null)).toBe('unknown');
  });
});
