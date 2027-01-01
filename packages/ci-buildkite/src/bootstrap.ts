// The script a runner VM runs: install buildkite-agent if the image has none,
// run exactly one job, and exit with that job's status.
//
// The script text is constant. Everything per-job reaches it through the
// managed process's environment (BK_*), so no value is ever spliced into
// shell source.
//
// Exit status contract (read by scaler.ts outcomeFor):
//   0..255  the job's own exit status (0 = passed)
//   27      acquire mode: the job was already taken by another agent
//   28      acquire mode: the job is locked (waiting on dependencies)
//   80      metrics mode: the agent idled out without taking a job
//   90      the agent could not be installed or started
// 27 and 28 are buildkite-agent's own codes (clicommand/agent_start.go,
// acquisitionFailedExitCode and jobLockedExitCode, v4.11.0).

import type { Config } from './config.ts';

export const EXIT_ACQUIRE_REJECTED = 27;
export const EXIT_JOB_LOCKED = 28;
export const EXIT_NO_JOB = 80;
export const EXIT_BOOTSTRAP_FAILED = 90;

export const BOOTSTRAP_SCRIPT = String.raw`set -uo pipefail
BK_HOME="${'$'}{BK_HOME:-/var/lib/platinum-buildkite}"
log() { echo "[platinum-buildkite] $*" >&2; }
mkdir -p "$BK_HOME/builds" "$BK_HOME/hooks" "$BK_HOME/plugins" "$BK_HOME/bin" || exit 90
export PATH="$BK_HOME/bin:$PATH"

if ! command -v buildkite-agent >/dev/null 2>&1; then
  case "$(uname -m)" in
    x86_64|amd64) arch=amd64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) log "unsupported architecture $(uname -m)"; exit 90 ;;
  esac
  url="https://github.com/buildkite/agent/releases/download/v${'$'}{BK_VERSION}/buildkite-agent-linux-${'$'}{arch}-${'$'}{BK_VERSION}.tar.gz"
  log "installing buildkite-agent ${'$'}{BK_VERSION}"
  ok=0
  for i in 1 2 3; do
    if curl -fsSL --retry 2 --connect-timeout 10 "$url" | tar -xz -C "$BK_HOME/bin" ./buildkite-agent; then ok=1; break; fi
    sleep $((i * 2))
  done
  [ "$ok" = 1 ] || { log "download failed: $url"; exit 90; }
fi

# A pre-exit hook records the job's command status. It runs for every job the
# agent takes, so its file is also the proof that a job ran at all. A job that
# fails before its command (checkout, plugin) has no status: record 1.
rm -f "$BK_HOME/job-exit-status"
# The path is written into the hook, not read from the job's environment.
cat > "$BK_HOME/hooks/pre-exit" <<HOOK
#!/usr/bin/env bash
echo "\${BUILDKITE_COMMAND_EXIT_STATUS:-1}" > "$BK_HOME/job-exit-status"
HOOK
chmod +x "$BK_HOME/hooks/pre-exit"
if [ -n "${'$'}{BK_USER_HOOKS:-}" ] && [ -d "$BK_USER_HOOKS" ]; then
  for h in "$BK_USER_HOOKS"/*; do
    [ -e "$h" ] || continue
    [ "$(basename "$h")" = pre-exit ] && continue
    cp "$h" "$BK_HOME/hooks/"
  done
fi

args=(start
  --name "${'$'}{BK_NAME:-platinum-%hostname}"
  --tags "$BK_TAGS"
  --build-path "$BK_HOME/builds"
  --hooks-path "$BK_HOME/hooks"
  --plugins-path "$BK_HOME/plugins")

if [ "${'$'}{BK_MODE:-acquire}" = acquire ]; then
  log "acquiring job $BK_JOB_ID"
  buildkite-agent "${'$'}{args[@]}" --acquire-job "$BK_JOB_ID" --reflect-exit-status
  rc=$?
  case "$rc" in
    27|28) exit "$rc" ;;
  esac
else
  log "taking one job from queue $BK_QUEUE"
  buildkite-agent "${'$'}{args[@]}" --disconnect-after-job --disconnect-after-idle-timeout "${'$'}{BK_IDLE_TIMEOUT:-60}"
  rc=$?
fi

if [ -f "$BK_HOME/job-exit-status" ]; then
  s="$(tr -dc '0-9' < "$BK_HOME/job-exit-status")"
  [ -n "$s" ] || s=1
  [ "$s" -le 255 ] 2>/dev/null || s=1
  exit "$s"
fi
# The agent exited without running a job.
if [ "$rc" = 0 ]; then exit 80; fi
log "buildkite-agent exited $rc without running a job"
exit 90
`;

export interface BootstrapVars {
  jobId?: string;
  sandboxId: string;
}

/** Tags the agent registers with: the queue first, then Platinum's own, then the operator's. */
export function agentTags(cfg: Pick<Config, 'queue' | 'size' | 'image' | 'agentTags'>): string {
  return [`queue=${cfg.queue}`, 'platinum=true', `platinum-size=${cfg.size}`, `platinum-image=${cfg.image}`, ...cfg.agentTags].join(',');
}

/** The same tags as a map, for matching jobs' agent query rules. */
export function agentTagMap(cfg: Pick<Config, 'queue' | 'size' | 'image' | 'agentTags'>): Record<string, string> {
  const m: Record<string, string> = {};
  for (const t of agentTags(cfg).split(',')) {
    const i = t.indexOf('=');
    m[t.slice(0, i)] = t.slice(i + 1);
  }
  return m;
}

/** argv + env for POST /processes. The registration token travels in env
 *  only, so it never shows up in a process listing's argv. */
export function bootstrapProcess(cfg: Config, v: BootstrapVars): { cmd: string[]; env: Record<string, string> } {
  const env: Record<string, string> = {
    ...cfg.agentEnv,
    BUILDKITE_AGENT_TOKEN: cfg.agentToken,
    BK_MODE: cfg.mode,
    BK_QUEUE: cfg.queue,
    BK_TAGS: agentTags(cfg),
    BK_VERSION: cfg.agentVersion,
    BK_IDLE_TIMEOUT: String(cfg.idleTimeoutSeconds),
    BK_NAME: `platinum-${v.sandboxId}`,
  };
  if (cfg.mode === 'acquire') {
    if (!v.jobId) throw new Error('acquire mode needs a job id');
    env.BK_JOB_ID = v.jobId;
  }
  return { cmd: ['bash', '-c', BOOTSTRAP_SCRIPT, 'platinum-buildkite'], env };
}
