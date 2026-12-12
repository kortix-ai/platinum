// Runners: the runner image's sticky-disk half, locally: run-job.sh with
// run-job.sticky.sh under a temporary root, stub dockerd, docker, mountpoint,
// df and pt-vol. With a disk mounted, dockerd's data root is on it and,
// after the job, Docker is stopped before the marker is written and the
// commit made; without one, nothing changes. A disk too full to build in
// starts the job empty, and one still too full after pruning is reset (kept
// only if that frees it).
// A job that never used Docker, or whose copy can never be promoted (a pull
// request, a job off the default branch), skips all of that and commits nothing. Only a clean finish
// leaves /mnt/sticky/.clean-stop, the marker a promotion needs.
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IMAGES_DIR, makeVmRoot, runJob } from './testVm';
import { CLEAN_STOP, MOUNT_PATH } from '../sticky';

const cleanups: Array<() => void> = [];

test('the marker the script writes is the one the controller promotes on (sticky.ts MOUNT_PATH/CLEAN_STOP)', () => {
  const script = readFileSync(join(IMAGES_DIR, 'run-job.sticky.sh'), 'utf8');
  expect(script).toContain(`CI_STICKY_MOUNT="\${CI_STICKY_MOUNT:-${MOUNT_PATH}}"`);
  expect(script).toContain(`CI_STICKY_CLEAN="${CLEAN_STOP}"`);
});
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

// usedPct: how full df reports the disk; pruneTo: how full after `docker image prune`;
// docker: whether the job used Docker (the daemon has events since the baseline), default yes.
function stickyVm(o: { mounted: boolean; commitFails?: boolean; usedPct?: number; pruneTo?: number; docker?: boolean }) {
  const vm = makeVmRoot();
  const root = vm.root;
  const exe = (p: string, body: string) => { writeFileSync(join(root, p), `#!/bin/bash\n${body}\n`); chmodSync(join(root, p), 0o755); };
  copyFileSync(join(IMAGES_DIR, 'run-job.sticky.sh'), join(root, 'opt/ci/run-job.sticky.sh'));
  mkdirSync(join(root, 'mnt/sticky/.ci'), { recursive: true });
  // The fork arrives with the previous run's marker: setup must remove it.
  writeFileSync(join(root, 'mnt/sticky/.ci/sticky.json'), '{"clean":true,"stale":true}\n');
  // A promoted version carries its run's clean-stop marker.
  writeFileSync(join(root, 'mnt/sticky/.clean-stop'), '{"clean":true,"stale":true}\n');
  if (o.mounted) writeFileSync(join(root, 'mnt/sticky/.mounted'), '');
  const R = '"$RUN_JOB_ROOT"';
  exe('bin/mountpoint', '[ -f "$2/.mounted" ]');
  // Up until TERM; gives up on its own once the root is gone.
  exe('bin/dockerd', [
    `printf "%s\\n" "$@" > ${R}/dockerd.args; echo $$ > ${R}/dockerd.pid; touch ${R}/dockerd.up; echo 'msg="API listen on /var/run/docker.sock"'`,
    `trap 'rm -f ${R}/dockerd.up; touch ${R}/dockerd.stopped; exit 0' TERM`,
    `while [ -d ${R} ]; do sleep 0.1; done`,
  ].join('\n'));
  // `docker events`: one line per entry of docker.events (what the job did).
  if (o.docker !== false) writeFileSync(join(root, 'docker.events'), 'container start\n');
  exe('bin/docker', [
    `if [ "$1" = info ]; then [ -f ${R}/dockerd.up ] || exit 1; exit 0; fi`,
    `if [ "$1" = events ]; then echo "$@" > ${R}/docker.events.args; cat ${R}/docker.events 2>/dev/null; exit 0; fi`,
    `echo "$@" >> ${R}/docker.log`,
    // docker.ps: the running containers ("id name" lines); stopping them takes df to stop.pct.
    `if [ "$1" = ps ]; then cat ${R}/docker.ps 2>/dev/null; exit 0; fi`,
    `if [ "$1" = stop ] && [ -f ${R}/stop.pct ]; then cp ${R}/stop.pct ${R}/df.pct; fi`,
    o.pruneTo === undefined ? '' : `[ "$1 $2" = "image prune" ] && echo ${o.pruneTo} > ${R}/df.pct`,
  ].join('\n'));
  // A 100 GiB disk, df.pct percent full.
  writeFileSync(join(root, 'df.pct'), `${o.usedPct ?? 10}\n`);
  // With df.reset: that percent once Docker's data is gone (a reset).
  exe('bin/df', `p=$(cat ${R}/df.pct); [ -f ${R}/df.reset ] && [ ! -e ${R}/mnt/sticky/docker/overlay2 ] && p=$(cat ${R}/df.reset); printf "1B-blocks Used\\n107374182400 %s\\n" "$(( p * 1073741824 ))"`);
  // What the commit would capture: is Docker down, and is the marker there?
  exe('bin/pt-vol', [
    `echo "$@" >> ${R}/pt-vol.args`,
    `[ -f ${R}/dockerd.stopped ] && echo stopped > ${R}/commit.saw`,
    `cat ${R}/mnt/sticky/.ci/sticky.json >> ${R}/commit.saw 2>/dev/null`,
    `[ ! -e ${R}/mnt/sticky/.ci/reset-docker ] || echo reset-leftover >> ${R}/commit.saw`,
    `[ ! -f ${R}/mnt/sticky/.clean-stop ] || echo clean-stop >> ${R}/commit.saw`,
    o.commitFails ? 'exit 3' : 'exit 0',
  ].join('\n'));
  cleanups.push(() => {
    const pid = join(root, 'dockerd.pid');
    if (existsSync(pid)) Bun.spawnSync(['kill', readFileSync(pid, 'utf8').trim()]);
    vm.cleanup();
  });
  return root;
}
const read = (root: string, f: string) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');

describe('run-job.sh with a sticky disk', () => {
  test('data root on the disk, the job told where it is, then Docker stopped, marker written, committed', async () => {
    const root = stickyVm({ mounted: true });
    const r = await runJob(root, 'KEEP=1\n');
    expect(r.code).toBe(0);
    expect(read(root, 'dockerd.args').trim().split('\n')).toEqual(['--data-root', join(root, 'mnt/sticky/docker')]);
    expect(existsSync(join(root, 'mnt/sticky/docker'))).toBe(true);
    expect(r.runnerEnv).toContain('PT_STICKY_DISK=/mnt/sticky\n');
    // setup-buildx-action builders' BuildKit state (image/docker-buildx-shim.sh), in the data root.
    expect(r.runnerEnv).toContain('PT_STICKY_BUILDKIT=/mnt/sticky/docker/ci-buildkit\n');
    expect(existsSync(join(root, 'mnt/sticky/docker/ci-buildkit'))).toBe(true);
    // Empty: nothing of it to trim.
    expect(read(root, 'docker.log')).not.toContain('ci-trim');
    expect(r.runnerEnv).toContain('KEEP=1\n');
    expect(r.args.trim().split('\n')).toEqual(['--preserve-env=ACTIONS_RUNNER_INPUT_JITCONFIG', '-u', 'runner', '-H', './run.sh']);
    expect(r.jit).toBe('jit-config-blob');
    // BuildKit's cache trimmed to half the 100 GiB disk;
    // at 10% full, nothing else is pruned.
    expect(read(root, 'docker.log')).toContain('builder prune -af --keep-storage 51200mb');
    expect(read(root, 'docker.log')).not.toContain('image prune');
    // The commit saw Docker down and this run's marker, not the stale one.
    const saw = read(root, 'commit.saw');
    expect(saw.startsWith('stopped\n')).toBe(true);
    expect(JSON.parse(saw.split('\n')[1]!)).toMatchObject({ clean: true, exit: 0 });
    expect(saw).not.toContain('stale');
    // The clean-stop marker at the disk's root, as the commit saw it: what a promotion needs.
    expect(JSON.parse(read(root, 'mnt/sticky/.clean-stop'))).toMatchObject({ clean: true, exit: 0 });
    expect(saw).toContain('clean-stop');
    expect(read(root, 'pt-vol.args').trim()).toBe(`commit ${join(root, 'mnt/sticky')}`);
    expect(r.stderr).toContain('sticky disk committed');
  }, 20_000);

  test('a fork whose Docker data was not left cleanly (no .clean-stop) starts empty; one that was keeps its cache', async () => {
    for (const clean of [false, true]) {
      const root = stickyVm({ mounted: true });
      mkdirSync(join(root, 'mnt/sticky/docker/overlay2/l1'), { recursive: true });
      if (!clean) rmSync(join(root, 'mnt/sticky/.clean-stop'));
      const r = await runJob(root, '');
      expect(r.code).toBe(0);
      expect(r.stderr.includes('was not left cleanly')).toBe(!clean);
      expect(existsSync(join(root, 'mnt/sticky/docker/overlay2/l1'))).toBe(clean);
      // This run's own marker, either way.
      expect(JSON.parse(read(root, 'mnt/sticky/.clean-stop'))).toMatchObject({ clean: true });
    }
  }, 40_000);

  test("setup-buildx-action builders' BuildKit state is trimmed like dockerd's build cache, through a builder on the same bind", async () => {
    const root = stickyVm({ mounted: true });
    mkdirSync(join(root, 'mnt/sticky/docker/ci-buildkit/runc-overlayfs'), { recursive: true });
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    const log = read(root, 'docker.log');
    expect(log).toContain('volume create --driver local --opt type=none --opt o=bind --opt device=/mnt/sticky/docker/ci-buildkit --label ci.sticky-buildkit=1 buildx_buildkit_ci-trim0_state');
    expect(log).toContain('buildx create --name ci-trim --driver docker-container --bootstrap');
    expect(log).toContain('buildx prune --builder ci-trim -af --keep-storage 51200mb');
    expect(log).toContain('buildx rm ci-trim');
    // The builder and its bind go; the state stays for the next run.
    expect(existsSync(join(root, 'mnt/sticky/docker/ci-buildkit/runc-overlayfs'))).toBe(true);
    // Then Docker stopped and the copy committed, as before.
    expect(read(root, 'commit.saw').startsWith('stopped\n')).toBe(true);
  }, 20_000);

  test('a builder left on the state is stopped before it is removed; a state BuildKit cannot start on is emptied', async () => {
    const root = stickyVm({ mounted: true });
    mkdirSync(join(root, 'mnt/sticky/docker/ci-buildkit/runc-overlayfs'), { recursive: true });
    // A bind and its builder left by a cancelled job; BuildKit fails to start on the state.
    // (Answered right after the stub logs the call, before its own `ps`.)
    const stub = readFileSync(join(root, 'bin/docker'), 'utf8').split('\n');
    const at = stub.findIndex(l => l.includes('docker.log'));
    stub.splice(at + 1, 0, 'case "$1 $2" in "volume ls") echo buildx_buildkit_builder-old0_state; exit 0 ;; "ps -aq") echo c7; exit 0 ;; "buildx create") exit 1 ;; esac');
    writeFileSync(join(root, 'bin/docker'), stub.join('\n'));
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    const log = read(root, 'docker.log');
    expect(log).toContain('stop -t 10 c7');
    expect(log.indexOf('stop -t 10 c7')).toBeLessThan(log.indexOf('rm -f c7'));
    expect(r.stderr).toContain('BuildKit could not start on the setup-buildx state; emptied');
    expect(existsSync(join(root, 'mnt/sticky/docker/ci-buildkit'))).toBe(true);
    expect(existsSync(join(root, 'mnt/sticky/docker/ci-buildkit/runc-overlayfs'))).toBe(false);
    expect(read(root, 'commit.saw').startsWith('stopped\n')).toBe(true);
  }, 20_000);

  test('a failing commit is a warning, never the job’s exit code', async () => {
    const root = stickyVm({ mounted: true, commitFails: true });
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(read(root, 'pt-vol.args').trim().split('\n').length).toBe(3);
    expect(r.stderr).toContain('pt-vol commit failed');
  }, 20_000);

  test('a disk too full to build in: the job starts with an empty Docker cache, and its pruned copy is kept', async () => {
    const root = stickyVm({ mounted: true, usedPct: 80, pruneTo: 20 });
    mkdirSync(join(root, 'mnt/sticky/docker/overlay2'), { recursive: true });
    writeFileSync(join(root, 'mnt/sticky/docker/overlay2/layer'), 'old');
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('sticky disk 80% full; this job starts with an empty Docker cache');
    expect(existsSync(join(root, 'mnt/sticky/docker/overlay2'))).toBe(false);
    expect(existsSync(join(root, 'mnt/sticky/docker'))).toBe(true);
    // The old cache is gone before the commit.
    expect(existsSync(join(root, 'mnt/sticky/.ci/reset-docker'))).toBe(false);
    expect(read(root, 'commit.saw')).not.toContain('reset-leftover');
    expect(read(root, 'docker.log')).toContain('image prune -af');
    expect(read(root, 'pt-vol.args').trim()).toBe(`commit ${join(root, 'mnt/sticky')}`);
    expect(r.stderr).toContain('sticky disk committed');
    expect(JSON.parse(read(root, 'mnt/sticky/.clean-stop'))).toMatchObject({ clean: true, exit: 0 });
  }, 20_000);

  test('a version just under the reset line that every job grows past is reset, not dropped (a copy never kept is a cache never updated)', async () => {
    const root = stickyVm({ mounted: true, usedPct: 65 });
    mkdirSync(join(root, 'mnt/sticky/docker/overlay2'), { recursive: true });
    writeFileSync(join(root, 'df.reset'), '12\n');
    // The job's build takes the disk to 75%; no prune brings it back down.
    runner(root, { job: 'echo 75 > "$RUN_JOB_ROOT/df.pct"; mkdir -p "$MNT/docker/overlay2/new"' });
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain('this job starts with an empty Docker cache');
    expect(r.stderr).toContain('sticky disk still 75% full after pruning; the next job starts with an empty Docker cache');
    expect(existsSync(join(root, 'mnt/sticky/docker/overlay2'))).toBe(false);
    const saw = read(root, 'commit.saw');
    expect(saw.startsWith('stopped\n')).toBe(true);
    // Marked "pruned": the sweep keeps it only from a successful job.
    expect(JSON.parse(saw.split('\n')[1]!)).toMatchObject({ clean: true, reset: 'pruned' });
    expect(r.stderr).toContain('sticky disk committed');
  }, 20_000);

  test('containers the job left running are stopped before the prunes: what they hold does not get a healthy disk reset', async () => {
    // A cancelled job (or `docker compose up -d`) leaves its services up,
    // holding the disk at 75%; once they stop, the prunes see 60%.
    const root = stickyVm({ mounted: true, usedPct: 65 });
    mkdirSync(join(root, 'mnt/sticky/docker/overlay2'), { recursive: true });
    writeFileSync(join(root, 'docker.ps'), 'c0ffee app-db-1\nbeef00 buildx_buildkit_ci0\n');
    writeFileSync(join(root, 'stop.pct'), '60\n');
    runner(root, { job: 'echo 75 > "$RUN_JOB_ROOT/df.pct"' });
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain('the next job starts with an empty Docker cache');
    expect(existsSync(join(root, 'mnt/sticky/docker/overlay2'))).toBe(true);
    const log = read(root, 'docker.log').trim().split('\n');
    // The job's containers stop before the prunes; the buildx builder stays up until the quiesce.
    const stop = log.indexOf('stop -t 10 c0ffee');
    expect(stop).toBeGreaterThan(-1);
    expect(stop).toBeLessThan(log.indexOf('image prune -af'));
    expect(log.slice(0, stop).some(l => l.startsWith('builder prune'))).toBe(true);
    expect(JSON.parse(read(root, 'commit.saw').split('\n')[1]!)).toMatchObject({ clean: true, reset: false });
    expect(r.stderr).toContain('sticky disk committed');
  }, 20_000);

  test('still too full without Docker’s data: not committed, and never the job’s exit code', async () => {
    const root = stickyVm({ mounted: true, usedPct: 90 });
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('sticky disk still 90% full after pruning; the next job starts with an empty Docker cache');
    expect(r.stderr).toContain('sticky disk still 90% full without Docker\'s data; this run\'s sticky disk is not kept');
    expect(read(root, 'pt-vol.args')).toBe('');
    expect(read(root, 'mnt/sticky/.ci/sticky.json')).toBe('');
  }, 20_000);

  test('no disk mounted: Docker on the VM disk, nothing for the job, no commit', async () => {
    const root = stickyVm({ mounted: false });
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(read(root, 'dockerd.args')).toBe('\n');
    expect(r.runnerEnv).not.toContain('CI_STICKY_');
    expect(read(root, 'pt-vol.args')).toBe('');
    // The stale marker is untouched: this VM never had the disk.
    expect(read(root, 'mnt/sticky/.ci/sticky.json')).toContain('stale');
  }, 20_000);
});

// The runner, as far as the sticky disk cares: run the JOB_STARTED hook it
// was given in .env with the job's GITHUB_* environment and event payload,
// then the job itself (a bash snippet, run with the disk at $MNT).
function runner(root: string, o: { env?: Record<string, string>; event?: unknown; job?: string } = {}) {
  const R = '"$RUN_JOB_ROOT"';
  writeFileSync(join(root, 'event.json'), JSON.stringify(o.event ?? {}));
  const env = Object.entries({ GITHUB_EVENT_PATH: join(root, 'event.json'), ...o.env }).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
  writeFileSync(join(root, 'bin/sudo'), `#!/bin/bash
cp .env ${R}/runner.env
hook="$(sed -n 's/^ACTIONS_RUNNER_HOOK_JOB_STARTED=//p' .env | tail -n 1)"
if [ -n "$hook" ]; then env ${env} bash -e "$hook" > ${R}/hook.out 2>&1 || echo "hook failed" >> ${R}/hook.out; fi
MNT=${R}/mnt/sticky
${o.job ?? ''}
`);
  chmodSync(join(root, 'bin/sudo'), 0o755);
}

describe('run-job.sh: a job that never used Docker', () => {
  test('nothing pruned, Docker left alone, nothing committed; the marker says unused', async () => {
    const root = stickyVm({ mounted: true, docker: false });
    runner(root, { job: 'docker info >/dev/null; docker version >/dev/null 2>&1; echo lint ok' });
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('sticky disk unused by this job (Docker never used); not committed');
    // Asked the daemon what happened since the baseline, then nothing else.
    expect(read(root, 'docker.events.args')).toMatch(/^events --since [0-9.]+ --until [0-9.]+ --format/);
    expect(read(root, 'docker.log')).not.toContain('prune');
    expect(read(root, 'docker.log')).not.toContain('stop');
    expect(existsSync(join(root, 'dockerd.stopped'))).toBe(false);
    expect(read(root, 'pt-vol.args')).toBe('');
    expect(JSON.parse(read(root, 'mnt/sticky/.ci/sticky.json'))).toMatchObject({ clean: false, unused: true, exit: 0 });
  }, 20_000);

  test('the daemon recorded an event (a container, a pull, a build): committed as before', async () => {
    const root = stickyVm({ mounted: true, docker: false });
    runner(root, { job: `echo "image pull" >> "$RUN_JOB_ROOT/docker.events"` });
    const r = await runJob(root, '');
    expect(r.stderr).not.toContain('unused');
    expect(read(root, 'docker.log')).toContain('builder prune');
    expect(read(root, 'commit.saw').startsWith('stopped\n')).toBe(true);
    expect(JSON.parse(read(root, 'commit.saw').split('\n')[1]!)).toMatchObject({ clean: true });
    expect(r.stderr).toContain('sticky disk committed');
  }, 20_000);

  test('no event, but the disk changed (a layer made without one, a step’s own files deep down): committed', async () => {
    for (const job of ['mkdir "$MNT/docker/overlay2/new-layer"', 'echo x > "$MNT/cache/a/b/c/d/e"']) {
      const root = stickyVm({ mounted: true, docker: false });
      mkdirSync(join(root, 'mnt/sticky/docker/overlay2'), { recursive: true });
      mkdirSync(join(root, 'mnt/sticky/cache/a/b/c/d'), { recursive: true });
      runner(root, { job });
      const r = await runJob(root, '');
      expect(r.stderr).not.toContain('unused');
      expect(r.stderr).toContain('sticky disk committed');
    }
  }, 30_000);

  test('a file put on the disk with an old mtime still counts (ctime, not mtime)', async () => {
    const root = stickyVm({ mounted: true, docker: false });
    runner(root, { job: 'mkdir -p "$MNT/cache" && touch -t 200001010000 "$MNT/cache/old"' });
    const r = await runJob(root, '');
    expect(r.stderr).toContain('sticky disk committed');
  }, 20_000);

  test('dockerd gone or replaced by the job: its events are not ours to read, so committed as before', async () => {
    const root = stickyVm({ mounted: true, docker: false });
    runner(root, { job: `kill "$(cat "$RUN_JOB_ROOT/dockerd.pid")"; sleep 0.3` });
    const r = await runJob(root, '');
    expect(r.stderr).not.toContain('unused');
  }, 20_000);

  test('a disk emptied at the start (too full to build in) is committed though the job never used Docker: it heals the disk', async () => {
    const root = stickyVm({ mounted: true, docker: false, usedPct: 80, pruneTo: 20 });
    const r = await runJob(root, '');
    expect(r.stderr).toContain('this job starts with an empty Docker cache');
    expect(r.stderr).not.toContain('unused');
    expect(r.stderr).toContain('sticky disk committed');
  }, 20_000);

  test('a disk that filled up during the job is still reset and kept', async () => {
    const root = stickyVm({ mounted: true, docker: false, usedPct: 65 });
    const R = '"$RUN_JOB_ROOT"';
    runner(root, { job: `echo 99 > ${R}/df.pct; sleep 3; echo 65 > ${R}/df.pct` });
    const r = await runJob(root, '');
    expect(r.stderr).not.toContain('unused');
    expect(r.stderr).toContain('the next job starts with an empty Docker cache');
  }, 20_000);
});

describe('run-job.sh: a job whose copy can never be promoted', () => {
  const PR = (head: string) => ({ pull_request: { head: { repo: { full_name: head } } }, repository: { full_name: 'acme/app', default_branch: 'main' } });

  test('a pull request from a fork: Docker used, but nothing pruned, stopped or committed', async () => {
    const root = stickyVm({ mounted: true });
    runner(root, { env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'acme/app', GITHUB_REF: 'refs/pull/7/merge', GITHUB_HEAD_REF: 'patch-1' }, event: PR('mallory/app') });
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('sticky disk not committed: a pull request from a fork (mallory/app)');
    expect(read(root, 'docker.log')).not.toContain('prune');
    expect(existsSync(join(root, 'dockerd.stopped'))).toBe(false);
    expect(read(root, 'pt-vol.args')).toBe('');
    expect(JSON.parse(read(root, 'mnt/sticky/.ci/sticky.json'))).toMatchObject({ clean: false, skipped: 'policy' });
    // The job never saw anything but the hooks: the Docker wait, which runs the sticky disk's.
    expect(r.runnerEnv).toContain(`ACTIONS_RUNNER_HOOK_JOB_STARTED=${join(root, 'run/ci-docker/job-started.sh')}\n`);
    expect(read(root, 'run/ci-docker/job-started.sh')).toContain(`prev='${join(root, 'var/lib/ci/sticky/job-started.sh')}'`);
    expect(read(root, 'hook.out')).toBe('');
  }, 20_000);

  test('a pull request from a branch of the repository itself is not a fork (names compare without case), and still never kept: not committed', async () => {
    const root = stickyVm({ mounted: true });
    runner(root, { env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'acme/app', GITHUB_REF: 'refs/pull/7/merge', GITHUB_HEAD_REF: 'patch-1' }, event: PR('Acme/App') });
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain('from a fork');
    expect(r.stderr).toContain('sticky disk not committed: a job of event pull_request, which never writes the disk');
    expect(read(root, 'docker.log')).not.toContain('prune');
    expect(existsSync(join(root, 'dockerd.stopped'))).toBe(false);
    expect(read(root, 'pt-vol.args')).toBe('');
    expect(JSON.parse(read(root, 'mnt/sticky/.ci/sticky.json'))).toMatchObject({ clean: false, skipped: 'policy' });
  }, 20_000);

  // What the sweep promotes (sticky.ts refusal): a trusted event on the default branch.
  const branchEvent = { repository: { full_name: 'acme/app', default_branch: 'main' } };
  test('a push to the default branch, or a schedule on it, is committed', async () => {
    for (const ev of ['push', 'schedule']) {
      const root = stickyVm({ mounted: true });
      runner(root, { env: { GITHUB_EVENT_NAME: ev, GITHUB_REPOSITORY: 'acme/app', GITHUB_REF: 'refs/heads/main' }, event: branchEvent });
      const r = await runJob(root, '');
      expect(r.stderr).not.toContain('not committed');
      expect(r.stderr).toContain('sticky disk committed');
    }
  }, 40_000);

  test('a push to another branch, or a tag, is not committed', async () => {
    for (const [ref, name] of [['refs/heads/feature/x', 'feature/x'], ['refs/tags/v1.2.3', 'refs/tags/v1.2.3']] as const) {
      const root = stickyVm({ mounted: true });
      runner(root, { env: { GITHUB_EVENT_NAME: 'push', GITHUB_REPOSITORY: 'acme/app', GITHUB_REF: ref }, event: branchEvent });
      const r = await runJob(root, '');
      expect(r.code).toBe(0);
      expect(r.stderr).toContain(`sticky disk not committed: a job on ${name}, not the default branch main`);
      expect(read(root, 'pt-vol.args')).toBe('');
    }
  }, 40_000);

  test('a default branch the payload does not name: committed (unknown is never a skip)', async () => {
    const root = stickyVm({ mounted: true });
    runner(root, { env: { GITHUB_EVENT_NAME: 'push', GITHUB_REPOSITORY: 'acme/app', GITHUB_REF: 'refs/heads/feature/x' }, event: {} });
    const r = await runJob(root, '');
    expect(r.stderr).not.toContain('not committed');
    expect(r.stderr).toContain('sticky disk committed');
  }, 20_000);

  // GitHub's ids decide when the payload has them: a rename changes names, not ids.
  const PRids = (head: string, headId: number, repoId: number) =>
    ({ pull_request: { head: { repo: { full_name: head, id: headId } } }, repository: { full_name: 'acme/app', id: repoId, default_branch: 'main' } });
  const prEnv = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'acme/app', GITHUB_REF: 'refs/pull/7/merge', GITHUB_HEAD_REF: 'patch-1' };

  test('by id: a head repository with another id is a fork, whatever its name', async () => {
    const root = stickyVm({ mounted: true });
    runner(root, { env: prEnv, event: PRids('acme/app', 2002, 1001) });
    const r = await runJob(root, '');
    expect(r.stderr).toContain('sticky disk not committed: a pull request from a fork (acme/app)');
    expect(read(root, 'pt-vol.args')).toBe('');
    expect(read(root, 'var/lib/ci/sticky/job')).toContain('head_repo_id=2002\n');
    expect(read(root, 'var/lib/ci/sticky/job')).toContain('repo_id=1001\n');
  }, 20_000);

  test('by id: the same id under an old name (renamed mid-pull-request) is the repository itself', async () => {
    const root = stickyVm({ mounted: true });
    runner(root, { env: prEnv, event: PRids('acme/old-name', 1001, 1001) });
    const r = await runJob(root, '');
    expect(r.stderr).not.toContain('from a fork');
    expect(r.stderr).toContain('sticky disk not committed: a job of event pull_request');
  }, 20_000);

  test('the repository id from GITHUB_REPOSITORY_ID when the payload has none', async () => {
    const root = stickyVm({ mounted: true });
    const event = { pull_request: { head: { repo: { full_name: 'acme/app', id: 2002 } } }, repository: { full_name: 'acme/app', default_branch: 'main' } };
    runner(root, { env: { ...prEnv, GITHUB_REPOSITORY_ID: '1001' }, event });
    const r = await runJob(root, '');
    expect(r.stderr).toContain('sticky disk not committed: a pull request from a fork (acme/app)');
  }, 20_000);

  test('the hook it replaced (the git warm cache’s) still runs; no hook output, no skip', async () => {
    const root = stickyVm({ mounted: true });
    writeFileSync(join(root, 'git-hook.sh'), `#!/bin/bash
echo git hook ran > "${join(root, 'git-hook.ran')}"
`);
    runner(root, { env: { GITHUB_EVENT_NAME: 'push', GITHUB_REPOSITORY: 'acme/app', GITHUB_REF: 'refs/heads/main' } });
    const r = await runJob(root, `ACTIONS_RUNNER_HOOK_JOB_STARTED=${join(root, 'git-hook.sh')}\n`);
    expect(read(root, 'git-hook.ran')).toBe('git hook ran\n');
    expect(r.runnerEnv.match(/ACTIONS_RUNNER_HOOK_JOB_STARTED=/g)?.length).toBe(1);
    expect(r.stderr).toContain('sticky disk committed');
  }, 20_000);

  test('no word from the hook (the job never started): never a skip', async () => {
    const root = stickyVm({ mounted: true });
    const r = await runJob(root, '');
    expect(r.stderr).toContain('sticky disk committed');
  }, 20_000);
});

// A job that needs room on the sticky disk: the runner stub reads df when
// it starts (Docker and the build begin there) and fails as a build out of
// space would when less than NEED percent of the disk is free.
function needsRoom(root: string, needPct: number) {
  const R = '"$RUN_JOB_ROOT"';
  writeFileSync(join(root, 'bin/sudo'), `#!/bin/bash
cp .env ${R}/runner.env
read -r _ size used < <(df -B1 --output=size,used ${R}/mnt/sticky | tail -n 1 | { read a b; echo x $a $b; })
free=$(( (size - used) * 100 / size ))
echo $free > ${R}/job.free
[ $free -ge ${needPct} ] || { echo "job: no space left on device (${'$'}free% free)" >&2; exit 1; }
`);
  chmodSync(join(root, 'bin/sudo'), 0o755);
}

describe('run-job.sh: room to build when the job starts', () => {
  test('a reset frees the old cache before the job starts, not while it runs', async () => {
    // 80% full, all of it the old Docker cache; its removal takes a while.
    const root = stickyVm({ mounted: true, usedPct: 80 });
    mkdirSync(join(root, 'mnt/sticky/docker/overlay2'), { recursive: true });
    writeFileSync(join(root, 'mnt/sticky/docker/overlay2/layer'), 'old');
    const R = '"$RUN_JOB_ROOT"';
    // df: the old bytes stay allocated until rm has really removed them.
    writeFileSync(join(root, 'bin/df'), `#!/bin/bash
m=${R}/mnt/sticky
if [ -e $m/.ci/reset-docker ] || [ -e $m/docker/overlay2 ]; then p=80; else p=5; fi
printf "1B-blocks Used\\n107374182400 %s\\n" "$(( p * 1073741824 ))"
`);
    chmodSync(join(root, 'bin/df'), 0o755);
    writeFileSync(join(root, 'bin/rm'), `#!/bin/bash
for a in "$@"; do case "$a" in */docker|*reset-docker) [ -e "$a" ] && sleep 2;; esac; done
exec /bin/rm "$@"
`);
    chmodSync(join(root, 'bin/rm'), 0o755);
    needsRoom(root, 40);
    const r = await runJob(root, '');
    expect(r.stderr).toContain('sticky disk 80% full; this job starts with an empty Docker cache');
    // The job was told the cache is empty: the disk it builds on must be too.
    expect(r.stderr).not.toContain('no space left on device');
    expect(Number(read(root, 'job.free'))).toBeGreaterThanOrEqual(40);
  }, 20_000);

  test('a job that fills the disk leaves the next one an empty cache, marked so it is kept even if the job failed', async () => {
    // 65% full: under RESET (70), so setup keeps the cache. The build fills
    // the disk, fails, and cleans up after itself before the job ends: only
    // the watch during the job sees it. Without the reset, the sweep
    // drops a failed job's copy and the next VM forks the same 65% and fails.
    const root = stickyVm({ mounted: true, usedPct: 65 });
    mkdirSync(join(root, 'mnt/sticky/docker/overlay2'), { recursive: true });
    writeFileSync(join(root, 'mnt/sticky/docker/overlay2/layer'), 'old');
    const R = '"$RUN_JOB_ROOT"';
    writeFileSync(join(root, 'bin/sudo'), `#!/bin/bash
echo 99 > ${R}/df.pct; sleep 3; echo 65 > ${R}/df.pct
echo "job: no space left on device" >&2
`);
    chmodSync(join(root, 'bin/sudo'), 0o755);
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('sticky disk reached 99% full during the job; the next job starts with an empty Docker cache');
    expect(existsSync(join(root, 'mnt/sticky/docker/overlay2'))).toBe(false);
    expect(existsSync(join(root, 'mnt/sticky/docker'))).toBe(true);
    // Not pruned (it is emptied), and emptied with Docker down.
    expect(read(root, 'docker.log')).not.toContain('prune');
    const saw = read(root, 'commit.saw');
    expect(saw.startsWith('stopped\n')).toBe(true);
    expect(JSON.parse(saw.split('\n')[1]!)).toMatchObject({ clean: true, reset: true });
    expect(r.stderr).toContain('sticky disk committed');
  }, 20_000);

  test('a disk full of something other than Docker: resetting frees nothing, so the copy is not kept', async () => {
    // A step's own files hold the disk at 99% whatever Docker does: a copy
    // marked reset would be kept although the next job has no more room.
    const root = stickyVm({ mounted: true, usedPct: 99 });
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('sticky disk still 99% full without Docker\'s data; this run\'s sticky disk is not kept');
    expect(read(root, 'pt-vol.args')).toBe('');
  }, 20_000);

  test('a job that never fills the disk: its copy is not marked reset', async () => {
    const root = stickyVm({ mounted: true, usedPct: 65 });
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(JSON.parse(read(root, 'commit.saw').split('\n')[1]!)).toMatchObject({ clean: true, reset: false });
  }, 20_000);
});

// The runner starts alongside dockerd instead of after it: GitHub needs
// seconds to hand it a job, the daemon about one. The job-started hook holds
// the job's first step (and the sticky baseline is taken) until it answers.
describe('run-job.sh: the runner does not wait for dockerd', () => {
  function slowDockerd(root: string, upAfter: number) {
    const R = '"$RUN_JOB_ROOT"';
    const exe = (p: string, body: string) => { writeFileSync(join(root, p), `#!/bin/bash\n${body}\n`); chmodSync(join(root, p), 0o755); };
    exe('bin/dockerd', [
      `printf "%s\\n" "$@" > ${R}/dockerd.args; echo $$ > ${R}/dockerd.pid`,
      `trap 'rm -f ${R}/dockerd.up; touch ${R}/dockerd.stopped; exit 0' TERM`,
      `sleep ${upAfter}; date +%s%N > ${R}/dockerd.upat; touch ${R}/dockerd.up; echo 'msg="API listen on /var/run/docker.sock"'`,
      `while [ -d ${R} ]; do sleep 0.1; done`,
    ].join('\n'));
  }
  const at = (root: string, f: string) => Number(read(root, f).trim());

  test('the runner starts before the daemon answers; the first step waits for it', async () => {
    const root = stickyVm({ mounted: true });
    slowDockerd(root, 1.5);
    const R = '"$RUN_JOB_ROOT"';
    writeFileSync(join(root, 'bin/sudo'), `#!/bin/bash
date +%s%N > ${R}/runner.started
cp .env ${R}/runner.env
hook="$(sed -n 's/^ACTIONS_RUNNER_HOOK_JOB_STARTED=//p' .env | tail -n 1)"
bash -e "$hook" > ${R}/hook.out 2>&1 || echo "hook failed" >> ${R}/hook.out
date +%s%N > ${R}/step.started
`);
    chmodSync(join(root, 'bin/sudo'), 0o755);
    const r = await runJob(root, '');
    expect(r.code).toBe(0);
    expect(at(root, 'runner.started')).toBeLessThan(at(root, 'dockerd.upat'));
    expect(at(root, 'step.started')).toBeGreaterThan(at(root, 'dockerd.upat'));
    expect(read(root, 'hook.out')).not.toContain('failed');
    expect(read(root, 'hook.out')).not.toContain('not answering');
    // The sticky disk's hook still ran after the wait, and its baseline was taken.
    expect(existsSync(join(root, 'var/lib/ci/sticky/job'))).toBe(true);
    expect(read(root, 'docker.events.args')).toMatch(/^events --since [0-9.]+ /);
  }, 20_000);

  test('a daemon that never answers stops the runner and exits 3, as before', async () => {
    const root = stickyVm({ mounted: true });
    slowDockerd(root, 3600);
    const R = '"$RUN_JOB_ROOT"';
    writeFileSync(join(root, 'bin/sudo'), `#!/bin/bash\ndate +%s%N > ${R}/runner.started\ntrap 'touch ${R}/runner.stopped; exit 143' TERM\nwhile :; do sleep 0.1; done\n`);
    chmodSync(join(root, 'bin/sudo'), 0o755);
    const r = await runJob(root, '');
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('dockerd did not come up');
    expect(existsSync(join(root, 'runner.stopped'))).toBe(true);
    expect(read(root, 'pt-vol.args')).toBe('');
  }, 90_000);
});

describe('run-job.sh: a sticky disk Docker cannot keep its data on', () => {
  test('a shared (FUSE) volume: Docker stays on the VM disk, the job is told nothing, nothing committed', async () => {
    for (const fstype of ['fuse.nodefs', 'virtiofs']) {
      const root = stickyVm({ mounted: true });
      writeFileSync(join(root, 'bin/findmnt'), `#!/bin/bash\necho ${fstype}\n`);
      chmodSync(join(root, 'bin/findmnt'), 0o755);
      const r = await runJob(root, '');
      expect(r.code).toBe(0);
      expect(r.stderr).toContain(`sticky disk is ${fstype}, which Docker cannot keep its data on`);
      expect(read(root, 'dockerd.args')).toBe('\n');
      expect(r.runnerEnv).not.toContain('PT_STICKY_DISK');
      expect(read(root, 'pt-vol.args')).toBe('');
    }
  }, 40_000);
});
