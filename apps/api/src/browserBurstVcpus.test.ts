// Browser burst vCPUs (limits.org_overrides[org].browserBurstVcpus, off for every org until granted): which
// captures the seed baker takes for a granted org's browsers, and which grant a create of each template reads.
// The create route's payloads are api/sandboxes.burstVcpus.int.test.ts's; the host side is cpu_burst_test.go's.
//
// Run: cd apps/api && bun test ./src/browserBurstVcpus.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  __setConfigValueForTest, BROWSER_BURST_VCPUS_MIN, browserBurstOrgs, browserBurstVcpusFor, configValidationError, K,
  ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, SANDBOX_BURST_VCPUS_MAX,
} from './config';
import {
  allBurstSnapshotConfigs, browserBurstSnapshotConfigs, burstColdPayloadFor, burstVcpusForTemplate, isPlatformBrowserTemplate,
  statefulCfgFor, templateSnapshotPayload,
} from './seedBaker';
import { BROWSER_KINDS, browserSpec } from './browsers/image';

afterEach(() => { __setConfigValueForTest(K.ORG_OVERRIDES, undefined); });

const HEADLESS = BROWSER_KINDS.headless.template, HEADFUL = BROWSER_KINDS.headful.template;
const tpl = (id: string, name: string, orgId: string | null, defaultCpu = 2) =>
  ({ id, name, orgId, defaultCpu, defaultRamMb: defaultCpu * 1024, defaultDiskGb: 10, captureCondition: { cmd: 'true' } });

test('off for every org until granted; only a whole number from 3 to 8 is a grant', () => {
  expect(browserBurstVcpusFor('org_a')).toBe(0);
  expect(browserBurstVcpusFor(null)).toBe(0);
  expect(browserBurstOrgs()).toEqual([]);
  __setConfigValueForTest(K.ORG_OVERRIDES, {
    org_on: { browserBurstVcpus: 4 },
    org_big4: { browserBurstVcpus: 8, browserVcpu: 4 },
    org_two: { browserBurstVcpus: 2 }, // a browser's own size: nothing to burst to
    org_nine: { browserBurstVcpus: SANDBOX_BURST_VCPUS_MAX + 1 },
    org_sbx: { sandboxBurstVcpus: 4 }, // the sandbox grant is not a browser grant
  });
  expect(browserBurstVcpusFor('org_on')).toBe(4);
  expect(browserBurstVcpusFor('org_big4')).toBe(8);
  for (const o of ['org_two', 'org_nine', 'org_sbx', 'org_x']) expect([o, browserBurstVcpusFor(o)]).toEqual([o, 0]);
  expect(browserBurstOrgs()).toEqual([
    { orgId: 'org_on', vcpus: 4, browserVcpu: 2 },
    { orgId: 'org_big4', vcpus: 8, browserVcpu: 4 },
  ]);
});

test('the override is a patchable whole number; the PATCH refuses one the resolver reads as off', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserBurstVcpus')).toBe(true);
  expect(BROWSER_BURST_VCPUS_MIN).toBe(3);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { browserBurstVcpus: 4 } })).toBeNull();
  for (const bad of [-1, 'four', 2.5]) {
    expect(configValidationError(def, { org_a: { browserBurstVcpus: bad } })).toContain('browserBurstVcpus must be a whole number');
  }
  const src = readFileSync(join(import.meta.dir, 'config.ts'), 'utf8');
  const patch = src.slice(src.indexOf('export async function patchOrgOverride('));
  expect(patch).toContain('v < BROWSER_BURST_VCPUS_MIN || v > SANDBOX_BURST_VCPUS_MAX');
  // The storm gate's description names the browser grant: browser creates are counted in the same storm.
  expect(REGISTRY[K.SANDBOX_BURST_STORM_CREATES]?.description).toContain('browserBurstVcpus');
});

test('a granted org gets a burst capture of the current platform browser templates at its browser size only', () => {
  const size4 = browserSpec('headless', 4).template, size4Headful = browserSpec('headful', 4).template;
  const rows = [
    tpl('tpl_headless', HEADLESS, null),
    tpl('tpl_headful', HEADFUL, null),
    tpl('tpl_prev', 'browser-00000000-00000000', null), // a previous recipe: restores its plain capture
    tpl('tpl_live', 'live-browser-us-en-bare-00000000', null), // a live image: never
    tpl('tpl_named', HEADLESS, 'org_c'), // an org's template named like the current one: never
    tpl('tpl_4', size4, null, 4),
    tpl('tpl_4h', size4Headful, null, 4),
    tpl('tpl_node', 'node22-us', null, 1),
  ];
  const got = browserBurstSnapshotConfigs(rows, [{ orgId: 'org_b', vcpus: 4, browserVcpu: 2 }], statefulCfgFor);
  expect([...got.keys()].sort()).toEqual(['stateful-tpl_headful-vcpu4', 'stateful-tpl_headless-vcpu4']);
  const c = got.get('stateful-tpl_headless-vcpu4')!;
  // Captured at 4, matched and charged at the browser's own 2, the same global template (its name kept).
  expect([c.vcpus, c.cpu, c.ramMb, c.templateId, c.template, c.stateful, c.ownerOrgId]).toEqual([4, 2, 2048, 'tpl_headless', HEADLESS, true, null]);
  // Baked as the plain browser capture is: its page cache kept (the restored browser's fast Chromium start).
  expect(templateSnapshotPayload(c, 'sbx_builder')).toMatchObject({ templateName: 'stateful-tpl_headless-vcpu4', keepPageCache: true });
  // No grant, no capture; a 4 vCPU browser org at 8 gets its own size's templates; two orgs at one N share one.
  expect(browserBurstSnapshotConfigs(rows, [], statefulCfgFor).size).toBe(0);
  const mixed = browserBurstSnapshotConfigs(rows, [
    { orgId: 'org_b', vcpus: 4, browserVcpu: 2 },
    { orgId: 'org_d', vcpus: 4, browserVcpu: 2 },
    { orgId: 'org_e', vcpus: 8, browserVcpu: 4 },
    { orgId: 'org_f', vcpus: 4, browserVcpu: 4 }, // not above its 4 vCPU browser: nothing
  ], statefulCfgFor);
  expect([...mixed.keys()].sort()).toEqual([
    'stateful-tpl_4-vcpu8', 'stateful-tpl_4h-vcpu8', 'stateful-tpl_headful-vcpu4', 'stateful-tpl_headless-vcpu4',
  ]);
});

test('the bake set is the sandbox grants\' and the browser grants\' captures, one per name', () => {
  const rows = [tpl('tpl_headless', HEADLESS, null), tpl('tpl_node', 'node22-us', null, 1), tpl('tpl_own', 'mine', 'org_s', 1)];
  const cfgOf = (t: any) => statefulCfgFor(t);
  expect(allBurstSnapshotConfigs(rows, cfgOf).size).toBe(0);
  __setConfigValueForTest(K.ORG_OVERRIDES, {
    org_s: { sandboxBurstVcpus: 4, defaultTemplate: 'node22-us' },
    org_b: { browserBurstVcpus: 4 },
  });
  expect([...allBurstSnapshotConfigs(rows, cfgOf).keys()].sort())
    .toEqual(['stateful-tpl_headless-vcpu4', 'stateful-tpl_node-vcpu4', 'stateful-tpl_own-vcpu4']);
  // The sandbox grant alone never bakes a browser template's burst capture, not even as its default template
  // (no create of it would read that grant: burstVcpusForTemplate).
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_s: { sandboxBurstVcpus: 4, defaultTemplate: HEADLESS } });
  expect([...allBurstSnapshotConfigs(rows, cfgOf).keys()]).toEqual(['stateful-tpl_own-vcpu4']);
});

test('the warm pool key changes with the browser grant, and only for a granted org', async () => {
  const { poolClass } = await import('./browsers/warmPool');
  const b = { kind: 'headless' as const, country: null };
  const plain = poolClass('org_b', b, 'tpl_headless', 'fr-par');
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_b: { browserBurstVcpus: 4 }, org_x: { tier: 'pro' } });
  const granted = poolClass('org_b', b, 'tpl_headless', 'fr-par');
  expect(granted).not.toBe(plain);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_b: { browserBurstVcpus: 8 } });
  expect(poolClass('org_b', b, 'tpl_headless', 'fr-par')).not.toBe(granted);
  // An org without it keeps the key it had.
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  const other = poolClass('org_x', b, 'tpl_headless', 'fr-par');
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_b: { browserBurstVcpus: 4 } });
  expect(poolClass('org_x', b, 'tpl_headless', 'fr-par')).toBe(other);
});

test('a platform browser template takes the browser grant, every other template the sandbox grant', () => {
  const headless = { name: HEADLESS, orgId: null }, headful = { name: HEADFUL, orgId: null };
  const live = { name: 'live-browser-us-en-bare-00000000', orgId: null }, sized = { name: browserSpec('headless', 4).template, orgId: null };
  const named = { name: HEADLESS, orgId: 'org_c' }, node = { name: 'node22-us', orgId: null };
  for (const t of [headless, headful, live, sized]) expect([t.name, isPlatformBrowserTemplate(t)]).toEqual([t.name, true]);
  for (const t of [named, node, { name: null, orgId: null }]) expect([t.name, isPlatformBrowserTemplate(t)]).toEqual([t.name, false]);
  __setConfigValueForTest(K.ORG_OVERRIDES, {
    org_both: { sandboxBurstVcpus: 8, browserBurstVcpus: 4 },
    org_sbx: { sandboxBurstVcpus: 4 },
    org_br: { browserBurstVcpus: 4 },
  });
  expect(burstVcpusForTemplate('org_both', headless)).toBe(4);
  expect(burstVcpusForTemplate('org_both', node)).toBe(8);
  expect(burstVcpusForTemplate('org_both', named)).toBe(8);
  // The cross-grant case: an org with the sandbox grant only never bursts a browser, whoever baked its capture.
  expect(burstVcpusForTemplate('org_sbx', headless)).toBe(0);
  expect(burstVcpusForTemplate('org_sbx', node)).toBe(4);
  expect(burstVcpusForTemplate('org_br', headful)).toBe(4);
  expect(burstVcpusForTemplate('org_br', node)).toBe(0);
  expect(burstVcpusForTemplate('org_br', null)).toBe(0);
  // A cold boot asks for the same grant, only above the asked cpu, for a microVM without GPUs.
  expect(burstColdPayloadFor('org_br', headless, 2, 0)).toEqual({ cpuMax: 4 });
  expect(burstColdPayloadFor('org_br', headless, 4, 0)).toEqual({});
  expect(burstColdPayloadFor('org_br', headless, 2, 1)).toEqual({});
  expect(burstColdPayloadFor('org_br', node, 1, 0)).toEqual({});
  expect(burstColdPayloadFor('org_sbx', headless, 2, 0)).toEqual({});
  expect(burstColdPayloadFor('org_sbx', node, 1, 0, 'microvm')).toEqual({ cpuMax: 4 });
  expect(burstColdPayloadFor('org_sbx', node, 1, 0, 'cell')).toEqual({});
});
