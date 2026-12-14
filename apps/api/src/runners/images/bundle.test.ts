// Runners: the runner image's own files ride in the template spec as ONE
// gzipped tar (bundle.ts). The control plane stores the spec with every
// template and serves it in template listings, so its size is a budget.
import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IMAGES } from '../labels';
import { bundle, BUNDLE_DST, readBundle, stripShellComments, tar, unpackCmd } from './bundle';
import { BUILDX_SHIM, recipe, RUN_JOB, TESTS_JOB_COMPLETED, TESTS_UPLOAD, WAIT_WARM_IMAGES } from './recipe';

/** The most a runner template's spec may serialise to. The shell scripts ship without their comments
 *  (bundle.ts stripShellComments), which leaves the baked action archives' script room under 100 KB again. */
const SPEC_BUDGET = 100 * 1024;

type Step = { op: string; dst?: string; cmd?: string; content_b64?: string; mode?: string };
const stepsOf = (r: ReturnType<typeof recipe>) => r.spec.steps as Step[];
const gzOf = (r: ReturnType<typeof recipe>) => Buffer.from(stepsOf(r).find((s) => s.dst === BUNDLE_DST)!.content_b64!, 'base64');

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ci-bundle-')); cleanups.push(() => rmSync(d, { recursive: true, force: true })); return d; };

describe('image bundle', () => {
  test(`every image's spec stays under ${SPEC_BUDGET / 1024} KB`, () => {
    for (const image of Object.keys(IMAGES)) expect(JSON.stringify(recipe(image).spec).length).toBeLessThan(SPEC_BUDGET);
  });

  test('one copy step carries the files, and the next step unpacks it before anything uses them', () => {
    const r = recipe('2404');
    const steps = stepsOf(r);
    const at = steps.findIndex((s) => s.op === 'copy' && s.dst === BUNDLE_DST);
    expect(steps.filter((s) => s.dst === BUNDLE_DST)).toHaveLength(1);
    expect(steps[at + 1]!.cmd).toStartWith(unpackCmd());
    // The unpack also proves run-job.sh is in place: without stdin it refuses (exit 2).
    expect(steps[at + 1]!.cmd).toContain(`${RUN_JOB} </dev/null; test $? -eq 2`);
    const got = readBundle(gzOf(r));
    expect([...got.keys()]).toEqual(r.files.map((f) => f.path));
    for (const f of r.files) {
      expect(got.get(f.path)!.mode).toBe(f.mode);
      expect(got.get(f.path)!.body.equals(Buffer.from(f.body))).toBe(true);
    }
    for (const p of [RUN_JOB, '/opt/ci/run-job.sticky.sh', '/opt/ci/run-job.archive.sh', '/opt/ci/loopback-rcvbuf.py',
      '/etc/sysctl.d/60-ci-net.conf', '/etc/modules-load.d/ci-bbr.conf', WAIT_WARM_IMAGES, BUILDX_SHIM, '/opt/ci/image.json', '/etc/pip.conf']) {
      expect(got.has(p)).toBe(true);
    }
    expect(got.get(RUN_JOB)!.mode).toBe('0755');
    expect(got.get(BUILDX_SHIM)!.mode).toBe('0755');
    expect(got.get(RUN_JOB)!.body.toString()).toBe(stripShellComments(readFileSync(join(import.meta.dir, 'run-job.sh'), 'utf8')));
    // 22.04's Python is not externally managed: no pip.conf there.
    expect(readBundle(gzOf(recipe('2204'))).has('/etc/pip.conf')).toBe(false);
    // The shim is the runner's, and ~/.docker is made the runner's before the unpack.
    expect(steps[at + 1]!.cmd).toContain(`chown runner:runner ${BUILDX_SHIM}`);
    expect(steps.slice(0, at).some((s) => s.cmd?.includes('install -d -o runner -g runner /home/runner/.docker'))).toBe(true);
    // Only the signing keys, needed earlier, are still copied on their own.
    expect(steps.filter((s) => s.op === 'copy' && s.dst !== BUNDLE_DST).map((s) => s.dst)).toEqual([
      '/opt/ci/keys/git-core-ppa.asc', '/opt/ci/keys/aws-cli.asc', '/opt/ci/keys/microsoft.asc', '/opt/ci/keys/google-cloud.asc',
    ]);
  });

  test('deterministic: the same files give the same bytes and the same template name', () => {
    const a = recipe('2204'), b = recipe('2204');
    expect(gzOf(a).equals(gzOf(b))).toBe(true);
    expect(a.name).toBe(b.name);
    // The gzip header says Unix whatever machine built it.
    expect(gzOf(a)[9]).toBe(3);
  });

  test('the identity follows the content, not the compressed bytes', () => {
    const f = [{ path: '/opt/x/a.sh', mode: '0755', body: 'echo a\n' }];
    expect(bundle(f).identity).toBe(bundle(f).identity);
    expect(bundle([{ ...f[0]!, body: 'echo b\n' }]).identity).not.toBe(bundle(f).identity);
    expect(bundle([{ ...f[0]!, mode: '0644' }]).identity).not.toBe(bundle(f).identity);
  });

  test('the system tar unpacks it: paths, modes, contents, and existing directories left alone', () => {
    const r = recipe('2404');
    const root = tmp();
    // An existing directory with its own mode: no directory entry may change it.
    mkdirSync(join(root, 'home/runner/.docker/cli-plugins'), { recursive: true, mode: 0o700 });
    const before = statSync(join(root, 'home/runner/.docker')).mode & 0o777;
    writeFileSync(join(root, 'b.tar.gz'), gzOf(r));
    const p = Bun.spawnSync(['tar', '-xzf', join(root, 'b.tar.gz'), '-C', root, '--no-same-owner', '-m']);
    expect(p.stderr.toString()).toBe('');
    expect(p.exitCode).toBe(0);
    for (const f of r.files) {
      const at = join(root, f.path.slice(1));
      expect(readFileSync(at).equals(Buffer.from(f.body))).toBe(true);
      expect((statSync(at).mode & 0o777).toString(8).padStart(4, '0')).toBe(f.mode);
    }
    expect(statSync(join(root, 'home/runner/.docker')).mode & 0o777).toBe(before);
  });

  test('long paths use the ustar prefix; bad paths, duplicates and oversize bundles are refused', () => {
    const long = `/opt/${'d'.repeat(90)}/${'e'.repeat(40)}/file.txt`;
    expect(readBundle(bundle([{ path: long, mode: '0644', body: 'x' }]).gz).get(long)!.body.toString()).toBe('x');
    expect(() => tar([{ path: 'relative', mode: '0644', body: '' }])).toThrow();
    expect(() => tar([{ path: '/a/../b', mode: '0644', body: '' }])).toThrow();
    expect(() => tar([{ path: '/a', mode: '0644', body: '' }, { path: '/a', mode: '0644', body: '' }])).toThrow();
    expect(() => tar([{ path: '/a', mode: '644', body: '' }])).toThrow();
    const noise = randomBytes(300 * 1024);
    expect(() => bundle([{ path: '/big', mode: '0644', body: noise }])).toThrow(/copy limit/);
  });
});

// Every shell script in the bundle, by its path in the image: its source beside this file.
const SCRIPTS: Record<string, string> = {
  [RUN_JOB]: 'run-job.sh',
  '/opt/ci/run-job.sticky.sh': 'run-job.sticky.sh',
  '/opt/ci/run-job.archive.sh': 'run-job.archive.sh',
  '/opt/ci/run-job.git.sh': 'run-job.git.sh',
  '/opt/ci/run-job.actions.sh': 'run-job.actions.sh',
  '/opt/ci/run-job.eslint.sh': 'run-job.eslint.sh',
  '/opt/ci/bake-actions.sh': 'bake-actions.sh',
  [WAIT_WARM_IMAGES]: 'wait-warm-images.sh',
  [TESTS_UPLOAD]: '../tests/vm/upload.sh',
  [TESTS_JOB_COMPLETED]: '../tests/vm/job-completed.sh',
  [BUILDX_SHIM]: 'docker-buildx-shim.sh',
};

/** What bash makes of a script: its text as a function body, printed back by
 *  `declare -f`. Comments and blank lines are gone; every command, string and
 *  here-document is there as parsed, so two scripts that print the same run the same. */
function parsed(script: string): string {
  const p = Bun.spawnSync(['bash', '-c', 'eval "__script() {\n$1\n}" && declare -f __script', 'parsed', script]);
  expect(p.stderr.toString()).toBe('');
  expect(p.exitCode).toBe(0);
  return p.stdout.toString();
}

describe('shell scripts ship without their comments', () => {
  test('bash parses every shipped script to the same commands as its source', () => {
    for (const image of Object.keys(IMAGES)) {
      const got = readBundle(gzOf(recipe(image)));
      // A shell script added to the bundle must be listed here, so it is checked too.
      const shell = [...got].filter(([p, f]) => p.endsWith('.sh') || f.body.subarray(0, 11).toString() === '#!/bin/bash').map(([p]) => p);
      expect(shell.sort()).toEqual(Object.keys(SCRIPTS).sort());
      for (const [dst, src] of Object.entries(SCRIPTS)) {
        const source = readFileSync(join(import.meta.dir, src), 'utf8');
        const shipped = got.get(dst)!.body.toString();
        expect(shipped).toBe(stripShellComments(source));
        expect(shipped.length).toBeLessThan(source.length);
        expect(Bun.spawnSync(['bash', '-n', '-c', shipped]).exitCode).toBe(0);
        expect(parsed(shipped)).toBe(parsed(source));
        if (source.startsWith('#!')) expect(shipped.split('\n')[0]).toBe(source.split('\n')[0]!);
      }
    }
  });

  test('comment and blank lines go; here-documents, continuations, a shebang and trailing comments stay', () => {
    const src = [
      '#!/bin/bash',
      '# a comment',
      '',
      '  # indented comment',
      'echo hi # trailing comment',
      'cat <<EOF',
      '# data, not a comment',
      '',
      'EOF',
      'cat <<-\'END\' >/dev/null; cat <<"TWO"',
      '\t# tab-indented data',
      '\tEND',
      '# second heredoc data',
      'TWO',
      'cat <<\\X',
      '# escaped tag data',
      'X',
      'echo a \\',
      '',
      'echo b',
      'echo $((1<<2))',
      '# dropped',
      '',
    ].join('\n');
    const want = [
      '#!/bin/bash',
      'echo hi # trailing comment',
      'cat <<EOF',
      '# data, not a comment',
      '',
      'EOF',
      'cat <<-\'END\' >/dev/null; cat <<"TWO"',
      '\t# tab-indented data',
      '\tEND',
      '# second heredoc data',
      'TWO',
      'cat <<\\X',
      '# escaped tag data',
      'X',
      'echo a \\',
      '',
      'echo b',
      'echo $((1<<2))',
      '',
    ].join('\n');
    expect(stripShellComments(src)).toBe(want);
    expect(parsed(stripShellComments(src))).toBe(parsed(src));
    // A sourced file has no shebang: its first-line comment goes too.
    expect(stripShellComments('# sourced\nf() { :; }\n')).toBe('f() { :; }\n');
    // The check catches what the strip cannot see: a '#' line inside a multi-line string is data.
    expect(parsed('echo "a\n# b"\n')).not.toBe(parsed('echo "a\n"\n'));
  });
});
