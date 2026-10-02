import { expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

// Direct access to US cannot bypass its grant by omitting region. Exercise the
// real route parsers and admission order, before any database/build side effect.
process.env.PT_REGION = 'us-east';
process.env.PT_REGIONAL_API = '1';
const config = await import('../config');
const realCfgJson = config.cfgJson;
mock.module('../config', () => ({
  ...config,
  orgMayUseRegion: (_org: string, region: string) => region === 'eu-west',
  cfgJson: (key: string) => key === config.K.REGIONS ? {
    'eu-west': { label: 'EU', datacenters: ['eu-west'], api_origin: 'https://eu.example.test' },
    'us-east': { label: 'US', datacenters: ['us-east'], api_origin: 'https://us.example.test' },
  } : realCfgJson(key),
}));
const { templatesRoute } = await import('./templates');
const { sandboxesRoute } = await import('./sandboxes');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: 'org_regional_route_fixture', scopes: ['*'] });
  await next();
});
app.route('/templates', templatesRoute);
app.route('/sandboxes', sandboxesRoute);

const cases: Array<[string, Record<string, unknown>]> = [
  ['/templates/from-image', { name: 'regional-fixture', image: 'alpine:3.22' }],
  ['/templates/from-spec', { name: 'regional-fixture', base_image: 'alpine:3.22', steps: [] }],
  ['/templates/from-build', { name: 'regional-fixture', context_s3_key: 'build-contexts/fixture.tar.gz' }],
  ['/templates/from-git', { name: 'regional-fixture', repo: 'https://example.test/fixture.git' }],
  ['/templates/from-build/presign', {}],
  ['/sandboxes', { image: { base_image: 'alpine:3.22' } }],
];
for (const [path, body] of cases) {
  test(`${path} refuses an ungranted US build before database or storage work`, async () => {
    for (const region of [undefined, 'us-east']) {
      const response = await app.request(path, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, region }),
      });
      expect(response.status).toBe(403);
      expect((await response.json() as any).code).toBe('region_not_enabled');
    }
  });
}
