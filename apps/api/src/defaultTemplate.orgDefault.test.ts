// One org's own default template: the setting's shape (config.ts
// validateOrgOverrides, the validator the admin PATCH runs on the final map),
// its reader (orgDefaultTemplate), and the resolver the create route calls
// (defaultTemplate.ts resolveOrgDefaultTemplate). The create itself, on real
// Postgres: api/sandboxes.org-default-template.int.test.ts.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { __setConfigValueForTest, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, orgDefaultTemplate, REGISTRY } from './config';
import { __resetOrgDefaultTemplateWarnings, resolveOrgDefaultTemplate } from './defaultTemplate';

const check = (v: unknown) => configValidationError(REGISTRY[K.ORG_OVERRIDES], v);

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __resetOrgDefaultTemplateWarnings();
});

describe('the setting', () => {
  test('is patchable, and takes a template name', () => {
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('defaultTemplate')).toBe(true);
    for (const name of ['node-22', 'pt-base', 'Kortix.Computer_v2', 'a', 'x'.repeat(128), 'tpl_01ABC']) {
      expect([name, check({ org_a: { defaultTemplate: name } })]).toEqual([name, null]);
    }
    expect(check({ org_a: { defaultTemplate: 'node-22', tier: 'pro', maxCpu: 4 } })).toBeNull();
  });

  test('refuses empty, whitespace, too long, and anything not a string', () => {
    for (const bad of ['', ' ', 'node 22', ' node', 'node\t22', 'node\n', 'x'.repeat(129), 'node/22', 'node:22', 42, true, null, ['node'], {}]) {
      expect([JSON.stringify(bad), check({ org_a: { defaultTemplate: bad } })])
        .toEqual([JSON.stringify(bad), expect.stringContaining('defaultTemplate must be a template name')]);
    }
  });

  test('has no "*" entry: the map takes org ids only', () => {
    expect(check({ '*': { defaultTemplate: 'node-22' } })).toContain('org id must match');
  });
});

describe('the reader', () => {
  test('the org\'s own entry only; null for every other org and when unset', () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { defaultTemplate: 'node-22' }, org_b: { tier: 'pro' } });
    expect(orgDefaultTemplate('org_a')).toBe('node-22');
    expect(orgDefaultTemplate('org_b')).toBeNull();
    expect(orgDefaultTemplate('org_c')).toBeNull();
    expect(orgDefaultTemplate(null)).toBeNull();
    expect(orgDefaultTemplate(undefined)).toBeNull();
    expect(orgDefaultTemplate('')).toBeNull();
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
    expect(orgDefaultTemplate('org_a')).toBeNull();
  });
});

describe('the resolver', () => {
  type Row = { id: string; orgId: string | null; state: string };
  const lookupOf = (rows: Record<string, Row>) => {
    const asked: string[] = [];
    const fn = async (key: string) => { asked.push(key); return rows[key] ?? null; };
    return Object.assign(fn, { asked });
  };
  const quiet = () => spyOn(console, 'warn').mockImplementation(() => {});

  test('no setting: no lookup, null (the create keeps the environment default)', async () => {
    const lookup = lookupOf({});
    expect(await resolveOrgDefaultTemplate('org_a', null, lookup)).toBeNull();
    expect(lookup.asked).toEqual([]);
  });

  test('a global row or the org\'s own, ready or building, is the default', async () => {
    const global = { id: 'tpl_g', orgId: null, state: 'ready' };
    const own = { id: 'tpl_o', orgId: 'org_a', state: 'building' };
    expect(await resolveOrgDefaultTemplate('org_a', 'node-22', lookupOf({ 'node-22': global }))).toBe(global);
    expect(await resolveOrgDefaultTemplate('org_a', 'mine', lookupOf({ mine: own }))).toBe(own);
  });

  test('another org\'s row, a dead row, or nothing: null, whatever the lookup returned', async () => {
    const w = quiet();
    try {
      for (const row of [{ id: 'tpl_x', orgId: 'org_other', state: 'ready' }, { id: 'tpl_f', orgId: null, state: 'failed' }, undefined]) {
        __resetOrgDefaultTemplateWarnings();
        expect(await resolveOrgDefaultTemplate('org_a', 'node-22', lookupOf(row ? { 'node-22': row } : {}))).toBeNull();
      }
      expect(w.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringContaining('another org\'s'), expect.stringContaining('state failed'), expect.stringContaining('none found'),
      ]);
    } finally { w.mockRestore(); }
  });

  test('a miss is logged at most once a minute per org', async () => {
    const w = quiet();
    try {
      let t = 1_000_000;
      const now = () => t;
      const miss = lookupOf({});
      for (let i = 0; i < 5; i++) await resolveOrgDefaultTemplate('org_a', 'typo', miss, now);
      await resolveOrgDefaultTemplate('org_b', 'typo', miss, now);
      expect(w.mock.calls.length).toBe(2);
      t += 59_999;
      await resolveOrgDefaultTemplate('org_a', 'typo', miss, now);
      expect(w.mock.calls.length).toBe(2);
      t += 1;
      await resolveOrgDefaultTemplate('org_a', 'typo', miss, now);
      expect(w.mock.calls.length).toBe(3);
      expect(String(w.mock.calls[0]![0])).toContain('[default-template] org org_a');
    } finally { w.mockRestore(); }
  });
});
