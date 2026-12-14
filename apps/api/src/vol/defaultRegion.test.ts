// A volume that names no region, with flags.volumes_follow_placement (vol/defaultRegion.ts): made in the
// region of the org's default template, where its region-less sandboxes land, never for a caller whose
// request cannot be forwarded with its own credential.
import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';

mock.module('../db/client', () => ({ db: {}, sql: {}, url: '' }));
const { orgDefaultVolumeRegion, placementCallerOf, followsPlacement } = await import('./defaultRegion');
const { internalRequest } = await import('../internalRequest');
const { PROXY_HEADER } = await import('../crossRegionProxy');

type Row = { id: string; orgId: string | null; state: string; region?: string | null };
const tpl = (region: string | null, state = 'ready', orgId: string | null = 'org_a'): Row => ({ id: 'tpl_1', orgId, state, region });
const caller = (over: Partial<{ orgId: string | null; crossOrg: boolean; inProcess: boolean; proxied: boolean }> = {}) =>
  ({ orgId: 'org_a', crossOrg: false, inProcess: false, proxied: false, ...over });

function deps(over: Partial<{ on: boolean; name: string | null; row: Row | null; may: boolean; throwName: boolean }> = {}) {
  const asked: string[] = [];
  return {
    asked,
    deps: {
      enabled: () => { asked.push('flag'); return over.on ?? true; },
      orgDefaultTemplate: () => { asked.push('template'); if (over.throwName) throw new Error('config'); return over.name === undefined ? 'pt-base-us' : over.name; },
      resolve: async <T,>(_o: string, _n: string | null, _l: unknown) => (over.row === undefined ? tpl('us-east') : over.row) as T | null,
      // As regions.ts normalizeToPublicRegion with DEFAULT_REGIONS: a public key, or a datacenter of one.
      normalize: (r: string | null | undefined) => (r === 'eu-west' || r === 'us-east' ? r : r === 'nl-ams' ? 'eu-west' : r === 'us-east-dc1' ? 'us-east' : null),
      orgMayUseRegion: () => over.may ?? true,
    },
  };
}
const lookup = async () => null;
const region = (c: ReturnType<typeof caller>, d: ReturnType<typeof deps>) => orgDefaultVolumeRegion(c, lookup, d.deps as any);

describe('a volume that names no region (vol/defaultRegion.ts)', () => {
  test("goes to the org's default template's region", async () => {
    expect(await region(caller(), deps())).toBe('us-east');
  });
  test('the template region is normalized as the sandbox create normalizes it: a datacenter to its public region', async () => {
    expect(await region(caller(), deps({ row: tpl('us-east-dc1') }))).toBe('us-east');
    expect(await region(caller(), deps({ row: tpl('nl-ams') }))).toBe('eu-west');
    expect(await region(caller(), deps({ row: tpl('mars-1') }))).toBeNull();
  });
  test('flag off for the org: null, and nothing else is read', async () => {
    const d = deps({ on: false });
    expect(await region(caller(), d)).toBeNull();
    expect(d.asked).toEqual(['flag']);
  });
  test('never for a caller that cannot be forwarded: in process, already forwarded, a bare admin token, no org', async () => {
    for (const c of [caller({ inProcess: true }), caller({ proxied: true }), caller({ crossOrg: true }), caller({ orgId: null }), caller({ orgId: undefined })]) {
      const d = deps();
      expect(await region(c, d)).toBeNull();
      expect(d.asked).toEqual([]);
    }
  });
  test('no default template: this control plane (null)', async () => {
    expect(await region(caller(), deps({ name: null }))).toBeNull();
  });
  test('a default template that resolves to nothing usable, or has no region: null', async () => {
    expect(await region(caller(), deps({ row: null }))).toBeNull();
    expect(await region(caller(), deps({ row: tpl(null) }))).toBeNull();
    expect(await region(caller(), deps({ row: tpl('') }))).toBeNull();
  });
  test('a region the org may not use: null (never a 403 for a create that named no region)', async () => {
    expect(await region(caller(), deps({ may: false }))).toBeNull();
  });
  test('a config or lookup failure never throws', async () => {
    expect(await region(caller(), deps({ throwName: true }))).toBeNull();
    const failing = deps();
    (failing.deps as any).resolve = async () => { throw new Error('db'); };
    expect(await region(caller(), failing)).toBeNull();
    expect(followsPlacement(caller(), () => { throw new Error('config'); })).toBe(false);
  });
});

describe('what a request says about its caller (placementCallerOf)', () => {
  const app = new Hono();
  let inProcess = false;
  let auth: Record<string, unknown> = {};
  app.use('*', async (c: any, next) => { c.set('auth', auth); if (inProcess) c.set('inProcessCaller', true); await next(); });
  app.all('*', (c: any) => c.json(placementCallerOf(c)));
  const member = { role: 'member', orgId: 'org_a', userId: 'usr_1', sessionId: 'ses_1' };
  const read = async (req: Request): Promise<any> => (await app.request(req)).json();

  test('an API caller: its org, forwardable', async () => {
    auth = member; inProcess = false;
    expect(await read(new Request('https://eu.example/v1/volumes', { method: 'POST' }))).toEqual({ orgId: 'org_a', crossOrg: false, inProcess: false, proxied: false });
  });
  test('the agents provisioner (c.set inProcessCaller) and the volume S3 API (internalRequest) are in process', async () => {
    auth = member; inProcess = true;
    expect((await read(new Request('https://eu.example/v1/volumes', { method: 'POST' }))).inProcess).toBe(true);
    inProcess = false;
    expect((await read(internalRequest('/v1/volumes/bucket', { method: 'PUT' }, member as any))).inProcess).toBe(true);
  });
  test('a request another control plane forwarded, and a bare admin token', async () => {
    auth = member; inProcess = false;
    expect((await read(new Request('https://eu.example/v1/volumes', { method: 'POST', headers: { [PROXY_HEADER]: '1' } }))).proxied).toBe(true);
    auth = { role: 'admin', orgId: 'org_admin' };
    expect((await read(new Request('https://eu.example/v1/volumes', { method: 'POST' }))).crossOrg).toBe(true);
  });
});

// The routes ask it only where the request names no region, and route through regionalCreate (which stays
// local when the region is served here). Source guards, as the create path's other routing decisions are pinned.
describe('where the routes ask it', () => {
  const volumes = readFileSync(join(import.meta.dir, '../api/volumes.ts'), 'utf8');
  test('POST /v1/volumes: a region-less, non-temporary create goes to the default region', () => {
    const i = volumes.indexOf('} else if (!temporary) {');
    expect(i).toBeGreaterThan(0);
    const branch = volumes.slice(i, i + 220);
    expect(branch).toContain('const home = await defaultVolumeRegionFor(c);');
    expect(branch).toContain('const regional = await regionalCreate(c, home);');
  });
  test('PUT /v1/volumes/{v}: an open of a name held elsewhere is answered there, and its create half follows placement', () => {
    const i = volumes.indexOf('const placed = followsPlacement(placementCallerOf(c));');
    expect(i).toBeGreaterThan(0);
    const branch = volumes.slice(i, i + 2400);
    expect(branch).toContain('if (e) return forwardCreateToRegion(c, apiOriginForRegion(e.region), e.region);');
    expect(branch).toContain('await throwIfElsewhere(auth.orgId, name);');
    expect(branch.indexOf('const regional = await regionalCreate(c, home);')).toBeLessThan(branch.indexOf('createVolume(auth.orgId'));
  });
  test('POST /v1/volumes/s3-credentials: a scoped credential for a volume held elsewhere is minted in its region', () => {
    const i = volumes.indexOf("const vol = await resolveVolume(auth.orgId, body.volume);");
    expect(i).toBeGreaterThan(0);
    const branch = volumes.slice(i, i + 900);
    expect(branch).toContain('if (followsPlacement(placementCallerOf(c))) {');
    expect(branch).toContain('const e = await volumeElsewhere(auth.orgId, body.volume);');
    expect(branch.indexOf('forwardCreateToRegion(c, apiOriginForRegion(e.region), e.region)')).toBeLessThan(branch.indexOf('await throwIfElsewhere(auth.orgId, body.volume);'));
  });
  test('the agents provisioner marks its in-process volume calls', () => {
    const src = readFileSync(join(import.meta.dir, '../agents/provisioner.ts'), 'utf8');
    const i = src.indexOf('async function volumeCall(');
    expect(i).toBeGreaterThan(0);
    expect(src.slice(i, i + 900)).toContain("c.set('inProcessCaller', true)");
  });
});
