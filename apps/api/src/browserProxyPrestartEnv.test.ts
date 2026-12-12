// flags.browser_proxy_prestart (default off) puts PROXY_PRESTART_ENV in the env of a platform browser
// template's builder only (seedBaker.ts templateSnapshotBuilderEnv): its CDP proxy is then parked in the image.
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest } from './config';
import { statefulCfgFor, templateSnapshotBuilderEnv } from './seedBaker';
import { BROWSER_TEMPLATE, HEADFUL_TEMPLATE, PROXY_PRESTART_ENV } from './browsers/image';

const row = (name: string, orgId: string | null, captureEnv: Record<string, string> = { PT_BROWSER_CAPTURE: '1' }) => ({
  id: `tpl_${name.replace(/[^a-z0-9]/g, '').slice(0, 12)}`, name, orgId,
  defaultCpu: 2, defaultRamMb: 2048, defaultDiskGb: 10, captureCondition: { cmd: 'true', timeoutSec: 300 }, captureEnv,
});

afterEach(() => __setConfigValueForTest('flags.browser_proxy_prestart', undefined));

test('off by default: a browser builder boots with exactly its capture env', () => {
  const cfg = statefulCfgFor(row(BROWSER_TEMPLATE, null));
  expect(templateSnapshotBuilderEnv(cfg)).toEqual({ PT_BROWSER_CAPTURE: '1' });
});

test('on: both browser kinds prestart their proxy; an org template and a non-browser template do not', () => {
  __setConfigValueForTest('flags.browser_proxy_prestart', true);
  for (const name of [BROWSER_TEMPLATE, HEADFUL_TEMPLATE]) {
    expect(templateSnapshotBuilderEnv(statefulCfgFor(row(name, null)))).toEqual({ PT_BROWSER_CAPTURE: '1', [PROXY_PRESTART_ENV]: '1' });
  }
  for (const cfg of [statefulCfgFor(row(BROWSER_TEMPLATE, 'org_tenant')), statefulCfgFor(row('pt-base', null, { FOO: 'bar' }))]) {
    expect(templateSnapshotBuilderEnv(cfg)).not.toHaveProperty(PROXY_PRESTART_ENV);
  }
});

test('the builder create sends templateSnapshotBuilderEnv', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(import.meta.dir, 'seedBaker.ts'), 'utf8');
  expect(src).toContain('envVars: templateSnapshotBuilderEnv(cfg),');
});
