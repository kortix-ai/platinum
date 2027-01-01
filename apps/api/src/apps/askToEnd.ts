// Before an app's VM is deleted, or stopped without its memory, the app's
// program is asked to end: it finishes the requests it has, puts back the job
// it is on, and a database closes its files. As `docker stop` does it: a
// signal, then at most `maxMs`, then the VM goes whether or not it has ended.
//
// Which program: the one /sbin/pt-init started, whose output is the app's log
// (infra/scripts/template-from-docker.sh pt-app-launch). What that started is
// its own to end. But a shell that ran it as a child dies of the signal and
// leaves it to pid 1, with the same output: it is then asked as well.
//
// No call waits for the end, so no deploy waits for an app that takes its
// time. That it was asked, and when, is on the VM's row before any signal is
// sent (platform.ts askToEnd): every control plane counts the time from there,
// whatever the VM says, and knows that what runs there is no longer the app
// (monitor.ts step). Which processes were asked is kept in the VM.
import { upkeepInvm } from '../invmAgent';
import { APP_LOG } from '../sandboxLogs';

export const ASK = {
  /** What a program has to end in, as with `docker stop`. */
  maxMs: 10_000,
  /** Asked again this often whether it has. */
  againMs: 1_000,
  /** A VM that has not answered by then is not waited for. */
  answerMs: 4_000,
};

/** An empty file in the VM for each process that was asked: this, its boot, the process. */
const MARK = '/run/pt-app-asked';
// Only the shell and `sleep` are used: an image can lack all else. A postgres is asked with SIGINT, as its image names
// it (STOPSIGNAL): at SIGTERM it waits for its clients. No other image can say so here yet.
// Prints `ended`, or `ending`. A process is asked by whoever makes its file, so once, also when two control planes ask at
// the same moment: some programs take a second signal as "at once". Without the file there is no signal.
// Prints `younger`, and sends none, in a VM that was stopped and booted since this was sent: what runs there was not to
// end. Its uptime tells: less than the `up` seconds the VM had been up. A clock in a VM falls behind while it is paused,
// so from 20 s on, which no VM that was booted in the few seconds a call takes can have, half of them will do.
export const ASK_SH = String.raw`mark=$1 log=$2 up=$3
read -r now _ < /proc/uptime && read -r boot < /proc/sys/kernel/random/boot_id || exit 1
now=${'$'}{now%%.*}
[ "$now" -ge "$up" ] || { [ "$now" -ge 20 ] && [ $((now * 2)) -ge "$up" ]; } || { echo younger; exit 0; }
n=0
while :; do
  left=
  for d in /proc/[0-9]*; do
    [ "$d/fd/1" -ef "$log" ] || continue
    s=; read -r s 2>/dev/null < "$d/stat" || continue
    s=${'$'}{s##*) }; s=${'$'}{s#* }
    [ "${'$'}{s%% *}" = 1 ] || continue
    left=1 p=${'$'}{d#/proc/}
    f=$mark-$boot-$p
    [ ! -e "$f" ] || continue
    (set -C; : > "$f") 2>/dev/null || { [ -e "$f" ] && continue; exit 1; }
    c=; read -r c 2>/dev/null < "/proc/$p/comm"
    if [ "$c" = postgres ]; then kill -INT "$p"; else kill -TERM "$p"; fi 2>/dev/null
  done
  [ -n "$left" ] || { echo ended; exit 0; }
  n=$((n + 1))
  [ "$n" -lt 5 ] && sleep 0.2 2>/dev/null || break
done
echo ending`;

const inVm = async (sandboxId: string, upS: number) => {
  const r = await upkeepInvm<{ ok: boolean; exit_code?: number; stdout?: string }>(sandboxId,
    { op: 'exec', cmd: ['/bin/sh', '-c', ASK_SH, 'pt-ask', MARK, APP_LOG, String(upS)], timeout_ms: ASK.answerMs - 500, max_output_bytes: 4096 }, ASK.answerMs);
  return r.exit_code === 0 ? (r.stdout ?? '').trim() : null;
};

/**
 * Ask the app's program in a VM that has run for `upS` seconds to end. True: it has, or nobody there answers. False: it is
 * still at it, or the VM was booted since `upS` was read, and is to be looked at again.
 */
export const programEnded = async (sandboxId: string, upS: number, ask = inVm): Promise<boolean> => {
  const said = await ask(sandboxId, upS).catch(() => null);
  if (said === 'younger') console.warn(`[apps] VM ${sandboxId}: its program was not asked to end: the VM has not been up for the ${upS} s its row says`);
  return said !== 'ending' && said !== 'younger';
};
