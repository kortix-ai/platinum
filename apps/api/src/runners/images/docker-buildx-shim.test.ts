// Runners: docker-buildx-shim.sh, locally: the runner's docker-buildx plugin in
// front of a stub real buildx, with a stub docker that records what it was
// asked. setup-buildx-action's create gets the sticky disk's BuildKit state as
// its state volume (a bind made before buildx runs); anything else, or any
// doubt, is the real buildx untouched.
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SHIM = join(import.meta.dir, 'docker-buildx-shim.sh');
const NAME = 'builder-3f2b6c1e-8a4d-4f0e-9b7a-1c2d3e4f5a6b';
const VOL = `buildx_buildkit_${NAME}0_state`;
// setup-buildx-action v3/v4's create, as it runs it (`docker buildx create ...`).
const SETUP_BUILDX = ['buildx', 'create', '--name', NAME, '--driver', 'docker-container',
  '--buildkitd-flags', '--allow-insecure-entitlement security.insecure --allow-insecure-entitlement network.host', '--use'];

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

// labeled: volumes the label filter lists; running/stopped: containers per
// volume; existing: volumes `volume inspect` finds; rc: the real buildx's exit.
function shim(args: string[], o: { context?: string; rootDir?: string; labeled?: string[]; running?: Record<string, string>; stopped?: Record<string, string>; existing?: string[]; rc?: number; env?: Record<string, string> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-buildx-shim-')));
  roots.push(root);
  const exe = (p: string, body: string) => { mkdirSync(join(root, p, '..'), { recursive: true }); writeFileSync(join(root, p), `#!/bin/bash\n${body}\n`); chmodSync(join(root, p), 0o755); };
  const R = JSON.stringify(root);
  exe('usr/libexec/docker/cli-plugins/docker-buildx', `printf '%s\\n' "$@" > ${R}/real.args; echo real-out; exit ${o.rc ?? 0}`);
  const running = o.running ?? {}, stopped = o.stopped ?? {};
  const all = Object.fromEntries([...new Set([...Object.keys(running), ...Object.keys(stopped)])]
    .map(v => [v, [running[v], stopped[v]].filter(Boolean).join(' ')]));
  const cases = (m: Record<string, string>) => Object.entries(m).map(([v, ids]) => `"volume=${v}") echo ${ids} ;;`).join(' ');
  exe('bin/docker', [
    `echo "$*" >> ${R}/docker.log`,
    'case "$1 $2" in',
    `  "context show") echo ${o.context ?? 'default'}; exit 0 ;;`,
    `  "info -f") echo ${o.rootDir ?? root}; exit 0 ;;`,
    `  "volume ls") ${(o.labeled ?? []).map(v => `echo ${v};`).join(' ')} exit 0 ;;`,
    `  "ps -q") case "$4" in ${cases(running)} esac; exit 0 ;;`,
    `  "ps -aq") case "$4" in ${cases(all)} esac; exit 0 ;;`,
    `  "volume inspect") case "$3" in ${(o.existing ?? []).map(v => `${v}) exit 0 ;;`).join(' ')} esac; exit 1 ;;`,
    'esac',
    'exit 0',
  ].join('\n'));
  const state = join(root, 'state');
  mkdirSync(state);
  const p = Bun.spawnSync(['bash', SHIM, ...args], {
    env: { PATH: `${join(root, 'bin')}:/usr/bin:/bin`, CI_BUILDX_SHIM_ROOT: root, PT_STICKY_BUILDKIT: state, ...o.env },
  });
  const read = (f: string) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');
  return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString(), real: read('real.args'), docker: read('docker.log'), state };
}

describe('docker-buildx shim', () => {
  test("setup-buildx-action's create: a bind of the disk's state is its state volume, made before buildx runs", () => {
    const r = shim(SETUP_BUILDX);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('real-out\n');
    expect(r.real).toBe(SETUP_BUILDX.join('\n') + '\n');
    expect(r.docker).toContain(`volume create --driver local --opt type=none --opt o=bind --opt device=${r.state} --label ci.sticky-buildkit=1 ${VOL}`);
    expect(r.stderr).toContain("keeps BuildKit's state on the sticky disk");
  });

  test('--name=, --driver= and --bootstrap are setup-buildx-action’s create too', () => {
    const r = shim(['buildx', 'create', `--name=${NAME}`, '--driver=docker-container', '--bootstrap', '--use']);
    expect(r.docker).toContain(`--label ci.sticky-buildkit=1 ${VOL}`);
  });

  test('anything else is the real buildx, untouched: no docker calls at all', () => {
    for (const args of [
      ['docker-cli-plugin-metadata'],
      ['buildx', 'build', '--load', '-t', 'x', '.'],
      ['buildx', 'rm', NAME],
      // A name of its own, another driver, driver options, an endpoint, a node, an append.
      ['buildx', 'create', '--name', 'mybuilder', '--driver', 'docker-container'],
      ['buildx', 'create', '--name', NAME, '--driver', 'kubernetes'],
      ['buildx', 'create', '--name', NAME, '--driver', 'docker-container', '--driver-opt', 'image=moby/buildkit:v0.12.0'],
      ['buildx', 'create', '--name', NAME, '--driver', 'docker-container', 'tcp://10.0.0.1:1234'],
      ['buildx', 'create', '--name', NAME, '--append', '--node', 'n2'],
    ]) {
      const r = shim(args);
      expect(r.code).toBe(0);
      expect(r.real).toBe(args.join('\n') + '\n');
      expect(r.docker).toBe('');
    }
  });

  test('no sticky disk, or another daemon: untouched', () => {
    const cases: Array<{ env: Record<string, string> }> = [{ env: { PT_STICKY_BUILDKIT: '' } }, { env: { DOCKER_HOST: 'tcp://remote:2376' } }, { env: { DOCKER_CONTEXT: 'remote' } }];
    for (const o of cases) {
      const r = shim(SETUP_BUILDX, o);
      expect(r.code).toBe(0);
      expect(r.real).toBe(SETUP_BUILDX.join('\n') + '\n');
      expect(r.docker).toBe('');
    }
  });

  test('a context chosen with `docker context use`, or a daemon whose data root is not the disk: untouched', () => {
    for (const o of [{ context: 'rootless' }, { rootDir: '/home/runner/.local/share/docker' }]) {
      const r = shim(SETUP_BUILDX, o);
      expect(r.code).toBe(0);
      expect(r.real).toBe(SETUP_BUILDX.join('\n') + '\n');
      expect(r.docker).not.toContain('volume');
    }
  });

  test('a running builder holds the state: this one gets a volume of its own', () => {
    const r = shim(SETUP_BUILDX, { labeled: ['buildx_buildkit_builder-old0_state'], running: { 'buildx_buildkit_builder-old0_state': 'c1' } });
    expect(r.code).toBe(0);
    expect(r.real).toBe(SETUP_BUILDX.join('\n') + '\n');
    expect(r.docker).not.toContain('volume create');
    expect(r.docker).not.toContain('rm -f');
  });

  test("a job whose post step never ran: its stopped builder and bind go, the state stays, this one takes it", () => {
    const old = 'buildx_buildkit_builder-old0_state';
    const r = shim(SETUP_BUILDX, { labeled: [old], stopped: { [old]: 'c9' } });
    // Stopped with a grace period (BuildKit closes its database), then removed.
    expect(r.docker).toContain('stop -t 10 c9');
    expect(r.docker).toContain('rm c9');
    expect(r.docker).not.toContain('rm -f');
    expect(r.docker).toContain(`volume rm ${old}`);
    expect(r.docker).toContain(`--label ci.sticky-buildkit=1 ${VOL}`);
    expect(existsSync(r.state)).toBe(true);
  });

  test('a failed create takes its bind back and keeps buildx’s exit code', () => {
    const r = shim(SETUP_BUILDX, { rc: 7 });
    expect(r.code).toBe(7);
    expect(r.docker).toContain(`volume rm ${VOL}`);
    expect(r.stderr).not.toContain('keeps BuildKit');
  });

  test('the state volume already exists: left alone', () => {
    const r = shim(SETUP_BUILDX, { existing: [VOL] });
    expect(r.code).toBe(0);
    expect(r.docker).not.toContain('volume create');
  });

  test('no real buildx installed: says so and fails like a missing plugin', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-buildx-shim-')));
    roots.push(root);
    const p = Bun.spawnSync(['bash', SHIM, 'buildx', 'version'], { env: { PATH: '/usr/bin:/bin', CI_BUILDX_SHIM_ROOT: root } });
    expect(p.exitCode).toBe(1);
    expect(p.stderr.toString()).toContain('the real buildx plugin is not installed');
  });
});
