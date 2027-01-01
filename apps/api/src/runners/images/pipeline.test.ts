// Runners: the rebuild pipeline's pure parts. The boot check is a shell
// script that takes its /tmp, TCP and warm-image steps out of the run-job.sh
// baked into the image, so it fails the moment those functions are renamed;
// runSmokeJob reads a managed process to its end; a warm template is the base
// recipe plus one prebake layer, named by its inputs. pipeline.int.test.ts
// has the promotion and pruning rules against Postgres.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { specSteps } from '../../api/templateSpecSteps';
import { DOCKERD_WAIT_S, dockerdCheck, runSmokeJob, SMOKE_OK, smokeOutput, smokeScript } from './pipeline';
import { recipe } from './recipe';
import { PINNED } from './versions';
import { WARM_SMOKE, warmName, warmRecipe } from './warm';
import { parseImagesFile, patchFiles, warmKey, parseWarmKey } from './warmConfig';

const RUN_JOB_SH = readFileSync(join(import.meta.dir, 'run-job.sh'), 'utf8');

describe('the boot check', () => {
  test('every run-job.sh function it runs is in run-job.sh, under the name it looks for', () => {
    const script = smokeScript('x64') + WARM_SMOKE;
    const wanted = [...script.matchAll(/\/\^([a-z_]+)\(\) \{\$\//g)].map((m) => m[1]!);
    expect(new Set(wanted)).toEqual(new Set(['ci_tmp_on_root', 'ci_net_sysctl', 'ci_route_bbr', 'ci_loopback_rcvbuf', 'ci_warm_images_mark', 'ci_warm_images']));
    for (const f of wanted) expect(RUN_JOB_SH).toMatch(new RegExp(`^${f}\\(\\) \\{$`, 'm'));
  });

  test('parses under sh, with and without the warm checks, and ends by saying it passed', () => {
    for (const s of [smokeScript('x64'), smokeScript('x64', undefined, WARM_SMOKE)]) {
      const r = Bun.spawnSync(['sh', '-n', '-c', s]);
      expect(r.stderr.toString()).toBe('');
      expect(r.exitCode).toBe(0);
      expect(s.trimEnd().endsWith(`echo ${SMOKE_OK}`)).toBe(true);
    }
  });

  test('the Docker step waits DOCKERD_WAIT_S for a cold first boot and, failing, says whether dockerd exited and why', () => {
    expect(smokeScript('x64')).toContain(dockerdCheck(DOCKERD_WAIT_S));
    expect(DOCKERD_WAIT_S).toBeGreaterThan(60);
    // Stub docker and dockerd on PATH, /var/log redirected into a temporary directory.
    const run = (dockerd: string, docker: string) => {
      const d = Bun.spawnSync(['mktemp', '-d']).stdout.toString().trim();
      Bun.spawnSync(['bash', '-c', `mkdir -p "$1/bin" "$1/log" && printf '%s\\n' '#!/bin/sh' "$2" > "$1/bin/dockerd" && printf '%s\\n' '#!/bin/sh' "$3" > "$1/bin/docker" && chmod +x "$1/bin/dockerd" "$1/bin/docker"`, '_', d, dockerd, docker]);
      const r = Bun.spawnSync(['sh', '-c', `set -eu\n${dockerdCheck(1).replaceAll('/var/log/', `${d}/log/`)}echo passed`],
        { env: { PATH: `${d}/bin:/usr/bin:/bin`, D: d } });
      Bun.spawnSync(['rm', '-rf', d]);
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    // A daemon that dies at its start: the check fails, naming it exited, with the reason from its log.
    const died = run('echo "failed to start daemon: Error initializing network controller"; exit 1', 'exit 1');
    expect(died.code).toBe(1);
    expect(died.err).toContain('dockerd did not answer within 1 s (exited)');
    expect(died.err).toContain('Error initializing network controller');
    // One still starting when the wait ends: named so, not exited.
    const slow = run('sleep 5', 'exit 1');
    expect(slow.code).toBe(1);
    expect(slow.err).toContain('dockerd did not answer within 1 s (still starting)');
    // A daemon that answers once started: the check goes on.
    const up = run('touch "$D/up"; sleep 5', '[ -e "$D/up" ]');
    expect(up.code).toBe(0);
    expect(up.out).toContain('passed');
  });

  test('the /tmp check runs run-job.sh\'s own setup, then wants /tmp on / with room', () => {
    // Under a temporary root, with the real run-job.sh's function: /tmp is
    // the root filesystem's here, so only the free space decides.
    const root = join(import.meta.dir, '.');
    const s = smokeScript('x64').split('\n');
    const from = s.findIndex((l) => l.startsWith('R="${RUN_JOB_ROOT:-}"'));
    const to = s.findIndex((l, i) => i > from && l.startsWith('test "$tmpfree"'));
    const check = s.slice(from, to + 1).join('\n');
    const tmp = Bun.spawnSync(['bash', '-c', 'd=$(mktemp -d); mkdir -p "$d/opt/ci" "$d/tmp"; cp "$1" "$d/opt/ci/run-job.sh"; echo "$d"', '_', join(root, 'run-job.sh')]).stdout.toString().trim();
    const ok = Bun.spawnSync(['bash', '-c', check.replace(/-ge \d+ \|\|/, '-ge 1 ||')], { env: { ...process.env, RUN_JOB_ROOT: tmp, PATH: process.env.PATH! } });
    // df -B1 / stat -c are GNU: the check is for the Linux guest.
    if (process.platform === 'linux') expect(ok.exitCode).toBe(0);
    const tooSmall = Bun.spawnSync(['bash', '-c', check.replace(/-ge \d+ \|\|/, `-ge ${2 ** 60} ||`)], { env: { ...process.env, RUN_JOB_ROOT: tmp, PATH: process.env.PATH! } });
    expect(tooSmall.exitCode).not.toBe(0);
    Bun.spawnSync(['rm', '-rf', tmp]);
  });

  test('runSmokeJob waits the process out, then reads both tails', async () => {
    const calls: string[] = [];
    let polls = 0;
    const call = async (method: string, path: string, body?: any) => {
      calls.push(`${method} ${path.replace(/\?.*/, '')}`);
      if (method === 'POST') { expect(body.cmd).toEqual(['sh', '-c', 'true']); return { status: 202, body: { handle: 'p_1' } }; }
      if (path.includes('/logs')) {
        const first = path.includes('stdout_offset=0&');
        return { status: 200, body: first ? { stdout: `hi\n${SMOKE_OK}\n`, stderr: 'warn\n', stdout_offset: 30, stderr_offset: 5, running: false } : { stdout: '', stderr: '', stdout_offset: 30, stderr_offset: 5, running: false } };
      }
      polls++;
      return { status: 200, body: polls < 2 ? { running: true } : { running: false, exit_code: 0, stdout_len: 30, stderr_len: 5 } };
    };
    const r = await runSmokeJob(call, 'sbx_1', 'true', 60_000);
    expect(r).toEqual({ stdout: `hi\n${SMOKE_OK}\n`, stderr: 'warn\n', exit_code: 0 });
    expect(calls).not.toContain('DELETE /sbx_1/processes/p_1');
    expect(smokeOutput('sbx_1', 1200, r)).toStartWith('vm sbx_1 booted in 1200 ms; exit 0\n');
  });

  test('runSmokeJob kills a process that runs past its budget and says so', async () => {
    const calls: string[] = [];
    const call = async (method: string, path: string) => {
      calls.push(`${method} ${path.replace(/\?.*/, '')}`);
      if (method === 'POST') return { status: 202, body: { handle: 'p_2' } };
      if (path.includes('/logs')) return { status: 200, body: { stdout: 'stuck', stderr: '', stdout_offset: 5, stderr_offset: 0, running: false } };
      return { status: 200, body: { running: false, exit_code: 137, timed_out: true } };
    };
    const r = await runSmokeJob(call, 'sbx_2', 'sleep 999', 1000);
    expect(calls).toContain('DELETE /sbx_2/processes/p_2');
    expect(r.exit_code).toBe(137);
    expect(r.stderr).toContain('no exit after 1000 ms, killed');
  });
});

describe('warm templates', () => {
  const lock = { 'pnpm-lock.yaml': 'aaa', 'package.json': 'bbb' };
  const input = { image: '2404', versions: PINNED, repoId: 42, maxGb: 8, baseTemplate: recipe('2404').name, fileShas: lock };

  test('the name moves with any input, and only with an input', () => {
    const n = warmName(input);
    expect(n).toMatch(/^platinum-warm-42-2404-2\.338\.0-[0-9a-f]{8}$/);
    expect(warmName({ ...input })).toBe(n);
    expect(warmName({ ...input, fileShas: { ...lock, 'pnpm-lock.yaml': 'ccc' } })).not.toBe(n);
    expect(warmName({ ...input, fileShas: { ...lock, '.github/runner-images.txt': 'ddd' } })).not.toBe(n);
    expect(warmName({ ...input, baseTemplate: 'another-base' })).not.toBe(n);
    expect(warmName({ ...input, maxGb: 9 })).not.toBe(n);
    expect(() => warmName({ ...input, fileShas: { 'package.json': 'bbb' } })).toThrow(/no pnpm-lock.yaml/);
  });

  test('the spec is the base recipe plus one prebake layer, accepted by from-spec, with no credential in it', () => {
    const files = { 'pnpm-lock.yaml': 'lockfileVersion: 9.0\n', 'package.json': '{}', '.npmrc': 'registry=https://r.example\n//r.example/:_authToken=SECRET\n' };
    const w = warmRecipe({ ...input, files, images: ['postgres:16'] });
    const base = recipe('2404');
    expect(w.base).toBe(base.name);
    expect(w.spec.name).toBe(w.name);
    expect(w.spec.steps.slice(0, base.spec.steps.length)).toEqual(base.spec.steps);
    expect(w.spec.size_mb).toBe(base.spec.size_mb + 8 * 1024);
    const parsed = specSteps.safeParse(w.spec.steps);
    expect(parsed.success ? '' : JSON.stringify(parsed.error.issues).slice(0, 300)).toBe('');
    const extra = w.spec.steps.slice(base.spec.steps.length);
    const bundle = extra.find((s) => s.op === 'copy' && s.dst.endsWith('bundle.gz')) as { content_b64: string };
    const unpacked = gunzipSync(Buffer.from(bundle.content_b64, 'base64')).toString('utf8');
    expect(unpacked).toContain('lockfileVersion');
    expect(unpacked).not.toContain('SECRET');
    expect(JSON.stringify(extra)).toContain('PREBAKE_IMAGES=postgres:16');
    expect(JSON.stringify(extra)).toContain('STORE_DIR=/opt/ci/warm/pnpm-store');
    expect(() => warmRecipe({ ...input, files: { ...files, '../etc/passwd': 'x' } })).toThrow(/refusing input path/);
    expect(() => warmRecipe({ ...input, files, images: ['postgres:latest'] })).toThrow(/refusing image/);
  });

  test('the image list and patch files', () => {
    const { images, skipped } = parseImagesFile('postgres:16  # db\n\nredis:latest\npostgres:16\nUPPER:1\n');
    expect(images).toEqual(['postgres:16']);
    expect(skipped.map((s) => s.line)).toEqual([3, 4, 5]);
    expect(patchFiles('{"pnpm":{"patchedDependencies":{"a@1":"patches/a.patch","b":"../x"}}}', 'patchedDependencies:\n  c@2: ./patches/c.patch\n')).toEqual(['patches/a.patch', 'patches/c.patch']);
    expect(parseWarmKey(warmKey('org_1', 42, '2404'))).toEqual({ orgId: 'org_1', repoId: 42, image: '2404' });
  });
});
