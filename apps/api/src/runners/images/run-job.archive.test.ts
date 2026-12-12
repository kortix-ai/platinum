// Runners: package archive steering (run-job.archive.sh), locally: the probe
// under a temporary root with stub getent and curl. Addresses that deliver
// every byte near the best rate are fast; those far below it are dead and
// go to the fast ones (a random one per connection); anything in between is
// left alone. The job-started hook waits for the probe and logs its decision.
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, 'run-job.archive.sh');
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'ci-archive-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Stub getent and curl under root/stub-bin. speeds: address → [bytes delivered, seconds]; null = curl fails. */
function stubs(root: string, speeds: Record<string, [number, number] | null>, curlDelay = 0) {
  const bin = join(root, 'stub-bin');
  mkdirSync(bin, { recursive: true });
  const exe = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  const ips = Object.keys(speeds);
  exe('getent', ips.map(ip => `echo "${ip}      STREAM $2"`).join('\n'));
  // The stub reads the address from --resolve host:80:ip and answers per the table.
  exe('curl', [
    curlDelay ? `sleep ${curlDelay}` : '',
    'ip=""; prev=""; for a in "$@"; do [ "$prev" = --resolve ] && ip="${a##*:}"; prev="$a"; done',
    'echo "$@" >> "$RUN_JOB_ROOT/curl.args"',
    'case "$ip" in',
    ...ips.map(ip => speeds[ip] ? `  ${ip}) echo "${speeds[ip]![0]} ${speeds[ip]![1]}" ;;` : `  ${ip}) echo "0 2.0"; exit 28 ;;`),
    'esac',
  ].join('\n'));
  return bin;
}

function probe(speeds: Record<string, [number, number] | null>, env: Record<string, string> = {}) {
  const root = tempRoot();
  const bin = stubs(root, speeds);
  const r = Bun.spawnSync(['bash', '-c', `. "${SCRIPT}"; ci_archive_probe "$RUN_JOB_ROOT"`], {
    env: { PATH: `${bin}:${process.env.PATH}`, RUN_JOB_ROOT: root, CI_ARCHIVE_STEER: '0', ...env },
  });
  const nftFile = join(root, 'run/ci/archive.nft');
  const done = join(root, 'var/lib/ci/archive/done');
  return {
    out: r.stdout.toString() + r.stderr.toString(),
    code: r.exitCode,
    nft: existsSync(nftFile) ? readFileSync(nftFile, 'utf8') : null,
    done: existsSync(done) ? readFileSync(done, 'utf8') : null,
    curlArgs: existsSync(join(root, 'curl.args')) ? readFileSync(join(root, 'curl.args'), 'utf8') : '',
    root,
  };
}

const FULL = 262144;

describe('archive steering: the probe', () => {
  test('dead addresses go to every fast one, a random one per connection', () => {
    const r = probe({
      '91.189.90.11': [FULL, 0.4],
      '91.189.91.81': [52000, 3.0],
      '91.189.91.82': null,
      '91.189.92.22': [FULL, 0.15],
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain('archive steer: 91.189.91.81 91.189.91.82 -> 91.189.90.11 91.189.92.22 (2 of 4 addresses fast)');
    expect(r.nft).toContain('ip daddr { 91.189.91.81, 91.189.91.82 } tcp dport 80 dnat to numgen random mod 2 map { 0 : 91.189.90.11, 1 : 91.189.92.22 }');
    // Both the VM's own traffic and what it forwards (containers, docker build).
    expect(r.nft).toContain('type nat hook prerouting');
    expect(r.nft).toContain('type nat hook output');
    // Re-runnable: the table is replaced, never duplicated.
    expect(r.nft).toContain('delete table ip ci_archive');
    // The probe is a ranged GET with the archive's host name, against each address.
    expect(r.curlArgs).toContain('-r 0-262143');
    expect(r.curlArgs).toContain('--resolve archive.ubuntu.com:80:91.189.91.82');
    // The decision is kept for the job-started hook; scratch files are gone.
    expect(r.done).toMatch(/^91\.189\.91\.81 91\.189\.91\.82 -> .*; probe [0-9.]+s\n$/);
    expect(existsSync(join(r.root, 'var/lib/ci/archive/probe'))).toBe(false);
  });

  test('one fast address: a plain dnat', () => {
    const r = probe({ '10.0.0.1': [FULL, 0.1], '10.0.0.2': null });
    expect(r.nft).toContain('ip daddr { 10.0.0.2 } tcp dport 80 dnat to 10.0.0.1\n');
  });

  test('a host under load: a slowish address is left alone, not steered', () => {
    // Best 2.6 MB/s. 200 KB in 3 s (67 KB/s) is under 1/10 of it: dead.
    // 250 KB in 0.5 s (500 KB/s): short of every byte, but not 10x slower: unsure.
    // Every byte at 300 KB/s: under 1/4 of the best, so not a target: unsure.
    const r = probe({
      '10.0.0.1': [FULL, 0.1],
      '10.0.0.2': [200000, 3.0],
      '10.0.0.3': [250000, 0.5],
      '10.0.0.4': [FULL, 0.87],
    });
    expect(r.out).toContain('10.0.0.2 -> 10.0.0.1 (1 of 4 addresses fast); unsure, left alone: 10.0.0.3 10.0.0.4');
    expect(r.nft).toContain('ip daddr { 10.0.0.2 } tcp dport 80 dnat to 10.0.0.1\n');
  });

  test('every address slow alike (a loaded host): nothing steered', () => {
    const r = probe({ '10.0.0.1': [FULL, 2.5], '10.0.0.2': [200000, 3.0], '10.0.0.3': [FULL, 2.9] });
    expect(r.out).toContain('2 of 3 addresses fast, none dead; nothing steered; unsure, left alone: 10.0.0.2');
    expect(r.nft).toBeNull();
  });

  test('every address fast: nothing steered', () => {
    const r = probe({ '10.0.0.1': [FULL, 0.1], '10.0.0.2': [FULL, 0.2] });
    expect(r.out).toContain('2 of 2 addresses fast, none dead; nothing steered');
    expect(r.nft).toBeNull();
  });

  test('no address fast (no egress at all): nothing steered', () => {
    const r = probe({ '10.0.0.1': null, '10.0.0.2': [1000, 3] });
    expect(r.out).toContain('nothing steered');
    expect(r.nft).toBeNull();
    expect(r.done).toContain('nothing steered');
  });

  test('an address shared by both host names is probed once', () => {
    const r = probe({ '10.0.0.1': [FULL, 0.1], '10.0.0.2': null });
    expect(r.curlArgs.split('\n').filter(l => l.includes(':80:10.0.0.2')).length).toBe(1);
  });
});

describe('archive steering: at boot and at job start', () => {
  function boot(root: string, bin: string, env: Record<string, string> = {}) {
    return Bun.spawnSync(['bash', '-c', `. "${SCRIPT}"; wait`], {
      env: { PATH: `${bin}:${process.env.PATH}`, RUN_JOB_ROOT: root, ...env },
    });
  }
  const hookOf = (root: string) => readFileSync(join(root, 'home/runner/actions-runner/.env'), 'utf8')
    .match(/^ACTIONS_RUNNER_HOOK_JOB_STARTED=(.*)$/m)?.[1];

  test('the hook waits for the probe, logs its decision and runs the hook it replaced', () => {
    const root = tempRoot();
    const bin = stubs(root, { '10.0.0.1': [FULL, 0.1], '10.0.0.2': null }, 1);
    mkdirSync(join(root, 'home/runner/actions-runner'), { recursive: true });
    writeFileSync(join(root, 'git-hook.sh'), 'echo "Git warm cache: ok"\n');
    writeFileSync(join(root, 'home/runner/actions-runner/.env'), `FOO=1\nACTIONS_RUNNER_HOOK_JOB_STARTED=${join(root, 'git-hook.sh')}\n`);
    // The hook starts right away, while the probe is still running (curl takes 1 s).
    const r = Bun.spawnSync(['bash', '-c', `. "${SCRIPT}"; bash "$(sed -n 's/^ACTIONS_RUNNER_HOOK_JOB_STARTED=//p' "$RUN_JOB_ROOT/home/runner/actions-runner/.env")"`], {
      env: { PATH: `${bin}:${process.env.PATH}`, RUN_JOB_ROOT: root },
    });
    const out = r.stdout.toString();
    expect(out).toMatch(/^Ubuntu archive: 10\.0\.0\.2 -> 10\.0\.0\.1 \(1 of 2 addresses fast\); probe [0-9.]+s\nGit warm cache: ok\n$/);
    const env = readFileSync(join(root, 'home/runner/actions-runner/.env'), 'utf8');
    expect(env).toContain('FOO=1\n');
    expect(env.match(/ACTIONS_RUNNER_HOOK_JOB_STARTED=/g)?.length).toBe(1);
    expect(hookOf(root)).toBe(join(root, 'var/lib/ci/archive/job-started.sh'));
    expect(readFileSync(join(root, 'var/log/ci-archive.log'), 'utf8')).toContain('archive steer: 10.0.0.2 -> 10.0.0.1');
  });

  test('the wait is bounded: a probe that never finishes does not hold the job', () => {
    const root = tempRoot();
    const bin = stubs(root, { '10.0.0.1': [FULL, 0.1] }, 5);
    mkdirSync(join(root, 'home/runner/actions-runner'), { recursive: true });
    const t0 = Date.now();
    const r = Bun.spawnSync(['bash', '-c', `. "${SCRIPT}"; bash "$(sed -n 's/^ACTIONS_RUNNER_HOOK_JOB_STARTED=//p' "$RUN_JOB_ROOT/home/runner/actions-runner/.env")"`], {
      env: { PATH: `${bin}:${process.env.PATH}`, RUN_JOB_ROOT: root, CI_ARCHIVE_WAIT_S: '1' },
    });
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain('Ubuntu archive: probe not finished after 1s; nothing steered yet');
  });

  test('the hook is woken through done.fifo when the probe ends, not by looking for done on a timer', async () => {
    const root = tempRoot();
    // A probe that is still running for the whole test (curl takes 20 s).
    const bin = stubs(root, { '10.0.0.1': [FULL, 0.1] }, 20);
    mkdirSync(join(root, 'home/runner/actions-runner'), { recursive: true });
    const env = { PATH: `${bin}:${process.env.PATH}`, RUN_JOB_ROOT: root, CI_ARCHIVE_WAIT_S: '30' };
    const hook = Bun.spawn(['bash', '-c', `. "${SCRIPT}"; bash "$(sed -n 's/^ACTIONS_RUNNER_HOOK_JOB_STARTED=//p' "$RUN_JOB_ROOT/home/runner/actions-runner/.env")"`], { env, stdout: 'pipe' });
    await Bun.sleep(500);
    const fifo = join(root, 'var/lib/ci/archive/done.fifo');
    expect(statSync(fifo).isFIFO()).toBe(true);
    // The wake alone (no done written): a hook that looked for done on a
    // timer would sit out its 30 s.
    const t0 = Date.now();
    Bun.spawnSync(['bash', '-c', `printf 'done\\n' 3<>"$1" >&3`, '_', fifo]);
    const out = await new Response(hook.stdout).text();
    await hook.exited;
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(out).toContain('Ubuntu archive: probe not finished');
  }, 20_000);

  test('CI_ARCHIVE_STEER=0 starts nothing and installs no hook', () => {
    const root = tempRoot();
    const bin = stubs(root, { '10.0.0.1': [FULL, 0.1] });
    mkdirSync(join(root, 'home/runner/actions-runner'), { recursive: true });
    writeFileSync(join(root, 'home/runner/actions-runner/.env'), 'FOO=1\n');
    const r = boot(root, bin, { CI_ARCHIVE_STEER: '0' });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(root, 'var/lib/ci/archive'))).toBe(false);
    expect(hookOf(root)).toBeUndefined();
  });
});
