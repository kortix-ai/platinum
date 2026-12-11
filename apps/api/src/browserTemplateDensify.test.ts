// The platform browser templates get a dense rootfs only through their own flag.
//
// Browser templates have no org, so an org's templateDensify never reached them,
// and the platform-wide flags.template_densify would densify every org's captures
// too. Prod 2026-12-11: the headless template rootfs had 2,338 extents and one
// reflink took 144 ms (4 ms dense); a browser burst on one us-east host queued its
// restores to clone= p95 1,727 ms. flags.browser_template_densify (default off)
// adds densify to the template.snapshot payload of the browser templates only.
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, browserTemplateDensifyEnabled } from './config';
import { statefulCfgFor, templateSnapshotPayload } from './seedBaker';
import { BROWSER_TEMPLATE, HEADFUL_TEMPLATE } from './browsers/image';

const row = (name: string, orgId: string | null) => ({
  id: `tpl_${name.replace(/[^a-z0-9]/g, '').slice(0, 12)}`, name, orgId,
  defaultCpu: 2, defaultRamMb: 2048, defaultDiskGb: 10,
  captureCondition: { cmd: 'test -f /run/pt-browser/warm', timeoutSec: 300 },
});

afterEach(() => {
  __setConfigValueForTest('flags.browser_template_densify', undefined);
  __setConfigValueForTest('flags.template_densify', undefined);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('off by default: a browser capture asks for no densify', () => {
  __setConfigValueForTest('flags.browser_template_densify', undefined);
  expect(browserTemplateDensifyEnabled()).toBe(false);
  const cfg = statefulCfgFor(row(BROWSER_TEMPLATE, null));
  expect(templateSnapshotPayload(cfg, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: cfg.snapshotName, keepPageCache: true });
});

test('on: both browser kinds ask for densify, and nothing else does', () => {
  __setConfigValueForTest('flags.browser_template_densify', true);
  expect(browserTemplateDensifyEnabled()).toBe(true);
  for (const name of [BROWSER_TEMPLATE, HEADFUL_TEMPLATE]) {
    const cfg = statefulCfgFor(row(name, null));
    expect(templateSnapshotPayload(cfg, 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: cfg.snapshotName, keepPageCache: true, densify: true });
  }
  // An org's template named like a browser template, an org's own template and a
  // platform template that is not a browser keep their payload.
  for (const cfg of [statefulCfgFor(row(BROWSER_TEMPLATE, 'org_tenant')), statefulCfgFor(row('my-agent', 'org_tenant')), statefulCfgFor(row('pt-base', null))]) {
    expect(templateSnapshotPayload(cfg, 'sbx_b')).not.toHaveProperty('densify');
  }
});

test('an org that turned densify off does not stop the platform browser templates', () => {
  __setConfigValueForTest('flags.browser_template_densify', true);
  __setConfigValueForTest('limits.org_overrides', { org_tenant: { templateDensify: false } });
  const cfg = statefulCfgFor(row(BROWSER_TEMPLATE, null));
  expect(templateSnapshotPayload(cfg, 'sbx_b')).toHaveProperty('densify', true);
});
