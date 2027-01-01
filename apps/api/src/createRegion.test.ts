// GET /v1/me's create_region and browser_create_region (createRegion.ts): where
// this caller's creates that name no region land, decided from the same inputs
// as the create paths (api/sandboxes.ts default template + landingRegionFor,
// api/browsers.ts browserRegion), with the real config and region map and a
// stand-in for the create's template lookup. The real lookup on Postgres:
// createRegion.int.test.ts.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { __setConfigValueForTest, K } from './config';
import { __resetOrgDefaultTemplateWarnings, defaultTemplateName } from './defaultTemplate';
import { createRegionsFor, imageCreateRegionOf, sandboxCreateRegion, type CreateRegionDeps } from './createRegion';

type Row = { id: string; orgId: string | null; state: string; name?: string; region?: string | null };
const ORG = 'org_create_region';
const org = { role: 'org', orgId: ORG, apiKeyId: 'key_1' } as any;

function deps(rows: Record<string, Row>, cpRegion = 'eu-west', extra: Partial<CreateRegionDeps> = {}) {
  const asked: string[] = [];
  const lookup = async (key: string) => { asked.push(key); return rows[key] ?? null; };
  return { deps: { lookup, cpRegion, readMs: 500, ...extra } as CreateRegionDeps, asked };
}

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest('flags.image_creates_follow_placement', false);
  __resetOrgDefaultTemplateWarnings();
});

describe('create_region: a sandbox create naming no region and no template', () => {
  test('the org\'s own default template in us-east, region granted: us-east (asked of the eu-west control plane)', async () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { defaultTemplate: 'us-default', regions: ['us-east'] } });
    const d = deps({ 'us-default': { id: 'tpl_us', orgId: ORG, state: 'ready', region: 'us-east' } });
    expect(await createRegionsFor(org, d.deps)).toEqual({ create_region: 'us-east' });
    expect(d.asked).toEqual(['us-default']);
  });

  test('a template pinned to a datacenter answers its public region', async () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { defaultTemplate: 'ams' } });
    const d = deps({ ams: { id: 'tpl_a', orgId: null, state: 'building', region: 'nl-ams' } }, 'us-east');
    expect(await sandboxCreateRegion(org, d.deps)).toBe('eu-west');
  });

  test('no org default: the environment\'s default template\'s region', async () => {
    const d = deps({ [defaultTemplateName()]: { id: 'tpl_base', orgId: null, state: 'ready', region: 'eu-west' } }, 'us-east');
    expect(await createRegionsFor(org, d.deps)).toEqual({ create_region: 'eu-west' });
    expect(d.asked).toEqual([defaultTemplateName()]);
  });

  test('a default template with no region, or none at all (the default image is built here): this control plane\'s region', async () => {
    expect(await sandboxCreateRegion(org, deps({ [defaultTemplateName()]: { id: 't', orgId: null, state: 'ready', region: null } }).deps)).toBe('eu-west');
    expect(await sandboxCreateRegion(org, deps({}).deps)).toBe('eu-west');
  });

  test('an org default that names nothing usable falls back to the environment default, as the create does', async () => {
    const w = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { defaultTemplate: 'theirs', regions: ['us-east'] } });
      const d = deps({
        theirs: { id: 'tpl_x', orgId: 'org_other', state: 'ready', region: 'us-east' },
        [defaultTemplateName()]: { id: 'tpl_base', orgId: null, state: 'ready', region: 'eu-west' },
      });
      expect(await sandboxCreateRegion(org, d.deps)).toBe('eu-west');
    } finally { w.mockRestore(); }
  });

  test('a GPU template is no default of a create without GPUs, so its region is not the answer', async () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { defaultTemplate: 'cuda', regions: ['us-east'] } });
    const cuda = { id: 'tpl_gpu', orgId: ORG, state: 'ready', name: 'cuda', region: 'us-east' };
    const base = { id: 'tpl_base', orgId: null, state: 'ready', name: 'pt-base', region: 'eu-west' };
    expect(await sandboxCreateRegion(org, deps({ cuda, [defaultTemplateName()]: base }).deps)).toBe('eu-west');
    expect(await sandboxCreateRegion(org, deps({ cuda, [defaultTemplateName()]: { ...cuda } }).deps)).toBe('eu-west');
  });

  test('a region the org may not use is left out: that create would be refused, not placed', async () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { defaultTemplate: 'us-default' } });
    const d = deps({ 'us-default': { id: 'tpl_us', orgId: ORG, state: 'ready', region: 'us-east' } });
    expect(await createRegionsFor(org, d.deps)).toEqual({});
  });

  test('a single-region deployment (no PT_REGION) and a template with no region: left out', async () => {
    expect(await createRegionsFor(org, deps({}, '').deps)).toEqual({});
  });

  test('a read that fails or takes longer than readMs: left out, never thrown', async () => {
    const failing = { lookup: async () => { throw new Error('db down'); }, cpRegion: 'eu-west', readMs: 500 } as CreateRegionDeps;
    expect(await createRegionsFor(org, failing)).toEqual({});
    const stalled = { lookup: () => new Promise<never>(() => {}), cpRegion: 'eu-west', readMs: 20 } as CreateRegionDeps;
    const t0 = performance.now();
    expect(await createRegionsFor(org, stalled)).toEqual({});
    expect(performance.now() - t0).toBeLessThan(400);
  });

  test('the bare operator token, a host key and a cache key get neither field, and nothing is read', async () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { browserRegion: 'us-east', regions: ['us-east'] } });
    for (const auth of [{ role: 'admin', orgId: ORG }, { role: 'host', orgId: ORG, hostId: 'h1' }, { role: 'cache', orgId: ORG }]) {
      const d = deps({});
      expect(await createRegionsFor(auth as any, d.deps)).toEqual({});
      expect(d.asked).toEqual([]);
    }
    // A signed-in operator acts in its active org, like any member.
    expect(await createRegionsFor({ role: 'admin', orgId: ORG, sessionId: 's1' } as any, deps({}).deps))
      .toEqual({ create_region: 'eu-west', browser_create_region: 'us-east' });
  });
});

describe('browser_create_region: a browser create naming no region', () => {
  test('the org\'s default browser region when it is granted', async () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { browserRegion: 'us-east', regions: ['us-east'] } });
    expect(await createRegionsFor(org, deps({}).deps)).toEqual({ create_region: 'eu-west', browser_create_region: 'us-east' });
  });

  test('left out without a default, with one the org may not use, or with one that is not a configured region', async () => {
    expect((await createRegionsFor(org, deps({}).deps)).browser_create_region).toBeUndefined();
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { browserRegion: 'us-east' } });
    expect((await createRegionsFor(org, deps({}).deps)).browser_create_region).toBeUndefined();
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { browserRegion: 'ap-south', regions: ['ap-south'] } });
    expect((await createRegionsFor(org, deps({}).deps)).browser_create_region).toBeUndefined();
  });
});

describe('image_create_region: an image create naming no region, only while the org\'s placement moves it', () => {
  const caller = { orgId: ORG, crossOrg: false, inProcess: false, proxied: false };
  const US = { 'us-default': { id: 'tpl_us', orgId: ORG, state: 'ready', region: 'us-east' } };
  const flagged = (extra: Record<string, unknown> = {}) =>
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { defaultTemplate: 'us-default', regions: ['us-east'], imageCreatesFollowPlacement: true, ...extra } });

  test('the org override on, its default template in us-east: us-east, beside create_region (asked of the eu-west control plane)', async () => {
    flagged();
    expect(await createRegionsFor(org, deps(US).deps, caller)).toEqual({ create_region: 'us-east', image_create_region: 'us-east' });
  });

  test('the global flag on, with no override, names it too; an override of false wins over the flag', async () => {
    __setConfigValueForTest('flags.image_creates_follow_placement', true);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { defaultTemplate: 'us-default', regions: ['us-east'] } });
    expect((await createRegionsFor(org, deps(US).deps, caller)).image_create_region).toBe('us-east');
    flagged({ imageCreatesFollowPlacement: false });
    expect((await createRegionsFor(org, deps(US).deps, caller)).image_create_region).toBeUndefined();
  });

  test('flag off (the default): left out, though create_region says us-east; such a create lands where it is received', async () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { defaultTemplate: 'us-default', regions: ['us-east'] } });
    expect(await createRegionsFor(org, deps(US).deps, caller)).toEqual({ create_region: 'us-east' });
  });

  test('left out without the request (no caller), for an in-process, forwarded or operator caller, and for a sandbox-scoped key', async () => {
    flagged();
    expect((await createRegionsFor(org, deps(US).deps)).image_create_region).toBeUndefined();
    for (const c of [{ ...caller, inProcess: true }, { ...caller, proxied: true }, { ...caller, crossOrg: true }]) {
      expect((await createRegionsFor(org, deps(US).deps, c)).image_create_region).toBeUndefined();
    }
    const scoped = { ...org, scopes: ['sandbox:sbx_parent1'] };
    expect(await imageCreateRegionOf(scoped, caller, deps(US).deps)).toBeNull();
  });

  test('left out on a deployment with no region of its own: it never moves a create', async () => {
    flagged();
    expect((await createRegionsFor(org, deps(US, '').deps, caller)).image_create_region).toBeUndefined();
  });

  test('both decisions share one template read per name', async () => {
    flagged();
    const d = deps(US);
    await createRegionsFor(org, d.deps, caller);
    expect(d.asked.filter((k) => k === 'us-default')).toHaveLength(1);
  });

  test('left out with no default template of the org\'s own, or one in a region the org may not use', async () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { regions: ['us-east'], imageCreatesFollowPlacement: true } });
    expect((await createRegionsFor(org, deps(US).deps, caller)).image_create_region).toBeUndefined();
    flagged({ regions: [] });
    expect((await createRegionsFor(org, deps(US).deps, caller)).image_create_region).toBeUndefined();
  });

  test('a decision slower than readMs, or one that throws, is left out and never holds the answer', async () => {
    flagged();
    const slow = deps(US, 'eu-west', { readMs: 20, imageRegion: () => new Promise((r) => setTimeout(() => r('us-east'), 200)) as any });
    const t0 = Date.now();
    // The slow image decision leaves out its own field only: create_region is still answered.
    expect(await createRegionsFor(org, slow.deps, caller)).toEqual({ create_region: 'us-east' });
    expect(Date.now() - t0).toBeLessThan(150);
    const broken = deps(US, 'eu-west', { imageRegion: () => Promise.reject(new Error('boom')) as any });
    expect(await createRegionsFor(org, broken.deps, caller)).toEqual({ create_region: 'us-east' });
  });
});
