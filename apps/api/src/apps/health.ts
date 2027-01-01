// Whether an app is well, for one that is not asked over HTTP. Its VM is asked instead, by one command, the way every
// command goes there. No activity of the app, and it wakes nothing.
//
//   health_cmd                   the app's own command, run as a release command is (releaseCmd.ts): well when it exits 0
//   no command, no health_path   the program runs, and that is all that is known of it
//
// The second has nothing in it but the image's own /bin/sh and /proc, so it works in every image there is, on every
// host (one without /bin/sh is refused as it is built). The program is the process that pt-init started: its parent is
// pid 1, and what it prints goes to the app's log (infra/scripts/template-from-docker.sh, pt-app-launch). Once found it
// is written down with when it started, for this boot of the VM, and from then on only that process counts. What it
// started itself can be left behind with pid 1 as its parent and the same log, and must not pass for it. Nor may another
// process that is later given its number.
// Pid 1 has other children, the platform's own among them, so one that prints to neither its output nor its errors is
// not found: its release fails and says so.
//
// The VM is not trusted: what it says is about its own app only, and nothing else in it is read.
import { pingInvm, upkeepInvm } from '../invmAgent';
import { APP_LOG } from '../sandboxLogs';
import { releaseArgv } from './releaseCmd';
import type { ReleaseConfig } from './schema';

/** What a release is asked for. */
export type Health = { by: 'http'; path: string } | { by: 'cmd'; cmd: string[] } | { by: 'program' };
export const healthOf = (cfg: Pick<ReleaseConfig, 'health_path' | 'health_cmd'>): Health =>
  cfg.health_cmd?.length ? { by: 'cmd', cmd: cfg.health_cmd } : cfg.health_path === null ? { by: 'program' } : { by: 'http', path: cfg.health_path };

/** `ended`: the program did, which does not pass by waiting. `silent`: nor does the VM say anything. */
export type Inside = { is: 'well' } | { is: 'ended' | 'not_running' | 'silent'; detail: string }
  /** `exit`: what the command exited with, if it did. `printed`: as it came, with whatever secrets are in it. */
  | { is: 'cmd_failed'; detail: string; exit?: number; printed?: { stdout: string; stderr: string } }
  /** This control plane could not reach the VM's host: says nothing about the app. */
  | { is: 'unreachable'; detail: string };

/** pt-init starts the program within a few seconds of its own start: with none by then, it ended before it was seen. */
const STARTED_BY_S = 30;
/** It has to run this long to pass, so that one that ends as it starts never does. */
const RUNS_FOR_S = 10;

// Arguments: /proc, the app's log, where to write down what was found, and the two times above.
// _look: the state, parent and start time of a process, and its name, which can hold anything, a line break too.
// The program is the first of those that pid 1 has: what it left behind came later.
// Until pt-app has become the image's own program (it first waits for the volumes) that is not running yet.
export const ALIVE_SH = String.raw`p=$1 log=$2 mark=$3 late=$4
look() {
  s= l=
  while IFS= read -r l || [ -n "$l" ]; do s="$s$l "; done 2>/dev/null < "$p/$1/stat"
  [ -n "$s" ] || return 1
  name=${'$'}{s#*\(} name=${'$'}{name%\)*}
  set -f; set -- ${'$'}{s##*\)}; set +f
  [ "$#" -ge 20 ] || return 1
  state=$1 parent=$2; shift 19; began=$1
  case "$state" in Z|X|x) return 1 ;; esac
}
read -r boot < "$p/sys/kernel/random/boot_id" && read -r now _ < "$p/uptime" || exit 1
now=${'$'}{now%%.*} was= pid= then= since=
[ ! -f "$mark" ] || read -r was pid then since < "$mark" 2>/dev/null
if [ "$was" = "$boot" ] && [ -n "$since" ]; then
  if ! look "$pid" || [ "$began" != "$then" ]; then echo ended; elif [ $((now - since)) -lt "$5" ]; then echo new; else echo up; fi
  exit 0
fi
id= at= as=
for d in "$p"/[0-9]*; do
  look ${'$'}{d##*/} && [ "$parent" = 1 ] || continue
  [ "$d/fd/1" -ef "$log" ] || [ "$d/fd/2" -ef "$log" ] || continue
  [ -n "$id" ] && [ "$began" -ge "$at" ] || id=${'$'}{d##*/} at=$began as=$name
done
if [ -n "$id" ]; then
  case "$as" in pt-init|pt-app|env) echo starting; exit 0 ;; esac
  echo "$boot $id $at $now" > "$mark"
  echo new
  exit 0
fi
if [ "$now" -lt "$late" ]; then echo starting; else echo none; fi`;
const MARK = '/run/pt-app-seen';
const aliveArgv = ['/bin/sh', '-c', ALIVE_SH, 'pt-alive', '/proc', APP_LOG, MARK, String(STARTED_BY_S), String(RUNS_FOR_S)];

const SAYS: Record<string, Inside> = {
  up: { is: 'well' },
  ended: { is: 'ended', detail: 'the program ended' },
  none: { is: 'ended', detail: 'the program ended, or sends all it prints elsewhere' },
  new: { is: 'not_running', detail: 'the program was started a moment ago' },
  starting: { is: 'not_running', detail: 'the program has not started yet' },
};

/** How long a health command may take. */
export const HEALTH_CMD_MS = 5_000;
/** How much longer its answer may take: the guest waits up to a second for the last of the output. With the ping after it a look is over within the 11 s that monitor.ts counts on. */
const ANSWER_MS = 3_000;
type Ran = { ok: boolean; stdout?: string; stderr?: string; exit_code?: number; error?: string; timed_out?: boolean; output_too_large?: boolean };

/**
 * What a health command came to; null: the guest did not say. One that printed more than is read is judged as any other:
 * only its output is missing, and `error` then says that in place of a timeout (execcap.go writeExecReply).
 */
export function cmdSaid(r: Ran): Inside | null {
  const printed = r.stdout || r.stderr ? { printed: { stdout: r.stdout ?? '', stderr: r.stderr ?? '' } } : {};
  if (r.timed_out || r.error === 'timeout') return { is: 'cmd_failed', detail: `the health command was still running after ${HEALTH_CMD_MS / 1000} s`, ...printed };
  if (typeof r.exit_code !== 'number') return r.output_too_large ? { is: 'cmd_failed', detail: 'the health command printed too much for its result to be read' } : null;
  if (r.exit_code === 0) return { is: 'well' };
  const said = (r.stderr?.trim() || r.stdout?.trim() || (r.output_too_large ? '' : r.error) || '').split('\n').at(-1)!.trim().slice(0, 300);
  return { is: 'cmd_failed', detail: `the health command exited ${r.exit_code}${said ? `: ${said}` : ''}`, exit: r.exit_code, ...printed };
}

/** Ask the VM. */
export async function askInside(sandboxId: string, health: Exclude<Health, { by: 'http' }>): Promise<Inside> {
  const run = (cmd: string[], max_output_bytes: number) =>
    upkeepInvm<Ran>(sandboxId, { op: 'exec', cmd, timeout_ms: HEALTH_CMD_MS, max_output_bytes }, HEALTH_CMD_MS + ANSWER_MS).catch(() => null);
  const r = await (health.by === 'cmd' ? run(releaseArgv(health.cmd), 65_536) : run(aliveArgv, 4096));
  const said = r && (health.by === 'cmd' ? cmdSaid(r) : SAYS[r.stdout?.trim() ?? '']);
  if (said) return said;
  // It could not run the command: for want of memory, say, or because nothing in it answers any more.
  const vm = await pingInvm(sandboxId, 3000);
  return vm === 'alive' ? { is: health.by === 'cmd' ? 'cmd_failed' : 'not_running', detail: 'its VM could not run the health check' }
    : vm === 'guest-dead' ? { is: 'silent', detail: 'its VM did not answer' } : { is: 'unreachable', detail: "the VM's host did not answer" };
}
