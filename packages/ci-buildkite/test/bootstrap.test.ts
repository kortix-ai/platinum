// Runs the real bootstrap script under bash against a stub buildkite-agent
// (and a stub curl for the install path), so the exit-status contract the
// scaler depends on is tested end to end rather than by reading the script.

import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOOTSTRAP_SCRIPT, agentTags, bootstrapProcess } from '../src/bootstrap.ts';
import { loadConfig } from '../src/config.ts';

const root = mkdtempSync(join(tmpdir(), 'pt-bk-boot-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// The stub records its argv and the token it saw, then acts per STUB:
//   job:N    run the pre-exit hook with command status N; exit N only with --reflect-exit-status
//   nohook:N exit N without running a job
const STUB = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$STUB_LOG"
echo "token=$BUILDKITE_AGENT_TOKEN" >> "$STUB_LOG"
hooks=""; reflect=0
while [ $# -gt 0 ]; do
  case "$1" in --hooks-path) hooks="$2"; shift ;; --reflect-exit-status) reflect=1 ;; esac
  shift
done
case "$STUB" in
  job:*) n="\${STUB#job:}"; BUILDKITE_COMMAND_EXIT_STATUS="$n" "$hooks/pre-exit"; [ $reflect = 1 ] && exit "$n"; exit 0 ;;
  nohook:*) exit "\${STUB#nohook:}" ;;
esac
`;

let caseN = 0;
function runScript(env: Record<string, string>, opts: { installStub?: boolean } = {}): { code: number; home: string; log: string } {
  const dir = join(root, `c${++caseN}`);
  const bin = join(dir, 'stubs');
  mkdirSync(bin, { recursive: true });
  const home = join(dir, 'home');
  const stubLog = join(dir, 'argv.log');
  if (opts.installStub !== false) {
    writeFileSync(join(bin, 'buildkite-agent'), STUB);
    chmodSync(join(bin, 'buildkite-agent'), 0o755);
  }
  const r = Bun.spawnSync(['bash', '-c', BOOTSTRAP_SCRIPT, 'platinum-buildkite'], {
    env: {
      PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
      BK_HOME: home, STUB_LOG: stubLog, BUILDKITE_AGENT_TOKEN: 'agent-tok',
      BK_TAGS: 'queue=platinum', BK_VERSION: '4.11.0', BK_QUEUE: 'platinum',
      ...env,
    },
    stderr: 'pipe', stdout: 'pipe',
  });
  return { code: r.exitCode ?? -1, home, log: existsSync(stubLog) ? readFileSync(stubLog, 'utf8') : '' };
}

describe('bootstrap script', () => {
  test('acquire mode: passed job exits 0 with the right agent flags', () => {
    const r = runScript({ BK_MODE: 'acquire', BK_JOB_ID: 'job-123', STUB: 'job:0', BK_NAME: 'platinum-sbx_1' });
    expect(r.code).toBe(0);
    const argv = r.log.split('\n');
    expect(argv[0]).toBe('start');
    expect(argv).toContain('--acquire-job');
    expect(argv[argv.indexOf('--acquire-job') + 1]).toBe('job-123');
    expect(argv).toContain('--reflect-exit-status');
    expect(argv[argv.indexOf('--name') + 1]).toBe('platinum-sbx_1');
    expect(argv[argv.indexOf('--build-path') + 1]).toBe(join(r.home, 'builds'));
    expect(r.log).toContain('token=agent-tok');
    expect(r.log).not.toContain('--token'); // token travels in env only
  });

  test('acquire mode: the job exit status comes through', () => {
    expect(runScript({ BK_MODE: 'acquire', BK_JOB_ID: 'j', STUB: 'job:3' }).code).toBe(3);
  });

  test('acquire mode: agent codes 27 (taken) and 28 (locked) pass through', () => {
    expect(runScript({ BK_MODE: 'acquire', BK_JOB_ID: 'j', STUB: 'nohook:27' }).code).toBe(27);
    expect(runScript({ BK_MODE: 'acquire', BK_JOB_ID: 'j', STUB: 'nohook:28' }).code).toBe(28);
  });

  test('metrics mode: a failed job is reported even though the agent exits 0', () => {
    const r = runScript({ BK_MODE: 'metrics', STUB: 'job:2', BK_IDLE_TIMEOUT: '45' });
    expect(r.code).toBe(2);
    const argv = r.log.split('\n');
    expect(argv).toContain('--disconnect-after-job');
    expect(argv[argv.indexOf('--disconnect-after-idle-timeout') + 1]).toBe('45');
    expect(argv).not.toContain('--acquire-job');
  });

  test('metrics mode: idle exit is 80, agent crash is 90', () => {
    expect(runScript({ BK_MODE: 'metrics', STUB: 'nohook:0' }).code).toBe(80);
    expect(runScript({ BK_MODE: 'metrics', STUB: 'nohook:1' }).code).toBe(90);
  });

  test('installs the agent when the image has none', () => {
    // A stub curl that serves a tarball holding the stub agent.
    const dir = join(root, 'tarsrc');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'buildkite-agent'), STUB);
    chmodSync(join(dir, 'buildkite-agent'), 0o755);
    const tgz = join(root, 'agent.tgz');
    expect(Bun.spawnSync(['tar', '-czf', tgz, '-C', dir, './buildkite-agent']).exitCode).toBe(0);
    const curlDir = join(root, 'curlbin');
    mkdirSync(curlDir, { recursive: true });
    writeFileSync(join(curlDir, 'curl'), `#!/usr/bin/env bash\nfor a in "$@"; do last="$a"; done\necho "$last" > "${root}/curl-url"\ncat "${tgz}"\n`);
    chmodSync(join(curlDir, 'curl'), 0o755);
    const r = runScript({ BK_MODE: 'acquire', BK_JOB_ID: 'j', STUB: 'job:0', PATH: `${curlDir}:/usr/bin:/bin` }, { installStub: false });
    expect(r.code).toBe(0);
    expect(existsSync(join(r.home, 'bin', 'buildkite-agent'))).toBe(true);
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    expect(readFileSync(join(root, 'curl-url'), 'utf8').trim())
      .toBe(`https://github.com/buildkite/agent/releases/download/v4.11.0/buildkite-agent-linux-${arch}-4.11.0.tar.gz`);
  });

  test('a failed install exits 90', () => {
    const curlDir = join(root, 'badcurl');
    mkdirSync(curlDir, { recursive: true });
    writeFileSync(join(curlDir, 'curl'), '#!/usr/bin/env bash\nexit 22\n');
    writeFileSync(join(curlDir, 'sleep'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(curlDir, 'curl'), 0o755);
    chmodSync(join(curlDir, 'sleep'), 0o755);
    const r = runScript({ BK_MODE: 'acquire', BK_JOB_ID: 'j', PATH: `${curlDir}:/usr/bin:/bin` }, { installStub: false });
    expect(r.code).toBe(90);
  });
});

describe('bootstrapProcess', () => {
  const env = { PLATINUM_API_KEY: 'k', BUILDKITE_AGENT_TOKEN: 'agent-tok', BUILDKITE_API_TOKEN: 'a', BUILDKITE_ORG: 'o' };
  test('env carries the job and token; argv carries neither', () => {
    const cfg = loadConfig(['--tag', 'os=linux', '--agent-env', 'FOO=bar'], env);
    const p = bootstrapProcess(cfg, { jobId: 'job-1', sandboxId: 'sbx_9' });
    expect(p.cmd[0]).toBe('bash');
    expect(p.cmd.join(' ')).not.toContain('agent-tok');
    expect(p.cmd.join(' ')).not.toContain('job-1');
    expect(p.env).toMatchObject({
      BUILDKITE_AGENT_TOKEN: 'agent-tok', BK_JOB_ID: 'job-1', BK_MODE: 'acquire', BK_NAME: 'platinum-sbx_9', FOO: 'bar',
      BK_TAGS: 'queue=platinum,platinum=true,platinum-size=4vcpu,platinum-image=ubuntu-2404,os=linux',
    });
  });
  test('acquire mode refuses without a job id', () => {
    const cfg = loadConfig([], env);
    expect(() => bootstrapProcess(cfg, { sandboxId: 's' })).toThrow();
  });
  test('agentTags puts the queue first', () => {
    expect(agentTags({ queue: 'q', size: '2vcpu', image: 'ubuntu-2204', agentTags: [] })).toBe('queue=q,platinum=true,platinum-size=2vcpu,platinum-image=ubuntu-2204');
  });
});
