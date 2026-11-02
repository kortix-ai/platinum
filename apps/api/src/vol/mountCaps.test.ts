import { expect, test } from 'bun:test';
import { MAX_MOUNTS_PER_SANDBOX, MAX_PRIVATE_MOUNTS_PER_SANDBOX, parseSandboxVolumes } from './mounts';
import { VolConflict } from './commits';

const specs = (n: number, share?: 'node') => Object.fromEntries(Array.from({ length: n }, (_, i) => [`/m${i}`, { volume: 'v', ...(share ? { share } : {}) }]));
const refusal = (raw: unknown) => { try { parseSandboxVolumes(raw); return null; } catch (e) { return e as VolConflict; } };

test('share "node" mounts pass the private cap; private ones stop at it; every mount stops at the total', () => {
  expect(MAX_PRIVATE_MOUNTS_PER_SANDBOX).toBe(8);
  expect(parseSandboxVolumes(specs(MAX_MOUNTS_PER_SANDBOX, 'node'))).toHaveLength(64);
  expect(parseSandboxVolumes(specs(8))).toHaveLength(8);
  expect(refusal(specs(9))).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'mounts', max: 8 } });
  expect(refusal(specs(MAX_MOUNTS_PER_SANDBOX + 1, 'node'))).toMatchObject({ status: 403, code: 'quota_exceeded', extra: { limit: 'total_mounts', max: 64 } });
  const mixed = { ...specs(8), ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`/n${i}`, { volume: 'v', share: 'node' }])) };
  expect(parseSandboxVolumes(mixed)).toHaveLength(28);
});
