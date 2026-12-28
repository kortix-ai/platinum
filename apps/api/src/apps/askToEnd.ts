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

/** One line in the VM: its boot, the processes that were asked. One from an earlier boot is none. */
const MARK = '/run/pt-app-asked';
// Only the shell and `sleep` are used: an image can lack all else. A postgres is asked with SIGINT, as its image names
// it (STOPSIGNAL): at SIGTERM it waits for its clients. No other image can say so here yet.
// Prints `ended`, or `ending`. No signal is sent without its mark: some programs take a second one as "at once". Nor
// is one in a VM that has not been up for even half of the `up` seconds it was when this was sent: it was stopped and
// booted meanwhile, and its program is not the one that was to end.
export const ASK_SH = String.raw`mark=$1 log=$2 up=$3
read -r now _ < /proc/uptime && [ $((${'$'}{now%%.*} * 2 + 2)) -ge "$up" ] && read -r boot < /proc/sys/kernel/random/boot_id || exit 1
asked=
if [ -f "$mark" ]; then
  read -r b more < "$mark"
  [ "$b" != "$boot" ] || asked=$more
fi
n=0
while :; do
  left= new=
  for d in /proc/[0-9]*; do
    [ "$d/fd/1" -ef "$log" ] || continue
    s=; read -r s 2>/dev/null < "$d/stat" || continue
    s=${'$'}{s##*) }; s=${'$'}{s#* }
    [ "${'$'}{s%% *}" = 1 ] || continue
    left=1
    case " $asked " in *" ${'$'}{d#/proc/} "*) ;; *) new="$new ${'$'}{d#/proc/}" ;; esac
  done
  [ -n "$left" ] || { echo ended; exit 0; }
  if [ -n "$new" ]; then
    asked="$asked$new"
    echo "$boot $asked" > "$mark" || exit 1
    for p in $new; do
      c=; read -r c 2>/dev/null < "/proc/$p/comm"
      if [ "$c" = postgres ]; then kill -INT "$p"; else kill -TERM "$p"; fi 2>/dev/null
    done
  fi
  n=$((n + 1))
  [ "$n" -lt 5 ] && sleep 0.2 2>/dev/null || break
done
echo ending`;

const inVm = async (sandboxId: string, upS: number) => {
  const r = await upkeepInvm<{ ok: boolean; exit_code?: number; stdout?: string }>(sandboxId,
    { op: 'exec', cmd: ['/bin/sh', '-c', ASK_SH, 'pt-ask', MARK, APP_LOG, String(upS)], timeout_ms: ASK.answerMs - 500, max_output_bytes: 4096 }, ASK.answerMs);
  return r.exit_code === 0 ? (r.stdout ?? '').trim() : null;
};

/** Ask the app's program in a VM that has run for `upS` seconds to end. True: it has, or nobody there answers. False: it is still at it. */
export const programEnded = async (sandboxId: string, upS: number, ask = inVm): Promise<boolean> =>
  await ask(sandboxId, upS).catch(() => null) !== 'ending';
