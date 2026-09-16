import { expect, test } from 'bun:test';
import { assertSupportedBunRuntime, bunAtLeast, MIN_BUN_VERSION, parseBunVersion } from './bunRuntime';

test('the floor compares numerically, not lexically', () => {
  const cases: Array<[string, boolean]> = [
    ['1.4.2', true],
    ['1.4.3', true],
    ['1.4.10', true],
    ['1.5.0', true],
    ['2.0.0', true],
    ['10.0.0', true],
    ['1.4.2-canary.20260905', true],
    ['1.4.2+abcdef', true],
    ['v1.4.2', true],
    ['1.4.1', false],
    ['1.3.14', false],
    ['1.3.99', false],
    ['0.9.9', false],
    ['1.4', false],
    ['', false],
    ['garbage', false],
  ];
  for (const [actual, ok] of cases) expect([actual, bunAtLeast(MIN_BUN_VERSION, actual)]).toEqual([actual, ok]);
  expect(MIN_BUN_VERSION).toBe('1.4.2');
});

test('a version string is parsed to three integers or refused', () => {
  expect(parseBunVersion('1.4.10')).toEqual([1, 4, 10]);
  expect(parseBunVersion(' 1.4.2 ')).toEqual([1, 4, 2]);
  expect(parseBunVersion('1.4.x')).toBeNull();
  expect(parseBunVersion('99999999999999999999.0.0')).toBeNull();
});

test('below the floor boot throws with the install command', () => {
  expect(() => assertSupportedBunRuntime('1.3.14', {}, () => {})).toThrow(/1\.3\.14 is below the 1\.4\.2 floor.*bun-v1\.4\.2/);
  expect(() => assertSupportedBunRuntime('1.3.14', { PT_ALLOW_UNSUPPORTED_BUN: 'true' }, () => {})).toThrow();
  expect(() => assertSupportedBunRuntime('1.3.14', { PT_ALLOW_UNSUPPORTED_BUN: '0' }, () => {})).toThrow();
});

test('the escape hatch continues and warns loudly', () => {
  const warnings: string[] = [];
  expect(assertSupportedBunRuntime('1.3.14', { PT_ALLOW_UNSUPPORTED_BUN: '1' }, (m) => warnings.push(m))).toBe(false);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('WARNING');
  expect(warnings[0]).toContain('PT_ALLOW_UNSUPPORTED_BUN=1');
});

test("onUnsupported 'warn' continues below the floor without the escape hatch, and never warns above it", () => {
  const warnings: string[] = [];
  expect(assertSupportedBunRuntime('1.3.14', {}, (m) => warnings.push(m), { onUnsupported: 'warn' })).toBe(false);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatch(/WARNING Bun 1\.3\.14 is below the 1\.4\.2 floor/);
  expect(assertSupportedBunRuntime('1.4.2', {}, (m) => warnings.push(m), { onUnsupported: 'warn' })).toBe(true);
  expect(warnings).toHaveLength(1);
  // The default stays a refusal.
  expect(() => assertSupportedBunRuntime('1.3.14', {}, () => {}, {})).toThrow();
});

test('a supported runtime passes silently', () => {
  const warnings: string[] = [];
  expect(assertSupportedBunRuntime('1.4.2', {}, (m) => warnings.push(m))).toBe(true);
  expect(assertSupportedBunRuntime('1.5.0', { PT_ALLOW_UNSUPPORTED_BUN: '1' }, (m) => warnings.push(m))).toBe(true);
  expect(warnings).toHaveLength(0);
});

test('importing the module never runs the check', async () => {
  // The unit lane imports this file on whatever Bun CI runs; only boot enforces.
  const proc = Bun.spawn([process.execPath, '-e', `await import(${JSON.stringify(import.meta.dir + '/bunRuntime.ts')}); console.log('ok')`], {
    stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PT_ALLOW_UNSUPPORTED_BUN: '' },
  });
  expect((await new Response(proc.stdout).text()).trim()).toBe('ok');
  expect(await proc.exited).toBe(0);
});
