import { describe, expect, test } from 'bun:test';
import { specSteps } from './templateSpecSteps';

describe('from-spec steps', () => {
  test('accepts every op the host renders', () => {
    const steps = [
      { op: 'env', key: 'A', value: '1' },
      { op: 'workdir', path: '/app' },
      { op: 'user', user: 'app' },
      { op: 'run', cmd: 'echo hi' },
      { op: 'pip', packages: ['requests'] },
      { op: 'npm', packages: ['tsx'] },
      { op: 'apt', packages: ['curl'] },
      { op: 'kernel_modules', profile: 'container' },
      { op: 'copy', content_b64: 'aGk=', dst: '/etc/hi', mode: '0644' },
    ];
    expect(specSteps.parse(steps) as unknown).toEqual(steps);
  });

  test('refuses a step keyed by its op and says how to write it', () => {
    const r = specSteps.safeParse([{ op: 'run', cmd: 'true' }, { apt: { packages: ['curl'] } }]);
    expect(r.success).toBe(false);
    const issue = r.error!.issues[0]!;
    expect(issue.path).toEqual([1]);
    expect(issue.message).toContain('{"op": "apt", "packages": …}');
  });

  test('refuses an unknown op and a malformed known one', () => {
    expect(specSteps.safeParse([{ op: 'brew', packages: ['x'] }]).success).toBe(false);
    expect(specSteps.safeParse([{ op: 'apt', packages: [] }]).success).toBe(false);
    expect(specSteps.safeParse([{ op: 'kernel_modules', profile: 'full' }]).success).toBe(false);
    expect(specSteps.safeParse([{ op: 'copy', content_b64: 'not base64!', dst: '/x' }]).success).toBe(false);
  });
});
