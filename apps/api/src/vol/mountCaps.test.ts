import { expect, test } from 'bun:test';
import { MAX_MOUNTS_PER_SANDBOX, MAX_PRIVATE_MOUNTS_PER_SANDBOX, parseSandboxVolumes } from './mounts';
import { VolConflict } from './commits';

const specs = (n: number, share?: 'node') => Object.fromEntries(Array.from({ length: n }, (_, i) => [`/m${i}`, { volume: 'v', ...(share ? { share } : {}) }]));
const refusal = (raw: unknown) => { try { parseSandboxVolumes(raw); return null; } catch (e) { return e as VolConflict; } };

// The private cap needs the volumes (a shared volume is never a disk), so
// parsing checks only the total; insertMountRows counts the disks.
test('parsing stops every mount at the total and leaves the private cap to the insert', () => {
  expect(parseSandboxVolumes(specs(MAX_MOUNTS_PER_SANDBOX, 'node'))).toHaveLength(64);
  expect(parseSandboxVolumes(specs(MAX_PRIVATE_MOUNTS_PER_SANDBOX + 1))).toHaveLength(MAX_PRIVATE_MOUNTS_PER_SANDBOX + 1);
  expect(refusal(specs(MAX_MOUNTS_PER_SANDBOX + 1, 'node'))).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'total_mounts', max: 64 } });
  const mixed = { ...specs(8), ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`/n${i}`, { volume: 'v', share: 'node' }])) };
  expect(parseSandboxVolumes(mixed)).toHaveLength(28);
});
