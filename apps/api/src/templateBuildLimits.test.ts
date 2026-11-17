// What a template build may cost the platform before it pays: an upload URL
// (up to 5 GiB in the platform bucket) and a derived template (baked on the
// shared builder VMs) need credit, and their sizes and waits are bounded.
import { test, expect, describe } from 'bun:test';
import { captureTimeoutSec, MAX_CAPTURE_TIMEOUT_S } from './seedBaker';
import { derivedSpecOverPlan, PRESIGN_PACE } from './api/templates';
import { orgSpecLimits } from './config';

describe('capture timeouts are clamped, never refused', () => {
  test('a normal value passes through', () => {
    expect(captureTimeoutSec(180)).toBe(180);
    expect(captureTimeoutSec(600)).toBe(600);
  });
  test('an hour, a year, or 2^31 seconds is held to the maximum', () => {
    for (const v of [3600, 31_536_000, 2 ** 31]) expect(captureTimeoutSec(v)).toBe(MAX_CAPTURE_TIMEOUT_S);
  });
  test('nonsense falls back to the 180 s default', () => {
    for (const v of [0, -5, NaN, 'x', null, undefined]) expect(captureTimeoutSec(v)).toBe(180);
  });
});

describe('a derive asks for sizes inside its plan', () => {
  const lim = orgSpecLimits('org_spec_probe');
  test('within the plan, or not asked: allowed', () => {
    expect(derivedSpecOverPlan('org_spec_probe', {})).toBeNull();
    expect(derivedSpecOverPlan('org_spec_probe', { default_cpu: lim.maxCpu, default_ram_mb: lim.maxRamMb, default_disk_gb: lim.maxDiskGb })).toBeNull();
  });
  test('over the plan: the field, the value and the cap', () => {
    expect(derivedSpecOverPlan('org_spec_probe', { default_ram_mb: lim.maxRamMb + 1 }))
      .toEqual({ field: 'default_ram_mb', value: lim.maxRamMb + 1, cap: lim.maxRamMb });
    expect(derivedSpecOverPlan('org_spec_probe', { default_cpu: lim.maxCpu + 1 })?.field).toBe('default_cpu');
    expect(derivedSpecOverPlan('org_spec_probe', { default_disk_gb: lim.maxDiskGb + 1 })?.field).toBe('default_disk_gb');
  });
});

test('the upload pace is far above any pipeline and still a bound', () => {
  expect(PRESIGN_PACE.burst).toBeGreaterThanOrEqual(20);
  expect(PRESIGN_PACE.ratePerS * 86_400).toBeLessThanOrEqual(5_000);
});

test('both routes check credit before anything is signed or looked up; admins are not held', async () => {
  const src = await Bun.file(new URL('./api/templates.ts', import.meta.url)).text();
  const presign = src.slice(src.indexOf(".post('/from-build/presign'"), src.indexOf(".post('/from-build',"));
  expect(presign.indexOf('buildCreditGate(c, auth)')).toBeGreaterThan(0);
  expect(presign.indexOf('buildCreditGate(c, auth)')).toBeLessThan(presign.indexOf('presignObjectUrl('));
  expect(presign.indexOf('rateCheck(`presign:${auth.orgId}`')).toBeLessThan(presign.indexOf('presignObjectUrl('));
  const derive = src.slice(src.indexOf(".post('/:id/derive'"));
  const parent = derive.indexOf('db.select().from(templates).where(eq(templates.id, parentId))');
  expect(derive.indexOf('buildCreditGate(c, auth)')).toBeGreaterThan(0);
  expect(derive.indexOf('buildCreditGate(c, auth)')).toBeLessThan(parent);
  expect(derive.indexOf('derivedSpecOverPlan(auth.orgId, body)')).toBeLessThan(parent);
  expect(derive.slice(0, parent)).toContain("if (auth.role !== 'admin') {");
  const baker = await Bun.file(new URL('./seedBaker.ts', import.meta.url)).text();
  const cfg = baker.slice(baker.indexOf('function statefulCfgFor('), baker.indexOf('function statefulCfgFor(') + 1500);
  expect(cfg).toContain('captureTimeoutSec(cc.http.timeoutSec ?? 180)');
  expect(cfg).toContain('captureTimeoutSec(cc.timeoutSec)');
});
