// One org's browser size (config.ts browserVcpuFor, browsers/image.ts browserSpec): browserVcpu 4 in
// limits.org_overrides gives the org 4 vCPU, 4 GiB browsers on their own template; every other org's
// stay 2 vCPU, 2 GiB, on the template they had (its name, and so its build, unchanged).
import { afterEach, describe, expect, test } from 'bun:test';
import {
  __setConfigValueForTest, BROWSER_RAM_MB_PER_VCPU, browserVcpu4Anywhere, browserVcpuFor, patchOrgOverride, validateOrgOverrides,
} from './config';
import {
  ALL_BROWSER_TEMPLATE_PREFIXES, BROWSER_KINDS, BROWSER_SANDBOX, BROWSER_TEMPLATE, BROWSER_TEMPLATE_BUILD, BROWSER_TEMPLATE_PREFIXES,
  HEADFUL_TEMPLATE, HEADFUL_TEMPLATE_PREFIXES, browserSpec, kindOfTemplate,
} from './browsers/image';

afterEach(() => { __setConfigValueForTest('limits.org_overrides', undefined); });

describe('the size an org gets', () => {
  test('4 when its override says 4, else 2; any org with 4 makes the 4 vCPU templates wanted', () => {
    __setConfigValueForTest('limits.org_overrides', { big: { browserVcpu: 4 }, two: { browserVcpu: 2 }, odd: { browserVcpu: 8 } });
    expect(['big', 'two', 'odd', 'nobody'].map(browserVcpuFor)).toEqual([4, 2, 2, 2]);
    expect(browserVcpu4Anywhere()).toBe(true);
    __setConfigValueForTest('limits.org_overrides', { two: { browserVcpu: 2 } });
    expect(browserVcpu4Anywhere()).toBe(false);
  });

  test('the stored map types it; the admin PATCH takes 2 or 4, and 4 only with per-sandbox caps that fit it', async () => {
    expect(validateOrgOverrides({ o: { browserVcpu: 4 } })).toBeNull();
    for (const bad of ['4', 0, 2.5, true]) expect(validateOrgOverrides({ o: { browserVcpu: bad } })).toContain('browserVcpu');
    for (const v of [3, 8, 1, '4', 2.5]) {
      await expect(patchOrgOverride('org_x', { set: { browserVcpu: v } }, 'test')).rejects.toThrow('set.browserVcpu must be 2 or 4');
    }
    expect(BROWSER_RAM_MB_PER_VCPU).toBe(BROWSER_SANDBOX.ram_mb / BROWSER_SANDBOX.cpu);
  });
});

describe('a size\'s template', () => {
  test('the default size is the template every browser had: same name, same build', () => {
    expect(browserSpec('headless')).toBe(BROWSER_KINDS.headless);
    expect(browserSpec('headless', 2).template).toBe(BROWSER_TEMPLATE);
    expect(browserSpec('headful', 2).template).toBe(HEADFUL_TEMPLATE);
    expect(browserSpec('headless', 2).build).toBe(BROWSER_TEMPLATE_BUILD);
  });

  test('4 vCPU: its own template, the same recipe at 4 vCPU and 4 GiB, captured at that size', () => {
    for (const kind of ['headless', 'headful'] as const) {
      const two = browserSpec(kind, 2), four = browserSpec(kind, 4);
      expect(four.sandbox).toEqual({ cpu: 4, ram_mb: 4096, disk_gb: two.sandbox.disk_gb });
      expect(four.template).not.toBe(two.template);
      expect(four.template.startsWith(`vcpu4-${two.prefixes[0]}`)).toBe(true);
      const { name: n4, default_cpu: c4, default_ram_mb: r4, ...rest4 } = four.build as Record<string, unknown>;
      const { name: n2, default_cpu: c2, default_ram_mb: r2, ...rest2 } = two.build as Record<string, unknown>;
      expect([n4, c4, r4, n2, c2, r2]).toEqual([four.template, 4, 4096, two.template, 2, 2048]);
      // Everything else the same: the image, its steps, the supervisor, the capture.
      expect(rest4).toEqual(rest2);
      expect(kindOfTemplate(four.template)).toBe(kind);
    }
  });

  test('no default-size lookup ever takes a 4 vCPU template (its "previous" by prefix), nor the other way round', () => {
    const like = (prefix: string, name: string) => name.startsWith(prefix);
    for (const kind of ['headless', 'headful'] as const) {
      const four = browserSpec(kind, 4).template;
      for (const p of [...BROWSER_TEMPLATE_PREFIXES, ...HEADFUL_TEMPLATE_PREFIXES]) expect([p, like(p, four)]).toEqual([p, false]);
      for (const p of browserSpec(kind, 4).prefixes) expect([BROWSER_TEMPLATE, HEADFUL_TEMPLATE].some((n) => like(p, n))).toBe(false);
      // Still a browser template wherever one is recognized (the seed baker's page cache).
      expect(ALL_BROWSER_TEMPLATE_PREFIXES.some((p) => like(p, four))).toBe(true);
    }
  });
});
