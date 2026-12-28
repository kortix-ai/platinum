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
// time. What was asked, and when, is kept in the VM: another control plane goes
// on from there. The VM is not trusted: this process counts the time as well.
import { upkeepInvm } from '../invmAgent';
import { APP_LOG } from '../sandboxLogs';

export const ASK = {
  /** What a program has to end in, as with `docker stop`. */
  maxMs: 10_000,
  /** Asked again this often whether it has. */
  againMs: 1_000,
  /** A VM that has not answered by then is not waited for. */
  answerMs: 4_000,
  /** This process forgets it asked after this long. Longer than the minute between two sweeps (worker.ts sweepVms). */
  forgetMs: 150_000,
};

/** One line in the VM: its boot, the second it was asked in (since that boot), the processes that were. One from an earlier boot is none. */
const MARK = '/run/pt-app-asked';
// Only the shell and `sleep` are used: an image can lack all else. A postgres is asked with SIGINT, as its image names
// it (STOPSIGNAL): at SIGTERM it waits for its clients. No other image can say so here yet.
// Prints `ended`, or for how many seconds it was asked. No signal is sent without its mark: some programs take a second
// one as "at once".
export const ASK_SH = String.raw`mark=$1 log=$2
read -r now _ < /proc/uptime && now=${'$'}{now%%.*} && read -r boot < /proc/sys/kernel/random/boot_id || exit 1
at=$now asked=
if [ -f "$mark" ]; then
  read -r b a more < "$mark"
  [ "$b" != "$boot" ] || { at=$a; asked=$more; }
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
    echo "$boot $at$asked" > "$mark" || exit 1
    for p in $new; do
      c=; read -r c 2>/dev/null < "/proc/$p/comm"
      if [ "$c" = postgres ]; then kill -INT "$p"; else kill -TERM "$p"; fi 2>/dev/null
    done
  fi
  n=$((n + 1))
  [ "$n" -lt 5 ] && sleep 0.2 2>/dev/null || break
done
echo "$((now - at))"`;
const ASKED_SH = 'read -r boot < /proc/sys/kernel/random/boot_id && read -r b _ < "$1" && [ "$b" = "$boot" ]';

const inVm = async (sandboxId: string, script: string) => {
  const r = await upkeepInvm<{ ok: boolean; exit_code?: number; stdout?: string }>(sandboxId,
    { op: 'exec', cmd: ['/bin/sh', '-c', script, 'pt-ask', MARK, APP_LOG], timeout_ms: ASK.answerMs - 500, max_output_bytes: 4096 }, ASK.answerMs);
  return r.exit_code === 0 ? (r.stdout ?? '').trim() : null;
};

/** When this process first asked, by VM. */
const since = new Map<string, number>();

/**
 * Ask the app's program in a VM that runs to end. True: it has, it had its time, or nobody there answers; the VM can go.
 * False: it is still at it; call again in `againMs`.
 */
export async function askToEnd(sandboxId: string, ask = inVm, now = Date.now): Promise<boolean> {
  for (const [id, at] of since) if (now() - at > ASK.forgetMs) since.delete(id);
  const first = since.get(sandboxId) ?? now();
  since.set(sandboxId, first);
  let over = now() - first >= ASK.maxMs;
  if (!over) {
    const said = await ask(sandboxId, ASK_SH).catch(() => null);
    over = said === null || !(/^\d+$/.test(said) && Number(said) * 1000 < ASK.maxMs);
  }
  if (over) since.delete(sandboxId);
  return over;
}

/** Whether the program in this VM was asked to end since the VM booted: what runs there is no longer the app. */
export const wasAskedToEnd = (sandboxId: string): Promise<boolean> => inVm(sandboxId, ASKED_SH).then((said) => said !== null, () => false);
