// images.yml's Builder step, run as the workflow runs it, with docker stubbed:
// which builder builds the control-plane images and which cache each job
// imports and exports. On a runner with a sticky disk the default branch's kept
// jobs use only the disk; any job whose copy of the disk is discarded (a pull
// request, another branch) also imports and exports the GitHub Actions cache,
// so its next revision finds its own layers. Off the disk: GitHub Actions cache.
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = new URL('../..', import.meta.url).pathname;
const doc = Bun.YAML.parse(readFileSync(join(REPO, '.github/workflows/images.yml'), 'utf8')) as any;
const steps: any[] = doc.jobs.build.steps;
const builder = steps.find((s) => s.name === 'Builder');

const dir = mkdtempSync(join(tmpdir(), 'image-builder-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

type Run = { event: string; ref: string; sticky?: boolean; rootOnDisk?: boolean; containerd?: boolean; defaultBranch?: string };
/** Runs the step's script; returns what it wrote to GITHUB_OUTPUT. */
function run(o: Run): Record<string, string> {
  const d = join(dir, String(++n));
  mkdirSync(join(d, 'bin'), { recursive: true });
  const root = o.rootOnDisk === false ? '/var/lib/docker' : '/mnt/sticky/docker';
  const store = o.containerd === false ? 'overlay2' : 'io.containerd.snapshotter.v1';
  writeFileSync(join(d, 'bin/docker'), `#!/bin/bash
[ "$1" = info ] || exit 1
case "$*" in *DockerRootDir*) echo '${root}' ;; *DriverStatus*) echo '${store} ' ;; esac
`);
  chmodSync(join(d, 'bin/docker'), 0o755);
  const out = join(d, 'out');
  writeFileSync(out, '');
  const env: Record<string, string> = {
    PATH: `${join(d, 'bin')}:${process.env.PATH}`, GITHUB_OUTPUT: out,
    EVENT: o.event, REF: o.ref, DEFAULT_BRANCH: o.defaultBranch ?? 'main',
  };
  if (o.sticky !== false) env.PT_STICKY_DISK = '/mnt/sticky';
  const p = Bun.spawnSync(['bash', '-e', '-c', builder.run], { cwd: REPO, env });
  if (p.exitCode !== 0) throw new Error(`Builder exited ${p.exitCode}: ${p.stderr.toString()}`);
  const got: Record<string, string> = {};
  for (const line of readFileSync(out, 'utf8').split('\n').filter(Boolean)) {
    const i = line.indexOf('=');
    got[line.slice(0, i)] = line.slice(i + 1);
  }
  return got;
}

const backend = 'type=gha,version=2,url_v2=https://results-receiver.actions.githubusercontent.com/';
const GHA = {
  from_api: `${backend},scope=platinum-api`, to_api: `${backend},scope=platinum-api,mode=max,ignore-error=true`,
  from_web: `${backend},scope=platinum-web`, to_web: `${backend},scope=platinum-web,mode=max,ignore-error=true`,
};
const NONE = { from_api: '', to_api: '', from_web: '', to_web: '' };

test('the step passes the event, the ref and the default branch, and the builds use its outputs', () => {
  expect(builder).toBeDefined();
  expect(builder.env).toMatchObject({
    EVENT: '${{ github.event_name }}', REF: '${{ github.ref }}', DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}',
  });
  const setup = steps.find((s) => String(s.uses ?? '').startsWith('docker/setup-buildx-action'));
  expect(setup.with.driver).toBe('${{ steps.builder.outputs.driver }}');
  for (const s of ['api', 'web']) {
    const build = steps.find((x) => x.name === `Build ${s}`);
    expect(build.with['cache-from']).toBe(`\${{ steps.builder.outputs.from_${s} }}`);
    expect(build.with['cache-to']).toBe(`\${{ steps.builder.outputs.to_${s} }}`);
    expect(steps.find((x) => x.name === `Publish ${s}`).with['cache-from']).toBe(`\${{ steps.builder.outputs.from_${s} }}`);
  }
});

test('a pull request on a sticky disk keeps a cache across its revisions: the GitHub Actions cache, imported and exported', () => {
  expect(run({ event: 'pull_request', ref: 'refs/pull/4022/merge' })).toEqual({ driver: 'docker', ...GHA });
});

test('a job the sweep never keeps (another branch, an untrusted event) does the same', () => {
  expect(run({ event: 'push', ref: 'refs/heads/feature' })).toEqual({ driver: 'docker', ...GHA });
  expect(run({ event: 'pull_request_target', ref: 'refs/heads/main' })).toEqual({ driver: 'docker', ...GHA });
  expect(run({ event: 'workflow_dispatch', ref: 'refs/heads/release-1' })).toEqual({ driver: 'docker', ...GHA });
  // Default branch not known: never assumed kept.
  expect(run({ event: 'push', ref: 'refs/heads/main', defaultBranch: '' })).toEqual({ driver: 'docker', ...GHA });
});

test('a trusted job on the default branch on a sticky disk uses only the disk', () => {
  expect(run({ event: 'push', ref: 'refs/heads/main' })).toEqual({ driver: 'docker', ...NONE });
  expect(run({ event: 'workflow_dispatch', ref: 'refs/heads/main' })).toEqual({ driver: 'docker', ...NONE });
  expect(run({ event: 'push', ref: 'refs/heads/trunk', defaultBranch: 'trunk' })).toEqual({ driver: 'docker', ...NONE });
});

test('off a sticky disk (none, data root elsewhere, no containerd store): docker-container and the GitHub Actions cache', () => {
  for (const o of [{ sticky: false }, { rootOnDisk: false }, { containerd: false }]) {
    expect(run({ event: 'push', ref: 'refs/heads/main', ...o })).toEqual({ driver: 'docker-container', ...GHA });
    expect(run({ event: 'pull_request', ref: 'refs/pull/1/merge', ...o })).toEqual({ driver: 'docker-container', ...GHA });
  }
});
