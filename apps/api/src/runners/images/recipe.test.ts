import { expect, test } from 'bun:test';
import { specSteps } from '../../api/templateSpecSteps';
import { IMAGES } from '../labels';
import { recipe, RUN_JOB, runnerTemplateName } from './recipe';
import { RUNNER } from './versions';

test('every image has a spec the from-spec route accepts, under a name it accepts', () => {
  for (const image of Object.keys(IMAGES)) {
    const r = recipe(image);
    expect(r.name).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
    expect(r.name.length).toBeLessThanOrEqual(64);
    expect(r.name).toStartWith(`platinum-runner-${image}-${RUNNER.version}-`);
    expect(r.spec.global).toBe(true);
    const parsed = specSteps.safeParse(r.spec.steps);
    expect(parsed.success ? '' : JSON.stringify(parsed.error.issues).slice(0, 400)).toBe('');
    expect(r.spec.steps.some((s) => s.op === 'copy' && s.dst === RUN_JOB && s.mode === '0755')).toBe(true);
    expect(r.spec.steps.some((s) => s.op === 'kernel_modules')).toBe(true);
    expect(JSON.stringify(r.spec)).toContain(RUNNER.sha256[r.arch]);
  }
  expect(() => recipe('2004')).toThrow(/unknown runner image/);
});

test('the name follows the spec: same spec, same name; each image its own', () => {
  const names = Object.keys(IMAGES).map(runnerTemplateName);
  expect(new Set(names).size).toBe(names.length);
  expect(runnerTemplateName('2404')).toBe(recipe('2404').name);
});

test('the bench check builds the 24.04 image from this recipe, not a stale copy', async () => {
  // verify/giga/checks_runners.py (runners.image_boots) cannot import TypeScript, so it builds
  // from a JSON copy of the spec when its target has no runner image. Regenerate with
  //   bun apps/api/scripts/runner-images.ts --dry-run 2404 > verify/giga/runner_image_2404.json
  const copy = await Bun.file(new URL('../../../../../verify/giga/runner_image_2404.json', import.meta.url)).json();
  expect(copy).toEqual(JSON.parse(JSON.stringify(recipe('2404').spec)));
});
