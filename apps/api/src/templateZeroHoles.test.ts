// A capture whose memory image has its all-zero page runs punched to holes
// (host-agent template_zero_holes.go): every restore's prefault then copies
// only the pages that hold something. Off by default: the org's
// templateZeroHoles wins over flags.template_zero_holes both ways, a platform
// template follows the flag, and the template.snapshot payload carries
// zeroHoles only when it is on, beside densify or compact (it is about the
// memory image, they are about the rootfs), so every other payload is main's.
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, templateZeroHolesEnabled, validateOrgOverrides } from './config';
import { statefulCfgFor, templateSnapshotPayload } from './seedBaker';
import { BROWSER_TEMPLATE } from './browsers/image';

afterEach(() => {
  __setConfigValueForTest('flags.template_zero_holes', undefined);
  __setConfigValueForTest('flags.template_compact', undefined);
  __setConfigValueForTest('flags.template_densify', undefined);
  __setConfigValueForTest('flags.browser_template_densify', undefined);
  __setConfigValueForTest('limits.org_overrides', {});
});

const cfg = (ownerOrgId: string | null) => ({ template: 'stateful', snapshotName: 'stateful-tpl_x', ownerOrgId });

test('off by default: the payload is what it was', () => {
  __setConfigValueForTest('limits.org_overrides', {});
  expect(templateZeroHolesEnabled('org_x')).toBe(false);
  expect(templateZeroHolesEnabled(null)).toBe(false);
  expect(templateZeroHolesEnabled(undefined)).toBe(false);
  expect(templateSnapshotPayload(cfg('org_x'), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x' });
  expect(templateSnapshotPayload(cfg(null), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x' });
});

test('the org setting wins over the flag both ways; a platform template follows the flag', () => {
  __setConfigValueForTest('limits.org_overrides', { on: { templateZeroHoles: true }, off: { templateZeroHoles: false } });
  __setConfigValueForTest('flags.template_zero_holes', false);
  expect(templateZeroHolesEnabled('on')).toBe(true);
  expect(templateZeroHolesEnabled('other')).toBe(false);
  expect(templateZeroHolesEnabled(null)).toBe(false);
  __setConfigValueForTest('flags.template_zero_holes', true);
  expect(templateZeroHolesEnabled('off')).toBe(false);
  expect(templateZeroHolesEnabled('other')).toBe(true);
  expect(templateZeroHolesEnabled(null)).toBe(true);
});

test('the override field is a boolean', () => {
  expect(validateOrgOverrides({ org_x: { templateZeroHoles: true } })).toBeNull();
  expect(validateOrgOverrides({ org_x: { templateZeroHoles: 'yes' } })).toContain('templateZeroHoles');
});

test('the payload asks for zeroHoles beside densify or compact, and never without the setting', () => {
  __setConfigValueForTest('limits.org_overrides', {
    zh: { templateZeroHoles: true },
    zhdense: { templateZeroHoles: true, templateDensify: true },
    zhcompact: { templateZeroHoles: true, templateCompact: true },
    compactonly: { templateCompact: true },
  });
  expect(templateSnapshotPayload(cfg('zh'), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x', zeroHoles: true });
  expect(templateSnapshotPayload(cfg('zhdense'), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x', densify: true, zeroHoles: true });
  expect(templateSnapshotPayload(cfg('zhcompact'), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x', compact: true, zeroHoles: true });
  expect(templateSnapshotPayload(cfg('compactonly'), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x', compact: true });
  expect(templateSnapshotPayload(cfg(null), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x' });
});

test('a platform browser template follows the flag, beside its kept page cache', () => {
  const browser = statefulCfgFor({
    id: 'tpl_browser', name: BROWSER_TEMPLATE, orgId: null, defaultCpu: 2, defaultRamMb: 2048, defaultDiskGb: 10,
    captureCondition: { cmd: 'test -f /run/pt-browser/warm', timeoutSec: 300 },
  });
  expect(templateSnapshotPayload(browser, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: browser.snapshotName, keepPageCache: true });
  __setConfigValueForTest('flags.template_zero_holes', true);
  expect(templateSnapshotPayload(browser, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: browser.snapshotName, keepPageCache: true, zeroHoles: true });
});
