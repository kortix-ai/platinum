import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FALLBACK_VOLUME_CAPACITY,
  MIN_VOLUME_CAPACITY_GIB,
  loadVolumeCapacityLimits,
  validateVolumeCapacity,
  volumeCapacityHint,
} from '../lib/volume-capacity';

const apiReturning = (body: unknown) => ({
  calls: [] as string[],
  async get(path: string) { this.calls.push(path); return body; },
});
const apiRefusing = (status: number) => ({
  calls: [] as string[],
  async get(path: string) {
    this.calls.push(path);
    const error = new Error(`HTTP ${status}`) as Error & { status?: number };
    error.status = status;
    throw error;
  },
});

test('the ceiling and the pre-filled value come from the server, not from this build', async () => {
  const api = apiReturning({ capacity: { default_gib: 2, max_gib: 5, unit: 'GiB' } });
  const limits = await loadVolumeCapacityLimits(api);
  assert.deepEqual(api.calls, ['/v1/volumes/limits']);
  assert.equal(limits.maxGib, 5);
  assert.equal(limits.defaultGib, 2);
  assert.equal(limits.unit, 'GiB');
  assert.equal(limits.source, 'server');
});

test('a control plane without the limits route falls back instead of breaking the form', async () => {
  // This is the whole point of the fallback: the create drawer has to open and
  // work against an API that has not shipped the endpoint yet.
  for (const status of [404, 405, 500, 0]) {
    const limits = await loadVolumeCapacityLimits(apiRefusing(status));
    assert.deepEqual(limits, FALLBACK_VOLUME_CAPACITY, `status ${status}`);
    assert.equal(limits.defaultGib, 5, 'the documented 5 GiB fallback default');
    assert.equal(limits.maxGib, 500, 'the ceiling the form had before the endpoint existed');
  }
});

test('a malformed or partial body falls back rather than inventing a ceiling', async () => {
  for (const body of [null, {}, { capacity: null }, { capacity: {} }, { capacity: { max_gib: 0 } },
    { capacity: { max_gib: -3 } }, { capacity: { max_gib: 'lots' } }, { capacity: { default_gib: 9 } }]) {
    assert.deepEqual(await loadVolumeCapacityLimits(apiReturning(body)), FALLBACK_VOLUME_CAPACITY, JSON.stringify(body));
  }
});

test('a default above the maximum is clamped, never pre-filled into a refusal', async () => {
  const limits = await loadVolumeCapacityLimits(apiReturning({ capacity: { default_gib: 50, max_gib: 5 } }));
  assert.equal(limits.defaultGib, 5);
  assert.equal(limits.maxGib, 5);
});

test('the client mirrors the server limit and says who can raise it', () => {
  const limits = { defaultGib: 2, maxGib: 5, unit: 'GiB' as const, source: 'server' as const };
  assert.deepEqual(validateVolumeCapacity(5, limits), { ok: true, gib: 5 });
  assert.deepEqual(validateVolumeCapacity('3', limits), { ok: true, gib: 3 });
  const refused = validateVolumeCapacity(6, limits);
  assert.equal(refused.ok, false);
  assert.ok(!refused.ok && refused.message === 'Maximum volume size is 5 GiB. Ask your administrator to raise the limit.');
});

test('every refusal names a number and an action, never a bare failure', () => {
  const limits = { defaultGib: 5, maxGib: 20, unit: 'GiB' as const, source: 'server' as const };
  for (const bad of ['', '  ', null, undefined, 'abc', '2.5', 0, -1, 21]) {
    const result = validateVolumeCapacity(bad, limits);
    assert.equal(result.ok, false, `${String(bad)} must be refused`);
    if (result.ok) continue;
    assert.ok(result.message.length > 8);
    assert.doesNotMatch(result.message, /invalid|error|failed/i, result.message);
  }
  assert.equal(MIN_VOLUME_CAPACITY_GIB, 1);
});

test('validation without a loaded policy still applies the fallback ceiling', () => {
  // A click that beats the limits fetch must not be validated against nothing.
  assert.equal(validateVolumeCapacity(501, null).ok, false);
  assert.deepEqual(validateVolumeCapacity(500, null), { ok: true, gib: 500 });
});

test('the hint states the range in the unit the field is labelled with', () => {
  assert.equal(volumeCapacityHint({ defaultGib: 2, maxGib: 5, unit: 'GiB', source: 'server' }), 'Between 1 and 5 GiB.');
  assert.match(volumeCapacityHint(null), /500 GiB/);
});

test('no capacity string names an engine, a backend or a driver', () => {
  const banned = /juicefs|lix|\bnfs\b|object_fuse|virtiofs|driver/i;
  const strings = [
    volumeCapacityHint(null),
    volumeCapacityHint({ defaultGib: 1, maxGib: 9, unit: 'GiB', source: 'server' }),
    ...['', 'abc', 0, 9999].map((value) => {
      const result = validateVolumeCapacity(value, null);
      return result.ok ? '' : result.message;
    }),
  ];
  for (const text of strings) assert.doesNotMatch(text, banned, text);
});
