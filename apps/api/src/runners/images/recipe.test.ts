import { describe, expect, test } from 'bun:test';
import { specSteps } from '../../api/templateSpecSteps';
import { IMAGES } from '../labels';
import { runnerChoice } from './options';
import { recipe, RUN_JOB, runnerTemplateName, TEMPLATE_NAME_MAX } from './recipe';

test('every image has a spec the from-spec route accepts, under a name it accepts', () => {
  for (const image of Object.keys(IMAGES)) {
    const r = recipe(image);
    const runner = runnerChoice({}, r.arch);
    expect(r.name).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
    expect(r.name.length).toBeLessThanOrEqual(TEMPLATE_NAME_MAX);
    expect(r.name).toStartWith(`platinum-runner-${image}-falcondev-${runner.version}-`);
    expect(r.spec.global).toBe(true);
    const parsed = specSteps.safeParse(r.spec.steps);
    expect(parsed.success ? '' : JSON.stringify(parsed.error.issues).slice(0, 400)).toBe('');
    expect(r.files.some((f) => f.path === RUN_JOB && f.mode === '0755')).toBe(true);
    expect(r.spec.steps.some((s) => s.op === 'kernel_modules')).toBe(true);
    // The runner build that honours a custom results URL, checked against its pinned hash.
    expect(JSON.stringify(r.spec)).toContain(runner.sha256);
    expect(JSON.stringify(r.spec)).toContain('falcondev-oss/github-actions-runner');
  }
  expect(() => recipe('2004')).toThrow(/unknown runner image/);
});

test('the name follows the spec: same spec, same name; each image its own; overrides and stamps are names of their own', () => {
  const names = Object.keys(IMAGES).map(runnerTemplateName);
  expect(new Set(names).size).toBe(names.length);
  expect(runnerTemplateName('2404')).toBe(recipe('2404').name);
  const up = recipe('2404', { env: { PT_RUNNER_FLAVOR: 'upstream' } });
  expect(up.name).toMatch(/^platinum-runner-2404-2\.338\.0-/);
  expect(up.name).not.toBe(recipe('2404').name);
  const stamped = recipe('2404', { stamp: '2026.11.23' });
  expect(stamped.name).not.toBe(recipe('2404').name);
  expect(JSON.stringify(stamped.spec.steps)).toContain("ImageVersion=2026.11.23");
  expect(() => recipe('2404', { stamp: 'a b' })).toThrow(/bad stamp/);
});

describe('runner choice', () => {
  test('the falcondev build by default, both flavours pinned; overrides checked', () => {
    expect(runnerChoice({})).toMatchObject({
      flavor: 'falcondev', version: '2.338.0',
      sha256: '6e7b24b3fffd1ce377f7d2f83a36db4d13fb465ce8da2af88c914d8368312822',
      url: 'https://github.com/falcondev-oss/github-actions-runner/releases/download/v2.338.0/actions-runner-linux-x64-2.338.0.tar.gz',
    });
    expect(runnerChoice({ PT_RUNNER_FLAVOR: 'upstream' })).toMatchObject({
      flavor: 'upstream', version: '2.338.0',
      sha256: 'af4b794c1bc41d73d40535e3fe092a39f9679cd8d965954c2aca25a05ca41d32',
      url: 'https://github.com/actions/runner/releases/download/v2.338.0/actions-runner-linux-x64-2.338.0.tar.gz',
    });
    expect(runnerChoice({}, 'arm64').sha256).toBe('9d42f78d791a67db10e5738b117404ec536492903df4b588f8d89caf79d6e4f6');
    // An unpinned version needs an explicit hash; a custom URL never inherits the default's.
    expect(() => runnerChoice({ PT_RUNNER_VERSION: '9.9.9' })).toThrow(/PT_RUNNER_SHA256/);
    expect(() => runnerChoice({ PT_RUNNER_URL: 'https://example.com/r.tgz' })).toThrow(/PT_RUNNER_SHA256/);
    const sha = 'a'.repeat(64);
    expect(runnerChoice({ PT_RUNNER_URL: 'https://example.com/r.tgz', PT_RUNNER_SHA256: sha }).sha256).toBe(sha);
    expect(() => runnerChoice({ PT_RUNNER_URL: "https://x/'; rm -rf /", PT_RUNNER_SHA256: sha })).toThrow(/https URL/);
    expect(() => runnerChoice({ PT_RUNNER_FLAVOR: 'nope' })).toThrow(/FLAVOR/);
  });
});

test('the bench check builds the 24.04 image from this recipe, not a stale copy', async () => {
  // verify/giga/checks_runners.py (runners.image_boots) cannot import TypeScript, so it builds
  // from a JSON copy of the spec when its target has no runner image. Regenerate with
  //   bun apps/api/scripts/runner-images.ts --dry-run 2404 > verify/giga/runner_image_2404.json
  const copy = await Bun.file(new URL('../../../../../verify/giga/runner_image_2404.json', import.meta.url)).json();
  expect(copy).toEqual(JSON.parse(JSON.stringify(recipe('2404').spec)));
});
