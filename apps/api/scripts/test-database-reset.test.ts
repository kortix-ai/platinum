import { expect, test } from 'bun:test';
import { testDatabaseResetPlan } from './test-database-reset';

const template = 'postgres://guard:guard-only@fixture.invalid:5432/platinum_test';
const target = `${template}_w1`;
const plan = (templateUrl = template, targetUrl = target) => testDatabaseResetPlan({
  TEST_DATABASE_TEMPLATE_URL: templateUrl,
  DATABASE_URL: targetUrl,
});

test('reset requires explicit template and target, never a default database', () => {
  for (const env of [{}, { DATABASE_URL: target }, { TEST_DATABASE_TEMPLATE_URL: template },
    { DATABASE_URL: target, TEST_DATABASE_TEMPLATE_URL: '' }]) {
    expect(() => testDatabaseResetPlan(env)).toThrow('both required');
  }
});

test('only four exactly derived slots are destructive targets; admin stays on postgres', () => {
  for (let slot = 1; slot <= 4; slot++) {
    const result = plan(template, `${template}_w${slot}`);
    expect(result.templateDatabase).toBe('platinum_test');
    expect(result.slotDatabase).toBe(`platinum_test_w${slot}`);
    expect(result.adminUrl.pathname).toBe('/postgres');
  }
  for (const name of ['platinum_test', 'postgres', 'personal', 'platinum_test_w0',
    'platinum_test_w5', 'platinum_test_w01', 'platinum_test_w1_extra', 'platinum_test_other_w1']) {
    expect(() => plan(template, target.replace('platinum_test_w1', name))).toThrow('Target must be exactly');
  }
});

test('template namespace and identifier bounds cannot authorize unrelated databases', () => {
  for (const name of ['postgres', 'platinum', 'test', 'platinum_testing', 'Platinum_test',
    'platinum_test_w1', 'platinum_test_w99', 'platinum_test_', 'platinum_test__other',
    'platinum_test;drop', 'platinum_test%2fother', `platinum_test_${'a'.repeat(48)}`]) {
    const url = template.replace('platinum_test', name);
    expect(() => plan(url, `${url}_w1`)).toThrow('Template must be a bounded');
  }
  const longest = template.replace('platinum_test', `platinum_test_${'a'.repeat(46)}`);
  expect(plan(longest, `${longest}_w4`).slotDatabase).toHaveLength(63);
});

test('a valid name cannot authorize another cluster, identity, or connection options', () => {
  for (const url of [target.replace('fixture.invalid', 'elsewhere.invalid'),
    target.replace(':5432', ':5433'), target.replace('guard:', 'other:'),
    target.replace('guard-only', 'different'), `${target}?sslmode=require`,
    target.replace('postgres:', 'postgresql:')]) {
    expect(() => plan(template, url)).toThrow('identical cluster');
  }
  const options = '?sslmode=disable&application_name=reset-guard&connect_timeout=5';
  expect(plan(`${template}${options}`, `${target}${options}`).adminUrl.search).toBe(options);
});

test('startup overrides, implicit connection identities, and malformed URLs fail before connecting', () => {
  for (const suffix of ['?database=personal', '?user=other', '?host=elsewhere.invalid',
    '?options=-c%20role%3Dother', '#ignored']) {
    expect(() => plan(`${template}${suffix}`, `${target}${suffix}`)).toThrow('Explicit PostgreSQL');
  }
  for (const url of ['not a URL', template.replace('postgres:', 'https:'),
    template.replace('guard:guard-only@', ''), template.replace('fixture.invalid:5432', ''),
    template.replace('guard-only', '%zz'), template.replace('fixture.invalid', 'first.invalid,second.invalid')]) {
    expect(() => plan(url, `${url}_w1`)).toThrow('Explicit PostgreSQL');
  }
});

test('worker patterns cannot alias leases onto a fixed database or vary connection identity', () => {
  const env = { TEST_DATABASE_TEMPLATE_URL: template, DATABASE_URL: target };
  for (const pattern of [target, `${target}?application_name={slot}`,
    template.replace('guard:', 'guard{slot}:') + '_w1']) {
    expect(() => testDatabaseResetPlan({ ...env, TEST_SLOT_DATABASE_URL: pattern }))
      .toThrow('Slot URL must use');
  }
  expect(() => testDatabaseResetPlan({
    ...env, TEST_SLOT_DATABASE_URL: `${template}_w{slot}?application_name=other`,
  })).toThrow('Only the slot database path');
  for (let slot = 1; slot <= 4; slot++) {
    expect(testDatabaseResetPlan({
      ...env, DATABASE_URL: `${template}_w${slot}`, TEST_SLOT_DATABASE_URL: `${template}_w{slot}`,
    }).slotDatabase).toBe(`platinum_test_w${slot}`);
  }
});

test('CLI guard errors fail closed without exposing connection credentials', () => {
  const credential = 'guard-credential-must-not-appear';
  const child = Bun.spawnSync([process.execPath, '--no-env-file',
    new URL('./test-database-reset.ts', import.meta.url).pathname], {
    env: { TEST_DATABASE_TEMPLATE_URL: template.replace('guard-only', credential), DATABASE_URL: target },
    stdout: 'pipe', stderr: 'pipe',
  });
  expect(child.exitCode).toBe(1);
  expect(child.stdout.toString()).toBe('');
  expect(child.stderr.toString()).toContain('identical cluster');
  expect(child.stderr.toString()).not.toContain(credential);
  expect(child.stderr.toString()).not.toContain('postgres://');
});
