// A compact-only capture (host-agent densify.go compact-wanted): the host keeps every
// hole and only rewrites the data contiguously, so it costs about no disk, where
// templateDensify fills up to 12 GiB of holes per capture per host. Off by default:
// the org's templateCompact wins over flags.template_compact both ways, a platform
// template follows the flag, and the template.snapshot payload carries compact only
// when it does not carry densify (densify wins), so every other payload is main's.
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, templateCompactEnabled, validateOrgOverrides } from './config';
import { statefulCfgFor, templateSnapshotPayload } from './seedBaker';
import { BROWSER_TEMPLATE } from './browsers/image';

afterEach(() => {
  __setConfigValueForTest('flags.template_compact', undefined);
  __setConfigValueForTest('flags.template_densify', undefined);
  __setConfigValueForTest('flags.browser_template_densify', undefined);
  __setConfigValueForTest('limits.org_overrides', {});
});

const cfg = (ownerOrgId: string | null) => ({ template: 'stateful', snapshotName: 'stateful-tpl_x', ownerOrgId });

test('off by default, for org and platform templates alike', () => {
  __setConfigValueForTest('limits.org_overrides', {});
  expect(templateCompactEnabled('org_x')).toBe(false);
  expect(templateCompactEnabled(null)).toBe(false);
  expect(templateCompactEnabled(undefined)).toBe(false);
  expect(templateSnapshotPayload(cfg('org_x'), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x' });
});

test('the org setting wins over the flag both ways; a platform template follows the flag', () => {
  __setConfigValueForTest('limits.org_overrides', { on: { templateCompact: true }, off: { templateCompact: false } });
  __setConfigValueForTest('flags.template_compact', false);
  expect(templateCompactEnabled('on')).toBe(true);
  expect(templateCompactEnabled('other')).toBe(false);
  expect(templateCompactEnabled(null)).toBe(false);
  __setConfigValueForTest('flags.template_compact', true);
  expect(templateCompactEnabled('off')).toBe(false);
  expect(templateCompactEnabled('other')).toBe(true);
  expect(templateCompactEnabled(null)).toBe(true);
});

test('the override field is a boolean', () => {
  expect(validateOrgOverrides({ org_x: { templateCompact: true } })).toBeNull();
  expect(validateOrgOverrides({ org_x: { templateCompact: 1 } })).toContain('templateCompact');
});

test('the payload asks for compact only, and only where densify is not asked', () => {
  __setConfigValueForTest('flags.template_compact', true);
  __setConfigValueForTest('limits.org_overrides', { dense: { templateDensify: true }, nocompact: { templateCompact: false } });
  expect(templateSnapshotPayload(cfg('org_x'), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x', compact: true });
  expect(templateSnapshotPayload(cfg(null), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x', compact: true });
  // densify wins: the host would densify under the caps and compact over them, as before.
  expect(templateSnapshotPayload(cfg('dense'), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x', densify: true });
  expect(templateSnapshotPayload(cfg('nocompact'), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x' });
});

test('a browser template asked to densify is not asked to compact; without its flag it compacts with the platform', () => {
  __setConfigValueForTest('flags.template_compact', true);
  const browser = statefulCfgFor({
    id: 'tpl_browser', name: BROWSER_TEMPLATE, orgId: null, defaultCpu: 2, defaultRamMb: 2048, defaultDiskGb: 10,
    captureCondition: { cmd: 'test -f /run/pt-browser/warm', timeoutSec: 300 },
  });
  __setConfigValueForTest('flags.browser_template_densify', true);
  expect(templateSnapshotPayload(browser, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: browser.snapshotName, keepPageCache: true, densify: true });
  __setConfigValueForTest('flags.browser_template_densify', false);
  expect(templateSnapshotPayload(browser, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: browser.snapshotName, keepPageCache: true, compact: true });
});
