import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  isProviderFencedStatus,
  providerConfirmsHostFenced,
  scalewayBaremetalZones,
} from './providerHostState';

const previousToken = process.env.SCW_SECRET_KEY;
beforeEach(() => { process.env.SCW_SECRET_KEY = 'test-secret-never-sent'; });
afterEach(() => {
  if (previousToken === undefined) delete process.env.SCW_SECRET_KEY;
  else process.env.SCW_SECRET_KEY = previousToken;
});

test('only terminal stopped is authoritative fencing', () => {
  expect(isProviderFencedStatus('scaleway', 'stopped')).toBe(true);
  expect(isProviderFencedStatus('scaleway', 'stopping')).toBe(false);
  expect(isProviderFencedStatus('scaleway', 'ready')).toBe(false);
  expect(isProviderFencedStatus('aws', 'stopped')).toBe(false);
});

test('exact zones stay exact and legacy regions get a bounded lookup', () => {
  expect(scalewayBaremetalZones('fr-par-2')).toEqual(['fr-par-2']);
  expect(scalewayBaremetalZones('fr-par')).toEqual(['fr-par-1', 'fr-par-2', 'fr-par-3']);
  expect(scalewayBaremetalZones('../secrets')).toEqual([]);
});

test('legacy region accepts stopped only after locating the server zone', async () => {
  const seen: string[] = [];
  const fakeFetch = (async (url: string | URL | Request) => {
    seen.push(String(url));
    if (String(url).includes('/fr-par-1/')) return new Response('{}', { status: 404 });
    return Response.json({ status: 'stopped' });
  }) as typeof fetch;
  const held = await providerConfirmsHostFenced({
    provider: 'scaleway', providerInstanceId: '08128ad1-cf5e-4e3c-a581-994beacefbcf', providerRegion: 'fr-par',
  }, fakeFetch);
  expect(held).toBe(true);
  expect(seen).toHaveLength(2);
  expect(seen[1]).toContain('/fr-par-2/');
});

test('provider errors, missing identity, and nonterminal states fail closed', async () => {
  const stopping = (async () => Response.json({ status: 'stopping' })) as unknown as typeof fetch;
  expect(await providerConfirmsHostFenced({
    provider: 'scaleway', providerInstanceId: '08128ad1-cf5e-4e3c-a581-994beacefbcf', providerRegion: 'fr-par-2',
  }, stopping)).toBe(false);
  const broken = (async () => { throw new Error('network down'); }) as unknown as typeof fetch;
  expect(await providerConfirmsHostFenced({
    provider: 'scaleway', providerInstanceId: '08128ad1-cf5e-4e3c-a581-994beacefbcf', providerRegion: 'fr-par-2',
  }, broken)).toBe(false);
  expect(await providerConfirmsHostFenced({
    provider: 'scaleway', providerInstanceId: '', providerRegion: 'fr-par-2',
  }, stopping)).toBe(false);
});
