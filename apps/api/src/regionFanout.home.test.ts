import { afterEach, expect, mock, test } from 'bun:test';

process.env.PT_REGION = 'us-east';
process.env.PT_HOME_REGION = 'eu-west';
const config = await import('./config');
mock.module('./config', () => ({ ...config, cfgJson: (key: string) => key === config.K.REGIONS ? {
  'eu-west': { label: 'EU', datacenters: ['eu-west'] },
  'us-east': { label: 'US', datacenters: ['us-east'] },
} : config.cfgJson(key) }));
const { mergeSiblingRegions, __resetSiblingRegionsCacheForTests } = await import('./regionFanout');
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; __resetSiblingRegionsCacheForTests(); });

test('implicit EU access survives on the US API without an explicit home-region override', async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return Response.json([{ region: 'eu-west', label: 'EU' }]); }) as any;
  const rows = await mergeSiblingRegions({
    req: { url: 'https://us.example.test/v1/regions', header: () => undefined },
    get: () => ({ role: 'org', orgId: 'org_no_explicit_home_grant' }),
  }, [{ region: 'us-east' }]);
  expect(calls).toBe(1);
  expect(rows.map(r => r.region)).toEqual(['us-east', 'eu-west']);
});
