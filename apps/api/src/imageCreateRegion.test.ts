// A sandbox create from an image that names no region, with flags.image_creates_follow_placement
// (imageCreateRegion.ts): made in the region of the org's default template, as its other region-less
// creates are, only for a body nothing else places, and never for a caller that cannot be forwarded.
import { describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

mock.module('./db/client', () => ({ db: {}, sql: {}, url: '' }));
const { imageCreateRegion, imageCreateCallerOf, isNeutralImageCreate, boundHere } = await import('./imageCreateRegion');
const { imageCreatesFollowPlacementEnabled, __setConfigValueForTest, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } = await import('./config');

type Row = { id: string; orgId: string | null; state: string; region?: string | null };
const caller = (over: Partial<{ orgId: string | null; crossOrg: boolean; inProcess: boolean; proxied: boolean }> = {}) =>
  ({ orgId: 'org_a', crossOrg: false, inProcess: false, proxied: false, ...over });
function deps(over: Partial<{ on: boolean; name: string | null; region: string | null; may: boolean }> = {}) {
  const asked: string[] = [];
  return {
    asked,
    deps: {
      enabled: () => { asked.push('flag'); return over.on ?? true; },
      orgDefaultTemplate: () => { asked.push('template'); return over.name === undefined ? 'node22-us' : over.name; },
      resolve: async <T,>() => ({ id: 'tpl_1', orgId: 'org_a', state: 'ready', region: over.region === undefined ? 'us-east' : over.region } as Row as T),
      normalize: (r: string | null | undefined) => (r === 'eu-west' || r === 'us-east' ? r : r === 'nl-ams' ? 'eu-west' : null),
      orgMayUseRegion: () => over.may ?? true,
    },
  };
}
const IMAGE = { image: { base_image: 'ubuntu:24.04' } };
const lookup = async () => null;
const region = (body: unknown, c = caller(), d = deps()) => imageCreateRegion(c, body, lookup, d.deps as any);

describe('an image create that names no region (imageCreateRegion.ts)', () => {
  test("goes to the org's default template's region", async () => {
    expect(await region(IMAGE)).toBe('us-east');
    expect(await region({ ...IMAGE, name: 'oci', cpu: 1, ram_mb: 512, metadata: { a: '1' }, env: { X: '1' }, gpus: 0, region: null, template: null })).toBe('us-east');
  });
  test('flag off for the org: null, and nothing else is read', async () => {
    const d = deps({ on: false });
    expect(await region(IMAGE, caller(), d)).toBeNull();
    expect(d.asked).toEqual(['flag']);
  });
  test('a body that names a region or a template, or is not an image create: null, nothing read', async () => {
    for (const body of [
      { ...IMAGE, region: 'eu-west' }, { ...IMAGE, region: '' }, { ...IMAGE, template: 'node22-us' }, { ...IMAGE, templateID: 'x' },
      { template: 'node22-us' }, {}, null, [IMAGE], { image: 'ubuntu:24.04' },
    ]) {
      const d = deps();
      expect(await region(body, caller(), d)).toBeNull();
      expect(d.asked).toEqual([]);
    }
  });
  test('a body with a field that places a create on its own stays here: volumes, root volume, parent, pool, runtime, runner, worker, GPUs, an unknown field', async () => {
    for (const extra of [
      { volumes: { '/data': { volume: 'v' } } }, { volume_ids: ['vol_1'] }, { root_volume: true }, { scratch_from: 'vol_1' },
      { parent_id: 'sbx_1' }, { pool: 'fast' }, { pool_fallback: 'any' }, { runtime: 'microvm' }, { runner: {} },
      { worker: 'w' }, { gpus: 1 }, { some_future_field: 1 },
    ]) {
      const d = deps();
      expect(await region({ ...IMAGE, ...extra }, caller(), d)).toBeNull();
      expect(d.asked).toEqual([]);
    }
  });
  test('never for a caller that cannot be forwarded: in process, already forwarded, a bare admin token, no org', async () => {
    for (const c of [caller({ inProcess: true }), caller({ proxied: true }), caller({ crossOrg: true }), caller({ orgId: null })]) {
      const d = deps();
      expect(await region(IMAGE, c, d)).toBeNull();
      expect(d.asked).toEqual([]);
    }
  });
  test('no default template, one with no or an unknown region, or a region the org may not use: null', async () => {
    expect(await region(IMAGE, caller(), deps({ name: null }))).toBeNull();
    expect(await region(IMAGE, caller(), deps({ region: null }))).toBeNull();
    expect(await region(IMAGE, caller(), deps({ region: 'mars-1' }))).toBeNull();
    expect(await region(IMAGE, caller(), deps({ may: false }))).toBeNull();
  });
  test('a datacenter is normalized to its public region, as the sandbox create normalizes it', async () => {
    expect(await region(IMAGE, caller(), deps({ region: 'nl-ams' }))).toBe('eu-west');
  });
  test('isNeutralImageCreate: image plus neutral fields only', () => {
    expect(isNeutralImageCreate(IMAGE)).toBe(true);
    expect(isNeutralImageCreate({ ...IMAGE, ttl_seconds: 60, secrets: ['s'], skipWarmPool: true })).toBe(true);
    expect(isNeutralImageCreate({ ...IMAGE, pool: 'fast' })).toBe(false);
    expect(isNeutralImageCreate({ name: 'x' })).toBe(false);
  });
});

describe('who counts as in process', () => {
  const callerOf = async (env?: Record<string, unknown>) => {
    let seen: any;
    const app = new Hono();
    app.use('*', async (c: any, next) => { c.set('auth', { role: 'org', orgId: 'org_a' }); await next(); });
    app.post('/', (c) => { seen = imageCreateCallerOf(c); return c.text('ok'); });
    await app.request('/', { method: 'POST', body: '{}' }, env);
    return seen;
  };
  test('a compat-layer dispatch (c.env.__auth) is in process: forwardCreateToRegion could only refuse it', async () => {
    expect((await callerOf({ __auth: { role: 'org', orgId: 'org_a' } })).inProcess).toBe(true);
  });
  test('a sandbox-scoped key, or an Idempotency-Key, binds the create here; an ordinary key and request do not', async () => {
    const reason = async (auth: Record<string, unknown>, headers: Record<string, string> = {}) => {
      let seen: unknown;
      const app = new Hono();
      app.use('*', async (c: any, next) => { c.set('auth', auth); await next(); });
      app.post('/', (c) => { seen = boundHere(c); return c.text('ok'); });
      await app.request('/', { method: 'POST', body: '{}', headers });
      return seen;
    };
    expect(await reason({ role: 'org', orgId: 'org_a', scopes: ['sandbox:sbx_parent1'] })).toBe('sandbox_scoped_key');
    expect(await reason({ role: 'org', orgId: 'org_a' }, { 'Idempotency-Key': 'create-0001' })).toBe('idempotency_key');
    expect(await reason({ role: 'org', orgId: 'org_a', scopes: ['sandboxes:write'] })).toBeNull();
    expect(await reason({ role: 'org', orgId: 'org_a' })).toBeNull();
  });
  test('an ordinary request is not', async () => {
    const c = await callerOf();
    expect(c.inProcess).toBe(false);
    expect(c.orgId).toBe('org_a');
  });
});

describe('the switch (config.ts imageCreatesFollowPlacementEnabled)', () => {
  test('off by default; the org\'s own setting wins over the flag either way', () => {
    __setConfigValueForTest('limits.org_overrides', {});
    __setConfigValueForTest('flags.image_creates_follow_placement', false);
    expect(imageCreatesFollowPlacementEnabled('org_a')).toBe(false);
    __setConfigValueForTest('limits.org_overrides', { org_a: { imageCreatesFollowPlacement: true } });
    expect(imageCreatesFollowPlacementEnabled('org_a')).toBe(true);
    expect(imageCreatesFollowPlacementEnabled('org_b')).toBe(false);
    __setConfigValueForTest('flags.image_creates_follow_placement', true);
    __setConfigValueForTest('limits.org_overrides', { org_a: { imageCreatesFollowPlacement: false } });
    expect(imageCreatesFollowPlacementEnabled('org_a')).toBe(false);
    expect(imageCreatesFollowPlacementEnabled('org_b')).toBe(true);
    expect(imageCreatesFollowPlacementEnabled(null)).toBe(false);
    __setConfigValueForTest('flags.image_creates_follow_placement', false);
    __setConfigValueForTest('limits.org_overrides', {});
  });
  test('the override is patchable per org and must be a boolean', () => {
    expect(REGISTRY['flags.image_creates_follow_placement']?.default).toBe(false);
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('imageCreatesFollowPlacement')).toBe(true);
    const def = REGISTRY[K.ORG_OVERRIDES];
    expect(configValidationError(def, { org_a: { imageCreatesFollowPlacement: true } })).toBeNull();
    expect(configValidationError(def, { org_a: { imageCreatesFollowPlacement: 'yes' } })).toContain('imageCreatesFollowPlacement must be a boolean');
  });
});
