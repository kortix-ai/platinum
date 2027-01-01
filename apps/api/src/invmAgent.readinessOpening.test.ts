import { expect, mock, test } from 'bun:test';
let lookups = 0;
mock.module('./db/client', () => ({ db: { execute: async () => {
  lookups++; return [{ public_ip: '127.0.0.9', internal_ip: null, region: 'fr-par', host_alive: true }];
} }, sql: {}, url: '' }));
const realRegions = await import('./regions');
mock.module('./regions', () => ({ ...realRegions, myDatacenters: () => ['fr-par'] }));
const { primeReadinessProxy, vsockProxyHostFor, hostHeartbeating, CrossRegionDialError } = await import('./invmAgent');
const row = { public_ip: '127.0.0.1', internal_ip: '172.16.4.10', region: 'fr-par', host_alive: true };
test('admitted opening preserves private IP and heartbeating with no later lookup', async () => {
  const n = lookups; primeReadinessProxy('sbx_opening_private', row);
  expect(await vsockProxyHostFor('sbx_opening_private')).toBe('172.16.4.10');
  expect(hostHeartbeating('sbx_opening_private')).toBe(true); expect(lookups).toBe(n);
});
test('public fallback and definite false liveness are preserved', async () => {
  primeReadinessProxy('sbx_opening_public', { ...row, internal_ip: null, host_alive: false });
  expect(await vsockProxyHostFor('sbx_opening_public')).toBe('127.0.0.1');
  expect(hostHeartbeating('sbx_opening_public')).toBe(false);
});
test('cross-region hint is refused without poisoning routing', async () => {
  expect(() => primeReadinessProxy('sbx_opening_foreign', { ...row, region: 'us-east-1' })).toThrow(CrossRegionDialError);
  const n = lookups;
  expect(await vsockProxyHostFor('sbx_opening_foreign')).toBe('127.0.0.9'); expect(lookups).toBe(n + 1);
});
test('missing hint takes ordinary lookup, and hints never replace live cached placement', async () => {
  const n = lookups; primeReadinessProxy('sbx_opening_missing', null);
  expect(await vsockProxyHostFor('sbx_opening_missing')).toBe('127.0.0.9'); expect(lookups).toBe(n + 1);
  primeReadinessProxy('sbx_opening_missing', row);
  expect(await vsockProxyHostFor('sbx_opening_missing')).toBe('127.0.0.9');
});
test('proxy routing expires at the unchanged five-second boundary', async () => {
  const real = Date.now; let now = real(); Date.now = () => now;
  try {
    primeReadinessProxy('sbx_opening_expiry', row); now += 5000;
    const n = lookups; expect(await vsockProxyHostFor('sbx_opening_expiry')).toBe('127.0.0.9'); expect(lookups).toBe(n + 1);
  } finally { Date.now = real; }
});
