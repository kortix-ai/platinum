// Runners: run-job.sh under a temporary root (testVm.ts), with dockerd,
// docker, sudo and the runner stubbed: how the runner is started and with
// what, the host cache's results URL, /tmp, and a warm template's images.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IMAGES_DIR, makeVmRoot, runJob } from './testVm';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const vm = (o?: Parameters<typeof makeVmRoot>[0]) => { const v = makeVmRoot(o); cleanups.push(v.cleanup); return v; };
const read = (root: string, f: string) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');

/** A stand-in for the host's runner cache: /healthz answers `body` when `healthy`. */
function fakeCache(healthy = true, body = 'platinum-runner-cache ok\n') {
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r) => (new URL(r.url).pathname === '/healthz' && healthy ? new Response(body) : new Response('no', { status: 503 })) });
  cleanups.push(() => s.stop(true));
  return s;
}

describe('run-job.sh: the runner', () => {
  test('no JIT config on stdin: exits 2 without starting anything', async () => {
    const { root } = vm();
    const r = await runJob(root, '', { jit: '' });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('no JIT config');
    expect(r.args).toBe('');
  });

  test('the JIT config reaches the runner in its input environment, never in argv; its exit is the script\'s', async () => {
    const { root } = vm();
    const r = await runJob(root, 'KEEP=1\n', { jit: 'ENCODED-JIT', env: { RUNNER_EXIT: '7' } });
    expect(r.code).toBe(7);
    expect(r.args.trim().split('\n')).toEqual(['--preserve-env=ACTIONS_RUNNER_INPUT_JITCONFIG', '-u', 'runner', '-H', './run.sh']);
    expect(r.args).not.toContain('ENCODED-JIT');
    expect(r.jit).toBe('ENCODED-JIT');
    // The image's baseline first, then what was there, so that wins.
    expect(r.runnerEnv).toStartWith('LANG=C.UTF-8\nKEEP=1\n');
    expect(statSync(join(root, 'home/runner/actions-runner/.env')).mode & 0o777).toBe(0o600);
  });

  test('agent settings after the JIT config go to /opt/platinum/agent.env (only the known keys), never to the runner or argv', async () => {
    const { root } = vm();
    const r = await runJob(root, '', { jit: 'ENCODED-JIT\nPT_TESTS_URL=https://api.example.test\nPT_TESTS_TOKEN=ptt_secret\nEVIL=1' });
    expect(r.code).toBe(0);
    expect(r.jit).toBe('ENCODED-JIT');
    const env = read(root, 'opt/platinum/agent.env');
    expect(env).toBe('PT_TESTS_URL=https://api.example.test\nPT_TESTS_TOKEN=ptt_secret\n');
    expect(statSync(join(root, 'opt/platinum/agent.env')).mode & 0o777).toBe(0o640);
    expect(r.args).not.toContain('ptt_secret');
    expect(r.runnerEnv).not.toContain('ptt_secret');
  });

  test('no agent settings: no agent.env', async () => {
    const { root } = vm();
    const r = await runJob(root, '', { jit: 'ENCODED-JIT' });
    expect(r.code).toBe(0);
    expect(existsSync(join(root, 'opt/platinum/agent.env'))).toBe(false);
  });

  test('the docker wait hook replaces the image\'s job-started hook and chains to it', async () => {
    const v = vm();
    v.exe('bin/docker', `[ -e "${v.root}/dockerd-up" ]`);
    v.exe('bin/dockerd', `touch "${v.root}/dockerd-up"; echo 'level=info msg="API listen on /var/run/docker.sock"'; sleep 5`);
    writeFileSync(join(v.root, 'opt/ci/runner-base.env'), 'ImageOS=ubuntu24\nACTIONS_RUNNER_HOOK_JOB_STARTED=/base/hook.sh\n');
    const r = await runJob(v.root, null);
    expect(r.code).toBe(0);
    const hook = join(v.root, 'run/ci-docker/job-started.sh');
    expect(r.runnerEnv).toContain(`ACTIONS_RUNNER_HOOK_JOB_STARTED=${hook}\n`);
    expect(r.runnerEnv).not.toContain('/base/hook.sh');
    expect(readFileSync(hook, 'utf8')).toContain("prev='/base/hook.sh'");
  });

  test('dockerd is waited for by its own "API listen on" line, not by asking it on a timer', async () => {
    const v = vm();
    v.exe('bin/docker', `[ -e "${v.root}/dockerd-up" ]`);
    // Answers 0.3 s in, and says so; the backstop look would come only after 1 s.
    v.exe('bin/dockerd', `sleep 0.3; touch "${v.root}/dockerd-up"; echo 'level=info msg="API listen on /var/run/docker.sock"'; sleep 5`);
    rmSync(join(v.root, 'var/run/docker.sock'));
    const r = await runJob(v.root, '');
    expect(r.code).toBe(0);
    const t = r.trace!;
    expect(t.dockerd_ready! - t.dockerd_spawned!).toBeGreaterThan(0.25);
    expect(t.dockerd_ready! - t.dockerd_spawned!).toBeLessThan(0.9);
    // Its whole output still lands in its log.
    expect(read(v.root, 'var/log/dockerd.log')).toContain('API listen on /var/run/docker.sock');
  }, 20_000);

  test('no daemon socket: dockerd is started without asking docker first', async () => {
    const v = vm();
    v.exe('bin/docker', `echo "$@" >> "${v.root}/docker.calls"; [ -e "${v.root}/dockerd-up" ]`);
    v.exe('bin/dockerd', `touch "${v.root}/dockerd-up"; echo 'msg="API listen on /var/run/docker.sock"'; sleep 5`);
    rmSync(join(v.root, 'var/run/docker.sock'));
    const r = await runJob(v.root, '');
    expect(r.code).toBe(0);
    // One look once it says it listens, none before it was started.
    expect(read(v.root, 'docker.calls')).toBe('info\n');
  }, 20_000);

  test('a daemon that exits before it listens stops the runner at once, not after 60 s', async () => {
    const v = vm();
    v.exe('bin/docker', 'exit 1');
    v.exe('bin/dockerd', 'echo "failed to start daemon" >&2; exit 1');
    v.exe('bin/sudo', 'sleep 120');
    const t0 = Date.now();
    const r = await runJob(v.root, '');
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('dockerd did not come up');
    expect(r.stderr).toContain('failed to start daemon');
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 30_000);

  test('the job-started hook is woken through ready.fifo, not by looking for ready on a timer', async () => {
    const v = vm();
    v.exe('bin/docker', `[ -e "${v.root}/dockerd-up" ]`);
    v.exe('bin/dockerd', `touch "${v.root}/dockerd-up"; echo 'msg="API listen on /var/run/docker.sock"'; sleep 5`);
    rmSync(join(v.root, 'var/run/docker.sock'));
    expect((await runJob(v.root, '')).code).toBe(0);
    const dir = join(v.root, 'run/ci-docker');
    expect(statSync(join(dir, 'ready.fifo')).isFIFO()).toBe(true);
    // As if the job came before the daemon: no ready yet, then a wake alone
    // (no ready written) lets the hook go on at once, where a 60 s look would not.
    rmSync(join(dir, 'ready'));
    const t0 = Date.now();
    const hook = Bun.spawn(['bash', join(dir, 'job-started.sh')], { stdout: 'pipe' });
    await Bun.sleep(300);
    Bun.spawnSync(['bash', '-c', `printf 'ready\\n' 3<>"$1" >&3`, '_', join(dir, 'ready.fifo')]);
    const out = await new Response(hook.stdout).text();
    expect(await hook.exited).toBe(0);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(out).toContain('the daemon is not answering yet');
  }, 30_000);

  test('without ready.fifo the job-started hook still waits for ready, looking for it, never letting the first step go early', async () => {
    const v = vm();
    v.exe('bin/docker', `[ -e "${v.root}/dockerd-up" ]`);
    v.exe('bin/dockerd', `touch "${v.root}/dockerd-up"; echo 'msg="API listen on /var/run/docker.sock"'; sleep 5`);
    rmSync(join(v.root, 'var/run/docker.sock'));
    expect((await runJob(v.root, '')).code).toBe(0);
    const dir = join(v.root, 'run/ci-docker');
    // As if the fifo could not be made: no ready yet, no fifo.
    rmSync(join(dir, 'ready'));
    rmSync(join(dir, 'ready.fifo'));
    const t0 = Date.now();
    const hook = Bun.spawn(['bash', join(dir, 'job-started.sh')], { stdout: 'pipe' });
    await Bun.sleep(500);
    expect(hook.exitCode).toBeNull();
    writeFileSync(join(dir, 'ready'), '');
    const out = await new Response(hook.stdout).text();
    expect(await hook.exited).toBe(0);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(500);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(out).not.toContain('the daemon is not answering yet');
  }, 30_000);

  test('a daemon that never answers stops the runner and exits 3', async () => {
    const v = vm();
    v.exe('bin/docker', 'exit 1');
    v.exe('bin/dockerd', 'sleep 120');
    v.exe('bin/sudo', 'sleep 120');
    const t0 = Date.now();
    const r = await runJob(v.root, '');
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('dockerd did not come up');
    expect(Date.now() - t0).toBeLessThan(90_000);
  }, 100_000);
});

describe('run-job.sh: the start trace', () => {
  test('each phase is a line in /run/ci-trace on the guest clock, in order; the runner\'s output passes through and marks it listening and taking its job', async () => {
    const v = vm();
    v.exe('bin/sudo', 'echo "Current runner version: \'2.338.2\'"; echo "2026-12-04 10:00:00Z: Listening for Jobs"; echo "2026-12-04 10:00:01Z: Running job: build"; exit 0');
    const t0 = Date.now() / 1000;
    const r = await runJob(v.root, '');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Listening for Jobs\n');
    expect(r.stdout).toContain('Running job: build\n');
    const lines = read(v.root, 'run/ci-trace').trim().split('\n').map((l) => l.split(' '));
    const names = lines.map((l) => l[0]);
    for (const n of ['runjob.start', 'runjob.jit', 'runjob.stdin', 'cache_probe', 'hooks', 'tmp', 'sysctl', 'bbr', 'rcvbuf', 'remount',
      'docker_config', 'sticky', 'dockerd_spawned', 'env', 'runner_exec', 'dockerd_ready', 'ready', 'runner_exit', 'runner.listening', 'runner.job']) {
      expect(names).toContain(n);
    }
    // The script's own phases in the order it runs them.
    const own = names.filter((n) => !n!.startsWith('runner.'));
    expect(own.slice(0, 3)).toEqual(['runjob.start', 'runjob.jit', 'runjob.stdin']);
    expect(own.at(-1)).toBe('runner_exit');
    expect(names.indexOf('runner.listening')).toBeLessThan(names.indexOf('runner.job'));
    // Wall-clock seconds with a fraction, never going back.
    const ts = lines.map((l) => Number(l[1]));
    for (const t of ts) { expect(t).toBeGreaterThan(t0 - 5); expect(t).toBeLessThan(t0 + 120); }
    const ownTs = lines.filter((l) => !l[0]!.startsWith('runner.')).map((l) => Number(l[1]));
    for (let i = 1; i < ownTs.length; i++) expect(ownTs[i]!).toBeGreaterThanOrEqual(ownTs[i - 1]!);
  });

  test('a trace that cannot be written is no failure and no noise', async () => {
    const v = vm();
    rmSync(join(v.root, 'run'), { recursive: true, force: true });
    const r = await runJob(v.root, '');
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain('ci-trace');
  });
});

describe('run-job.sh: the host runner cache', () => {
  test('a cache that answers /healthz is the job\'s results URL, ahead of the baseline', async () => {
    const { root } = vm();
    const c = fakeCache();
    const url = `http://127.0.0.1:${c.port}/`;
    const r = await runJob(root, '', { env: { CI_RUNNER_CACHE_URL: url } });
    expect(r.code).toBe(0);
    expect(r.runnerEnv).toContain(`CUSTOM_ACTIONS_RESULTS_URL=${url}\n`);
    expect(r.runnerEnv).toContain(`ACTIONS_RESULTS_URL=${url}\n`);
    expect(r.stderr).toContain(`runner cache at ${url}`);
  });

  test('by default the cache is the default route\'s gateway on :7470 (CI_RUNNER_CACHE_PORT in tests)', async () => {
    const v = vm();
    const c = fakeCache();
    v.exe('bin/ip', '[ "$*" = "-4 route show default" ] && echo "default via 127.0.0.1 dev eth0 proto static"; exit 0');
    const r = await runJob(v.root, '', { env: { CI_RUNNER_CACHE_PORT: String(c.port) } });
    expect(r.runnerEnv).toContain(`CUSTOM_ACTIONS_RESULTS_URL=http://127.0.0.1:${c.port}/\n`);
  });

  test('a cache that is down, or none, or turned off: results stay GitHub\'s, the job runs', async () => {
    const down = fakeCache(false);
    for (const env of [{ CI_RUNNER_CACHE_URL: `http://127.0.0.1:${down.port}` }, {}, { CI_RUNNER_CACHE: '0', CI_RUNNER_CACHE_URL: `http://127.0.0.1:${fakeCache().port}` }] as Record<string, string>[]) {
      const { root } = vm();
      const r = await runJob(root, '', { env });
      expect(r.code).toBe(0);
      expect(r.runnerEnv).not.toContain('RESULTS_URL');
    }
  }, 30_000);

  // The vsock relay: socat (stubbed) from the VM's own address on the cache
  // port to vsock 18060. The fake cache stands in for socat + the host relay.
  const vsockVm = (src: string) => {
    const v = vm();
    mkdirSync(join(v.root, 'dev'), { recursive: true });
    writeFileSync(join(v.root, 'dev/vsock'), '');
    v.exe('bin/ip', [
      'case "$*" in',
      '  "-4 route show default") echo "default via 127.0.0.1 dev eth0 proto static" ;;',
      `  "-4 route get 127.0.0.1") echo "local 127.0.0.1 dev lo src ${src} uid 0" ;;`,
      'esac',
      'exit 0',
    ].join('\n'));
    v.exe('bin/socat', 'printf "%s\\n" "$@" > "$RUN_JOB_ROOT/socat.args"');
    return v;
  };

  test('with a vsock device and socat, the cache is reached over vsock from the VM\'s own address', async () => {
    const c = fakeCache();
    const v = vsockVm('127.0.0.1');
    const r = await runJob(v.root, '', { env: { CI_RUNNER_CACHE_PORT: String(c.port) } });
    expect(r.code).toBe(0);
    expect(read(v.root, 'socat.args')).toBe(`TCP-LISTEN:${c.port},bind=127.0.0.1,reuseaddr,fork,backlog=256\nVSOCK-CONNECT:2:18060\n`);
    expect(r.runnerEnv).toContain(`CUSTOM_ACTIONS_RESULTS_URL=http://127.0.0.1:${c.port}/\n`);
    expect(r.stderr).not.toContain('over vsock; trying the bridge');
  });

  test('no answer over vsock: the bridge gateway, as before', async () => {
    const c = fakeCache();
    // Nothing listens on 127.0.0.2: the relayed probe fails.
    const v = vsockVm('127.0.0.2');
    const r = await runJob(v.root, '', { env: { CI_RUNNER_CACHE_PORT: String(c.port) } });
    expect(r.code).toBe(0);
    expect(read(v.root, 'socat.args')).toContain('bind=127.0.0.2');
    expect(r.stderr).toContain('no runner cache over vsock; trying the bridge');
    expect(r.runnerEnv).toContain(`CUSTOM_ACTIONS_RESULTS_URL=http://127.0.0.1:${c.port}/\n`);
  }, 30_000);

  test('CI_RUNNER_CACHE_VSOCK=0, no vsock device, or a URL given: socat never starts', async () => {
    const c = fakeCache();
    const off = vsockVm('127.0.0.1');
    await runJob(off.root, '', { env: { CI_RUNNER_CACHE_PORT: String(c.port), CI_RUNNER_CACHE_VSOCK: '0' } });
    expect(existsSync(join(off.root, 'socat.args'))).toBe(false);
    const nodev = vsockVm('127.0.0.1');
    rmSync(join(nodev.root, 'dev/vsock'));
    const r = await runJob(nodev.root, '', { env: { CI_RUNNER_CACHE_PORT: String(c.port) } });
    expect(existsSync(join(nodev.root, 'socat.args'))).toBe(false);
    expect(r.runnerEnv).toContain(`CUSTOM_ACTIONS_RESULTS_URL=http://127.0.0.1:${c.port}/\n`);
    const given = vsockVm('127.0.0.1');
    await runJob(given.root, '', { env: { CI_RUNNER_CACHE_URL: `http://127.0.0.1:${c.port}/` } });
    expect(existsSync(join(given.root, 'socat.args'))).toBe(false);
  });

  test('CI_RUNNER_CACHE from the controller on stdin: 0 skips the probe with one line, 1 and unset probe as before', async () => {
    const c = fakeCache();
    const url = `http://127.0.0.1:${c.port}/`;
    for (const [sent, used] of [['CI_RUNNER_CACHE=0', false], ['CI_RUNNER_CACHE=1', true], ['', true]] as const) {
      const { root } = vm();
      const r = await runJob(root, '', { jit: `ENCODED-JIT\n${sent}`, env: { CI_RUNNER_CACHE_URL: url } });
      expect(r.code).toBe(0);
      expect(r.jit).toBe('ENCODED-JIT');
      if (used) {
        expect(r.runnerEnv).toContain(`CUSTOM_ACTIONS_RESULTS_URL=${url}\n`);
        expect(r.stderr).not.toContain('no runner cache probe');
      } else {
        expect(r.runnerEnv).not.toContain('RESULTS_URL');
        expect(r.stderr.match(/CI_RUNNER_CACHE=0: no runner cache probe/g)?.length).toBe(1);
        expect(r.stderr).not.toContain('runner cache at');
      }
    }
  }, 30_000);

  test('nothing listening costs no retries; a cache that accepts and never answers, two tries', async () => {
    // A port nothing listens on: refused, an answer at once.
    const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
    const port = closed.port;
    closed.stop(true);
    let { root } = vm();
    let t0 = Date.now();
    let r = await runJob(root, '', { env: { CI_RUNNER_CACHE_URL: `http://127.0.0.1:${port}/` } });
    expect(r.code).toBe(0);
    expect(r.runnerEnv).not.toContain('RESULTS_URL');
    expect(r.stderr).toContain('no runner cache at');
    expect(Date.now() - t0).toBeLessThan(3_000);
    // Accepts, then holds every request: 2 x 2 s and one pause, not 3 x 2 s.
    const hung = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Promise<Response>(() => {}) });
    try {
      ({ root } = vm());
      t0 = Date.now();
      r = await runJob(root, '', { env: { CI_RUNNER_CACHE_URL: `http://127.0.0.1:${hung.port}/` } });
      expect(r.code).toBe(0);
      expect(r.runnerEnv).not.toContain('RESULTS_URL');
      expect(Date.now() - t0).toBeLessThan(6_000);
    } finally { hung.stop(true); }
  }, 30_000);

  test('another service on the port that answers /healthz (one that does not pass artifacts on): results stay GitHub\'s', async () => {
    const other = fakeCache(true, 'ok\n');
    const { root } = vm();
    const r = await runJob(root, '', { env: { CI_RUNNER_CACHE_URL: `http://127.0.0.1:${other.port}/` } });
    expect(r.code).toBe(0);
    expect(r.runnerEnv).not.toContain('RESULTS_URL');
    expect(r.stderr).toContain('is not the runner cache');
  });

  // Each healthz the cache saw, to tell a skipped probe from a failed one.
  function countingCache() {
    let hits = 0;
    const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => { hits++; return new Response('platinum-runner-cache ok\n'); } });
    cleanups.push(() => s.stop(true));
    return { url: `http://127.0.0.1:${s.port}/`, hits: () => hits };
  }

  test('a port whose SYN is dropped costs one short connect (0.3 s), never the healthz tries', async () => {
    const c = countingCache();
    const v = vm();
    // The connect as a host firewall that drops the SYN answers it: timed out.
    v.exe('bin/timeout', 'printf "%s\\n" "$@" > "$RUN_JOB_ROOT/timeout.args"; exit 124');
    const r = await runJob(v.root, '', { env: { CI_RUNNER_CACHE_URL: c.url } });
    expect(r.code).toBe(0);
    expect(r.runnerEnv).not.toContain('RESULTS_URL');
    expect(r.stderr).toContain(`no runner cache at ${c.url} (no connect in 0.3 s)`);
    expect(c.hits()).toBe(0);
    expect(read(v.root, 'timeout.args').split('\n')[0]).toBe('0.3');
  });

  test('told there is a cache (CI_RUNNER_CACHE=1): the connect gets 2 s, so a slow first SYN-ACK does not cost the job its cache', async () => {
    const c = countingCache();
    const v = vm();
    v.exe('bin/timeout', 'printf "%s\\n" "$@" > "$RUN_JOB_ROOT/timeout.args"; shift; exec "$@"');
    const r = await runJob(v.root, '', { env: { CI_RUNNER_CACHE: '1', CI_RUNNER_CACHE_URL: c.url } });
    expect(r.code).toBe(0);
    expect(read(v.root, 'timeout.args').split('\n')[0]).toBe('2');
    expect(r.runnerEnv).toContain(`CUSTOM_ACTIONS_RESULTS_URL=${c.url}\n`);
  });

  test('nothing listening: refused at once, no healthz tries', async () => {
    const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
    const port = closed.port;
    closed.stop(true);
    const { root } = vm();
    const t0 = Date.now();
    const r = await runJob(root, '', { env: { CI_RUNNER_CACHE_URL: `http://127.0.0.1:${port}/` } });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('no connect in');
    expect(r.trace?.cache_probe! - r.trace?.['runjob.stdin']!).toBeLessThan(0.25);
    expect(Date.now() - t0).toBeLessThan(3_000);
  });
});

describe('run-job.sh and /tmp', () => {
  // findmnt, df and mount are stubbed: what each says decides what happens.
  const stub = (v: ReturnType<typeof vm>, o: { tmpSrc: string; tmpBytes: number; rootBytes: number }) => {
    v.exe('bin/findmnt', `case "\${@: -1}" in */tmp) echo ${o.tmpSrc};; *) echo /dev/root;; esac`);
    v.exe('bin/df', `case "\${@: -1}" in */tmp) n=${o.tmpBytes};; *) n=${o.rootBytes};; esac; printf "Filesystem 1B-blocks Used Available Use%% Mounted\\nx $n 0 $n 0%% /\\n"`);
    v.exe('bin/mount', 'printf "%s\\n" "$@" > "$RUN_JOB_ROOT/mount.args"');
  };
  test('a small separate /tmp: a root-disk directory is bind-mounted over it, its contents kept', async () => {
    const v = vm();
    mkdirSync(join(v.root, 'tmp'), { recursive: true });
    writeFileSync(join(v.root, 'tmp/keep'), 'x');
    stub(v, { tmpSrc: '/var/lib/pt-tmp.ext4', tmpBytes: 11 * 2 ** 30, rootBytes: 45 * 2 ** 30 });
    expect((await runJob(v.root, '')).code).toBe(0);
    expect(read(v.root, 'mount.args').trim().split('\n')).toEqual(['--bind', join(v.root, 'var/ci-tmp'), join(v.root, 'tmp')]);
    expect(read(v.root, 'var/ci-tmp/keep')).toBe('x');
    expect((statSync(join(v.root, 'var/ci-tmp')).mode & 0o7777).toString(8)).toBe('1777');
  });
  test('/tmp already on the root disk, or not smaller: nothing is mounted', async () => {
    for (const o of [{ tmpSrc: '/dev/root', tmpBytes: 45, rootBytes: 45 }, { tmpSrc: '/dev/vdc', tmpBytes: 100, rootBytes: 45 }]) {
      const v = vm();
      mkdirSync(join(v.root, 'tmp'), { recursive: true });
      stub(v, o);
      expect((await runJob(v.root, '')).code).toBe(0);
      expect(existsSync(join(v.root, 'mount.args'))).toBe(false);
    }
  });
});

describe('run-job.sh: a warm template\'s images and pnpm store', () => {
  const WAIT = join(IMAGES_DIR, 'wait-warm-images.sh');
  const waitWarm = (root: string, timeout: string) => {
    const p = Bun.spawnSync(['bash', WAIT, timeout], { env: { PATH: process.env.PATH ?? '', RUN_JOB_ROOT: root } });
    return { code: p.exitCode, out: p.stdout.toString() };
  };
  /** docker load: `docker.loads` records each archive; one named bad.tar fails; each takes `slow` seconds. */
  const warm = (names: string[], slow = 0) => {
    const v = vm();
    mkdirSync(join(v.root, 'opt/ci/warm/images'), { recursive: true });
    for (const n of names) writeFileSync(join(v.root, 'opt/ci/warm/images', n), 'oci');
    v.exe('bin/docker', `[ "$1" = load ] || exit 0; sleep ${slow}; echo "\${@: -1}" >> "$RUN_JOB_ROOT/docker.loads"; case "\${@: -1}" in *bad.tar) exit 1;; esac`);
    return v;
  };
  const until = async (f: () => boolean, ms = 10_000) => { const t = Date.now() + ms; while (!f() && Date.now() < t) await Bun.sleep(50); };

  test('each archive is loaded in name order, then deleted; one that fails does not stop the rest or the job', async () => {
    const v = warm(['01-node.tar', '02-bad.tar', '03-pg.tar']);
    const r = await runJob(v.root, '');
    expect(r.code).toBe(0);
    // run-job.sh writes .done, then removes .loading: wait for both, or the check below races the rm
    // (it failed that way three times on 2026-11-27, once in the Dev deploy of c26d60b8e).
    await until(() => existsSync(join(v.root, 'run/ci/warm-images.done')) && !existsSync(join(v.root, 'run/ci/warm-images.loading')));
    expect(read(v.root, 'docker.loads').trim().split('\n').map((l) => l.split('/').pop())).toEqual(['01-node.tar', '02-bad.tar', '03-pg.tar']);
    expect(read(v.root, 'run/ci/warm-images.done')).toMatch(/^2 loaded in \d+ s\n$/);
    expect(read(v.root, 'var/log/ci-warm-images.log')).toContain('02-bad.tar did not load');
    expect(existsSync(join(v.root, 'opt/ci/warm/images/01-node.tar'))).toBe(false);
    expect(existsSync(join(v.root, 'run/ci/warm-images.loading'))).toBe(false);
    expect(waitWarm(v.root, '5').out).toMatch(/^wait-warm-images: already loaded \(2 loaded in \d+ s\), waited 0 s\n$/);
  });

  test('while the loads run, wait-warm-images waits for them, or times out; it always exits 0', async () => {
    const v = warm(['a.tar', 'b.tar'], 1);
    const r = await runJob(v.root, '');
    expect(r.code).toBe(0);
    expect(existsSync(join(v.root, 'run/ci/warm-images.loading'))).toBe(true);
    const short = waitWarm(v.root, '0');
    expect(short.code).toBe(0);
    expect(short.out).toContain('still loading after 0 s');
    const long = waitWarm(v.root, '30');
    expect(long.code).toBe(0);
    expect(long.out).toMatch(/^wait-warm-images: 2 loaded in \d+ s, waited \d+ s\n$/);
  }, 30_000);

  test('no images in the template: no load, no marker; wait-warm-images returns at once', async () => {
    const { root } = vm();
    expect((await runJob(root, '')).code).toBe(0);
    expect(existsSync(join(root, 'run/ci/warm-images.loading'))).toBe(false);
    expect(waitWarm(root, '30').out).toBe('wait-warm-images: no warm template images loading, waited 0 s\n');
  });

  test('a warm pnpm store is the job\'s store, unless the job chose one', async () => {
    const v = vm();
    mkdirSync(join(v.root, 'opt/ci/warm/pnpm-store'), { recursive: true });
    expect((await runJob(v.root, '')).runnerEnv).toContain('npm_config_store_dir=/opt/ci/warm/pnpm-store\n');
    const own = (await runJob(v.root, 'npm_config_store_dir=/mine\n')).runnerEnv;
    expect(own).toContain('npm_config_store_dir=/mine\n');
    expect(own).not.toContain('/opt/ci/warm/pnpm-store');
  });
});

describe('run-job.sh: the caches beside actions/cache', () => {
  test('switches after the JIT config turn a cache on for this script only; the ESLint cache points at the runner cache', async () => {
    const v = vm({ scripts: ['run-job.eslint.sh', 'eslint-cache.cjs'] });
    const c = fakeCache();
    const url = `http://127.0.0.1:${c.port}/`;
    const r = await runJob(v.root, '', { jit: 'ENCODED-JIT\nCI_ESLINT_CACHE=safe\nCI_ACTION_CACHE=1;touch /x\nPT_TESTS_URL=https://api.example.test', env: { CI_RUNNER_CACHE_URL: url } });
    expect(r.code).toBe(0);
    expect(r.runnerEnv).toContain('NODE_OPTIONS=--require /opt/ci/eslint-cache.cjs\n');
    expect(r.runnerEnv).toContain(`CI_ESLINT_CACHE_URL=${url}eslint/v1\n`);
    // The switches never reach the runner's own environment, nor the agent settings file.
    expect(r.environ).not.toContain('CI_ESLINT_CACHE');
    expect(r.environ).not.toContain('CI_ACTION_CACHE');
    expect(read(v.root, 'opt/platinum/agent.env')).toBe('PT_TESTS_URL=https://api.example.test\n');
  });

  test('no runner cache: a switch on changes nothing', async () => {
    const v = vm({ scripts: ['run-job.eslint.sh', 'eslint-cache.cjs', 'run-job.actions.sh'] });
    const r = await runJob(v.root, '', { jit: 'ENCODED-JIT\nCI_ESLINT_CACHE=safe\nCI_ACTION_CACHE=1' });
    expect(r.code).toBe(0);
    expect(r.runnerEnv).not.toContain('NODE_OPTIONS');
    expect(r.runnerEnv).not.toContain('ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE');
    expect(existsSync(join(v.root, 'var/lib/ci/actions'))).toBe(false);
  });

  test.skipIf(!Bun.which('jq'))('a template\'s Docker Hub mirror comes out unless the controller hands it in; then it is that one', async () => {
    const mirrored = '{"registry-mirrors":["https://mirror.example.com"],"max-concurrent-downloads":10}\n';
    const toml = '[registry."docker.io"]\n  mirrors = ["mirror.example.com"]\n';
    const setup = () => {
      const v = vm();
      mkdirSync(join(v.root, 'etc/docker'), { recursive: true });
      mkdirSync(join(v.root, 'home/runner/.docker/buildx'), { recursive: true });
      writeFileSync(join(v.root, 'etc/docker/daemon.json'), mirrored);
      writeFileSync(join(v.root, 'home/runner/.docker/buildx/buildkitd.default.toml'), toml);
      return v;
    };
    const off = setup();
    expect((await runJob(off.root, '')).code).toBe(0);
    expect(JSON.parse(read(off.root, 'etc/docker/daemon.json'))).toEqual({ 'max-concurrent-downloads': 10 });
    expect(read(off.root, 'home/runner/.docker/buildx/buildkitd.default.toml')).toBe('[registry."docker.io"]\n');
    const on = setup();
    expect((await runJob(on.root, '', { jit: 'ENCODED-JIT\nCI_DOCKER_MIRROR=https://other.example.com/' })).code).toBe(0);
    expect(JSON.parse(read(on.root, 'etc/docker/daemon.json'))['registry-mirrors']).toEqual(['https://other.example.com']);
    expect(read(on.root, 'home/runner/.docker/buildx/buildkitd.default.toml')).toBe(toml);
  });

  test.skipIf(!Bun.which('jq'))('a template built without a mirror gets the controller\'s: daemon.json written, a plain http one listed as insecure', async () => {
    const v = vm();
    expect((await runJob(v.root, '', { jit: 'ENCODED-JIT\nCI_DOCKER_MIRROR=http://10.42.0.1:5000/\nCI_DOCKER_MIRROR_ALL=1' })).code).toBe(0);
    expect(JSON.parse(read(v.root, 'etc/docker/daemon.json'))).toEqual({ 'registry-mirrors': ['http://10.42.0.1:5000'], 'insecure-registries': ['10.42.0.1:5000'] });
    // A second start changes nothing; an https mirror is never insecure.
    expect((await runJob(v.root, '', { jit: 'ENCODED-JIT\nCI_DOCKER_MIRROR=http://10.42.0.1:5000\nCI_DOCKER_MIRROR_ALL=1' })).code).toBe(0);
    expect(JSON.parse(read(v.root, 'etc/docker/daemon.json'))['insecure-registries']).toEqual(['10.42.0.1:5000']);
    const s = vm();
    expect((await runJob(s.root, '', { jit: 'ENCODED-JIT\nCI_DOCKER_MIRROR=https://mirror.example.com\nCI_DOCKER_MIRROR_ALL=1' })).code).toBe(0);
    expect(JSON.parse(read(s.root, 'etc/docker/daemon.json'))).toEqual({ 'registry-mirrors': ['https://mirror.example.com'] });
    // Without the switch, nothing is written.
    const off = vm();
    expect((await runJob(off.root, '')).code).toBe(0);
    expect(existsSync(join(off.root, 'etc/docker/daemon.json'))).toBe(false);
    // A mirror alone, as before CI_DOCKER_MIRROR_ALL existed: a template without a daemon.json keeps none.
    const old = vm();
    expect((await runJob(old.root, '', { jit: 'ENCODED-JIT\nCI_DOCKER_MIRROR=http://10.42.0.1:5000' })).code).toBe(0);
    expect(existsSync(join(old.root, 'etc/docker/daemon.json'))).toBe(false);
  });

  test.skipIf(!Bun.which('jq'))('with CI_DOCKER_MIRROR_ALL a builder of buildx\'s own has the mirror too: written where the template has no file, corrected where it has', async () => {
    const TOML = 'home/runner/.docker/buildx/buildkitd.default.toml';
    const ALL = 'ENCODED-JIT\nCI_DOCKER_MIRROR=http://10.42.0.1:5000/\nCI_DOCKER_MIRROR_ALL=1';
    const run = async (before: string | null, jit = ALL, v = vm()) => {
      if (before !== null) { mkdirSync(join(v.root, 'home/runner/.docker/buildx'), { recursive: true }); writeFileSync(join(v.root, TOML), before); }
      expect((await runJob(v.root, '', { jit })).code).toBe(0);
      return { v, text: existsSync(join(v.root, TOML)) ? read(v.root, TOML) : null };
    };
    const parse = (t: string | null) => Bun.TOML.parse(t!) as any;
    const MIRROR = { registry: { 'docker.io': { mirrors: ['10.42.0.1:5000'] }, '10.42.0.1:5000': { http: true } } };

    const fresh = await run(null);
    expect(parse(fresh.text)).toEqual(MIRROR);
    // The same again; another mirror, over https; then none: the file goes, as it was not the template's.
    expect((await run(null, ALL, fresh.v)).text).toBe(fresh.text);
    expect(parse((await run(null, 'ENCODED-JIT\nCI_DOCKER_MIRROR=https://mirror.example.com\nCI_DOCKER_MIRROR_ALL=1')).text)).toEqual({ registry: { 'docker.io': { mirrors: ['mirror.example.com'] } } });
    expect((await run(null, 'ENCODED-JIT', fresh.v)).text).toBeNull();

    // A template's file: only docker.io's mirror changes, however it was written.
    const own = `# ours
debug = true

[worker.oci]
  max-parallelism = 4

[registry."docker.io"] # the Hub
  mirrors = [
    "old.example.com",
    "older.example.com",
  ]
  ca = ["/etc/ca.crt"]

[registry."ghcr.io"]
  mirrors = ["ghcr.example.com"]
`;
    const kept = await run(own);
    expect(kept.text).toStartWith('# ours\ndebug = true\n');
    expect(parse(kept.text)).toEqual({
      debug: true, worker: { oci: { 'max-parallelism': 4 } },
      registry: { ...MIRROR.registry, 'docker.io': { mirrors: ['10.42.0.1:5000'], ca: ['/etc/ca.crt'] }, 'ghcr.io': { mirrors: ['ghcr.example.com'] } },
    });
    expect((await run(null, ALL, kept.v)).text).toBe(kept.text);
    // Off: docker.io's mirror comes out, another registry's stays.
    const off = parse((await run(own, 'ENCODED-JIT')).text).registry;
    expect([off['docker.io'], off['ghcr.io']]).toEqual([{ ca: ['/etc/ca.crt'] }, { mirrors: ['ghcr.example.com'] }]);
    // One that has the host already, over https, gets plain http for it once.
    expect(parse((await run('[registry."10.42.0.1:5000"]\n  http = false\n')).text)).toEqual(MIRROR);

    // Without CI_DOCKER_MIRROR_ALL nothing is written, and a template's is as it was built.
    const alone = 'ENCODED-JIT\nCI_DOCKER_MIRROR=http://10.42.0.1:5000';
    expect((await run(null, alone)).text).toBeNull();
    expect((await run(own, alone)).text).toBe(own);
  });

  const APT_CONF = 'etc/apt/apt.conf.d/00platinum-apt-proxy';
  const aptVm = () => { const v = vm(); mkdirSync(join(v.root, 'etc/apt/apt.conf.d'), { recursive: true }); return v; };

  test('CI_APT_PROXY: apt asks the detect script for http:// archives; https:// sources stay direct; nothing reaches the runner', async () => {
    const v = aptVm();
    const r = await runJob(v.root, '', { jit: 'ENCODED-JIT\nCI_APT_PROXY=http://10.42.0.1:3142/' });
    expect(r.code).toBe(0);
    expect(read(v.root, APT_CONF)).toBe('Acquire::http::Proxy-Auto-Detect "/opt/ci/bin/apt-proxy-detect";\nAcquire::https::Proxy "DIRECT";\n');
    expect(statSync(join(v.root, 'opt/ci/bin/apt-proxy-detect')).mode & 0o777).toBe(0o755);
    expect(r.environ).not.toContain('CI_APT_PROXY');
    expect(r.runnerEnv).not.toContain('3142');
  });

  test('the detect script names the proxy only while it answers its health page with HTTP 200', async () => {
    const v = aptVm();
    let status = 200;
    const paths: string[] = [];
    const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) { paths.push(new URL(req.url).pathname); return new Response('ok', { status }); } });
    const port = s.port;
    expect((await runJob(v.root, '', { jit: `ENCODED-JIT\nCI_APT_PROXY=http://127.0.0.1:${port}` })).code).toBe(0);
    const detect = join(v.root, 'opt/ci/bin/apt-proxy-detect');
    const ask = async () => {
      const p = Bun.spawn(['bash', detect, 'http://archive.ubuntu.com/ubuntu'], { stdout: 'pipe' });
      return new Response(p.stdout).text();
    };
    expect(await ask()).toBe(`http://127.0.0.1:${port}/\n`);
    expect(paths).toEqual(['/acng-report.html']);
    // Listening but failing (a full cache volume, a broken config): HTTP errors are not health.
    for (const code of [503, 500, 403, 404]) {
      status = code;
      expect(await ask()).toBe('DIRECT\n');
    }
    s.stop(true);
    // Accepts the connection but never answers: DIRECT within the 1 s budget.
    const mute = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const m = aptVm();
    expect((await runJob(m.root, '', { jit: `ENCODED-JIT\nCI_APT_PROXY=http://127.0.0.1:${mute.port}` })).code).toBe(0);
    const t0 = Date.now();
    const p = Bun.spawn(['bash', join(m.root, 'opt/ci/bin/apt-proxy-detect'), 'http://archive.ubuntu.com/ubuntu'], { stdout: 'pipe' });
    expect(await new Response(p.stdout).text()).toBe('DIRECT\n');
    expect(Date.now() - t0).toBeLessThan(2500);
    mute.stop(true);
  });

  test('the detect script names the proxy only for the archives it maps, DIRECT once it is gone', async () => {
    const v = aptVm();
    const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { return new Response('ok'); } });
    const port = s.port;
    expect((await runJob(v.root, '', { jit: `ENCODED-JIT\nCI_APT_PROXY=http://127.0.0.1:${port}` })).code).toBe(0);
    const detect = join(v.root, 'opt/ci/bin/apt-proxy-detect');
    // Asynchronously: the proxy answers from this process's event loop.
    const ask = async (u = 'http://archive.ubuntu.com/ubuntu') => new Response(Bun.spawn(['bash', detect, u], { stdout: 'pipe' }).stdout).text();
    expect(await ask()).toBe(`http://127.0.0.1:${port}/\n`);
    // Only the archives the proxy maps: under ForceManaged it answers 403 for any other host.
    for (const u of ['http://security.ubuntu.com/ubuntu/dists/noble-security/InRelease', 'http://de.archive.ubuntu.com/ubuntu', 'http://deb.debian.org/debian-security']) {
      expect(await ask(u)).toBe(`http://127.0.0.1:${port}/\n`);
    }
    for (const u of ['http://apt.llvm.org/noble/dists/x/InRelease', 'http://ports.ubuntu.com/ubuntu-ports', 'http://azure.archive.ubuntu.com/ubuntu', 'http://archive.ubuntu.com.evil.example/ubuntu', '']) {
      expect(await ask(u)).toBe('DIRECT\n');
    }
    s.stop(true);
    expect(await ask()).toBe('DIRECT\n');
  });

  test('CI_APT_PROXY that is not http://host:port, or none at all: no apt configuration (a stale one is removed)', async () => {
    for (const jit of ['ENCODED-JIT\nCI_APT_PROXY=https://10.42.0.1:3142', 'ENCODED-JIT\nCI_APT_PROXY=http://10.42.0.1', 'ENCODED-JIT']) {
      const v = aptVm();
      writeFileSync(join(v.root, APT_CONF), 'stale\n');
      expect((await runJob(v.root, '', { jit })).code).toBe(0);
      expect(existsSync(join(v.root, APT_CONF))).toBe(false);
      expect(existsSync(join(v.root, 'opt/ci/bin/apt-proxy-detect'))).toBe(false);
    }
  });
});
