// Densifying a template capture on the host is an org setting, off by default
// (owner, 2026-12-05: no default behaviour change). The org's own
// templateDensify wins over flags.template_densify both ways; a platform
// template (no org) follows the flag. seedBaker puts the answer in the
// template.snapshot payload; host-agent densifies only when it is true.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setConfigValueForTest, templateDensifyEnabled, validateOrgOverrides } from './config';

test('off by default, for org and platform templates alike', () => {
  __setConfigValueForTest('limits.org_overrides', {});
  __setConfigValueForTest('flags.template_densify', undefined);
  expect(templateDensifyEnabled('org_x')).toBe(false);
  expect(templateDensifyEnabled(null)).toBe(false);
  expect(templateDensifyEnabled(undefined)).toBe(false);
});

test('the org setting wins over the flag both ways; a platform template follows the flag', () => {
  __setConfigValueForTest('limits.org_overrides', { on: { templateDensify: true }, off: { templateDensify: false } });
  __setConfigValueForTest('flags.template_densify', false);
  expect(templateDensifyEnabled('on')).toBe(true);
  expect(templateDensifyEnabled('other')).toBe(false);
  expect(templateDensifyEnabled(null)).toBe(false);
  __setConfigValueForTest('flags.template_densify', true);
  expect(templateDensifyEnabled('off')).toBe(false);
  expect(templateDensifyEnabled('other')).toBe(true);
  expect(templateDensifyEnabled(null)).toBe(true);
  __setConfigValueForTest('flags.template_densify', undefined);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('the override field is a boolean', () => {
  expect(validateOrgOverrides({ org_x: { templateDensify: true } })).toBeNull();
  expect(validateOrgOverrides({ org_x: { templateDensify: 1 } })).toContain('templateDensify');
});

test('the seed baker asks for densify only through the resolver', () => {
  const src = readFileSync(join(import.meta.dir, 'seedBaker.ts'), 'utf8');
  const at = src.indexOf('op: "template.snapshot"');
  expect(at).toBeGreaterThan(0);
  expect(src.slice(at, at + 200)).toContain('payload: templateSnapshotPayload(cfg, builderId)');
  const fn = src.slice(src.indexOf('export function templateSnapshotPayload('));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  expect(body).toContain('const densify = templateDensifyEnabled(cfg.ownerOrgId) || (keepsPageCache(cfg) && browserTemplateDensifyEnabled());');
  expect(body).toContain('...(densify ? { densify: true as const } : {}),');
});

// Review of #4066: the payload always carried densify:false. Off, it is now
// byte-for-byte main's ({ sandboxId, templateName }); on, it adds densify:true.
test('the template.snapshot payload is main\'s unless densify is on', async () => {
  const { templateSnapshotPayload } = await import('./seedBaker');
  __setConfigValueForTest('limits.org_overrides', { on: { templateDensify: true } });
  __setConfigValueForTest('flags.template_densify', undefined);
  const mainPayload = JSON.stringify({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x' });
  const cfg = (ownerOrgId: string | null) => ({ template: 'stateful', snapshotName: 'stateful-tpl_x', ownerOrgId });
  expect(JSON.stringify(templateSnapshotPayload(cfg('org_other'), 'sbx_b'))).toBe(mainPayload);
  expect(JSON.stringify(templateSnapshotPayload(cfg(null), 'sbx_b'))).toBe(mainPayload);
  expect(templateSnapshotPayload(cfg('on'), 'sbx_b')).toEqual({ sandboxId: 'sbx_b', templateName: 'stateful-tpl_x', densify: true });
  __setConfigValueForTest('limits.org_overrides', {});
});
