// run-job.sh under a temporary root, with dockerd, docker, sudo and the
// runner stubbed: what the runner is started with, and what reaches its .env.
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, 'run-job.sh');
let root = '';
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

function rig(runnerExit = 0): { root: string; bin: string } {
  root = mkdtempSync(join(tmpdir(), 'run-job-'));
  const bin = join(root, 'stub-bin');
  const home = join(root, 'home/runner/actions-runner');
  for (const d of [bin, home, join(root, 'opt/ci'), join(root, 'var/log'), join(root, 'run')]) mkdirSync(d, { recursive: true });
  const exe = (p: string, body: string) => { writeFileSync(p, `#!/bin/bash\n${body}\n`); chmodSync(p, 0o755); };
  // docker answers once dockerd has started.
  exe(join(bin, 'docker'), `[ -e "${root}/dockerd-up" ]`);
  exe(join(bin, 'dockerd'), `touch "${root}/dockerd-up"; sleep 5`);
  // sudo -u runner -H <cmd...>
  exe(join(bin, 'sudo'), 'shift 3; exec "$@"');
  exe(join(home, 'run.sh'), `printf '%s\\n' "$@" > "${root}/runner-args"; exit ${runnerExit}`);
  writeFileSync(join(root, 'opt/ci/runner-base.env'), 'ImageOS=ubuntu24\nACTIONS_RUNNER_HOOK_JOB_STARTED=/base/hook.sh\n');
  return { root, bin };
}

async function runJob(r: { root: string; bin: string }, stdin: string) {
  const p = Bun.spawn(['bash', SCRIPT], {
    stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe',
    env: { PATH: `${r.bin}:/usr/bin:/bin`, RUN_JOB_ROOT: r.root },
  });
  const code = await p.exited;
  return { code, stderr: await new Response(p.stderr).text() };
}

test('no JIT config on stdin: exits 2 without starting anything', async () => {
  const r = rig();
  const res = await runJob(r, '');
  expect(res.code).toBe(2);
  expect(res.stderr).toContain('no JIT config');
});

test('the runner gets the JIT config as its argument and its exit is the script\'s', async () => {
  const r = rig(7);
  const res = await runJob(r, 'ENCODED-JIT\n');
  expect(res.code).toBe(7);
  expect(readFileSync(join(r.root, 'runner-args'), 'utf8')).toBe('--jitconfig\nENCODED-JIT\n');
  const env = readFileSync(join(r.root, 'home/runner/actions-runner/.env'), 'utf8');
  expect(env).toContain('ImageOS=ubuntu24\n');
  // The docker wait hook replaces the image's job-started hook and chains to it.
  const hook = join(r.root, 'run/ci-docker/job-started.sh');
  expect(env).toContain(`ACTIONS_RUNNER_HOOK_JOB_STARTED=${hook}\n`);
  expect(env).not.toContain('/base/hook.sh');
  expect(readFileSync(hook, 'utf8')).toContain("prev='/base/hook.sh'");
});
