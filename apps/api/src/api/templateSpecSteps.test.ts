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

  // The host writes these into Containerfile lines as they are: a line break
  // would add instructions (a RUN --mount=type=cache,id=../.. among them).
  test('refuses a line break in any value written into a Containerfile line', () => {
    const inject = '\nRUN --mount=type=cache,id=../../x,target=/c true';
    const bad: Array<[string, unknown, (string | number)[]]> = [
      ['workdir path', { op: 'workdir', path: `/app${inject}` }, [0, 'path']],
      ['workdir path, CR', { op: 'workdir', path: '/app\rRUN true' }, [0, 'path']],
      ['user', { op: 'user', user: `app${inject}` }, [0, 'user']],
      ['user, CRLF', { op: 'user', user: 'app\r\n' }, [0, 'user']],
      ['env key', { op: 'env', key: `A${inject}`, value: '1' }, [0, 'key']],
      ['copy dst', { op: 'copy', content_b64: 'aGk=', dst: `/etc/hi${inject}` }, [0, 'dst']],
      ['copy mode', { op: 'copy', content_b64: 'aGk=', dst: '/etc/hi', mode: `0644 /etc/hi${inject}` }, [0, 'mode']],
      ['apt package', { op: 'apt', packages: ['curl', `git${inject}`] }, [0, 'packages', 1]],
      ['pip package', { op: 'pip', packages: [`requests${inject}`] }, [0, 'packages', 0]],
      ['npm package', { op: 'npm', packages: [`tsx${inject}`] }, [0, 'packages', 0]],
    ];
    for (const [name, step, path] of bad) {
      const r = specSteps.safeParse([step]);
      expect(r.success, name).toBe(false);
      expect(r.error!.issues[0]!.path, name).toEqual(path);
      expect(r.error!.issues[0]!.message, name).toContain('single line');
    }
    // An env VALUE is written quoted (%q), and a multi-line run cmd becomes a
    // script body: line breaks there are fine.
    expect(specSteps.safeParse([
      { op: 'env', key: 'A', value: 'line1\nline2' },
      { op: 'run', cmd: 'set -eux\napt-get update' },
    ]).success).toBe(true);
  });

  test('refuses a single-line run cmd that would be read as RUN flags', () => {
    for (const cmd of ['--mount=type=cache,id=../../x,target=/c true', '  --network=host true', '\t--mount=type=bind,source=/,target=/h true']) {
      const r = specSteps.safeParse([{ op: 'run', cmd }]);
      expect(r.success, cmd).toBe(false);
      expect(r.error!.issues[0]!.path).toEqual([0, 'cmd']);
      expect(r.error!.issues[0]!.message).toContain('RUN flags');
    }
    // A flag later in the command, or a script whose first line starts with
    // "--" (a script body is never parsed for flags), is fine.
    for (const cmd of ['pip install --no-cache-dir --upgrade pip', 'echo -- --mount=x', '--version || true\necho ok']) {
      expect(specSteps.safeParse([{ op: 'run', cmd }]).success, cmd).toBe(true);
    }
  });

  test('refuses an unknown op and a malformed known one', () => {
    expect(specSteps.safeParse([{ op: 'brew', packages: ['x'] }]).success).toBe(false);
    expect(specSteps.safeParse([{ op: 'apt', packages: [] }]).success).toBe(false);
    expect(specSteps.safeParse([{ op: 'kernel_modules', profile: 'full' }]).success).toBe(false);
    expect(specSteps.safeParse([{ op: 'copy', content_b64: 'not base64!', dst: '/x' }]).success).toBe(false);
  });
});
