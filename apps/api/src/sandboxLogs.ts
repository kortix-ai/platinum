// What a sandbox's guest writes to disk about ITSELF, and where — per runtime.
//
// GET /v1/sandboxes/:id/logs tails one of these files through the in-VM agent.
// It is deliberately NOT the `exec` capability, and that is the whole point: the
// caller chooses a NAME from this table — never a path, never a command — so a
// runtime that refuses exec (a cell: "a cell is not a shell", runtimes.ts) can
// still show its owner what its own runner wrote.
//
// Why it exists — dev, 2026-09-05: a cell sat `running` for 95 minutes answering
// 502, and the only thing that said why was /var/log/celld-boot.log inside a
// guest nothing was allowed to exec into. Reading it meant stopping the cell,
// loop-mounting its rootfs on the host, and starting it again.
//
// The transport already exists. Every guest runs invm-agent regardless of
// runtime — infra/scripts/template-from-docker.sh injects it into every
// from-image / from-spec rootfs, pt-celld's included, and it is what answers the
// reconciler's ping for a cell (infra/celld/RUNBOOK.md: "invm-agent answers the
// vsock ping whatever celld is doing"). So this is the same vsock `exec` the
// files routes use; only the contract differs: fixed paths, `tail`, nothing
// else. runtimeGate.test.ts pins /:id/logs as ungated for every runtime.
import { DEFAULT_RUNTIME } from './runtimes';

interface LogSource {
  path: string;
  description: string;
}

/** What an app's process prints, in its VM. */
export const APP_LOG = '/var/log/pt-app.log';

export const LOG_SOURCES: Record<string, Record<string, LogSource>> = {
  cell: {
    // celld's stdout+stderr, ONE stream: infra/celld/celld-boot.sh start_node
    // redirects `>>"$LOG_DIR/celld-$1.log" 2>&1`. Isolate lifecycle, node
    // lease, websocket accepts, eviction snapshots — and whatever the runtime
    // prints on the Worker's behalf. Node 0 only: pt-celld.spec.json pins
    // CELLD_NODES=1, and interleaving two nodes' files would not be a log.
    celld: {
      path: '/var/log/celld-0.log',
      description: 'celld node 0 — the runtime hosting the Worker: isolate lifecycle, node lease, websockets, evictions',
    },
    // The boot supervisor: `exec >>"$LOG" 2>&1` at the top of celld-boot.sh.
    // Appended, so it is also the history of every node restart with its rc
    // and backoff — the file that explained the 95 minutes. Like celld-0.log it
    // is capped (CELLD_LOG_MAX_MB, 64 MiB): past it the last 64 MiB move to
    // <name>.1 and the file starts again, because a Worker's console.log
    // reaches celld-0.log and could otherwise fill the cell's disk.
    boot: {
      path: '/var/log/celld-boot.log',
      description: 'celld-boot supervisor — eth0 bring-up, node starts, EXITED/restart lines',
    },
  },
  microvm: {
    // infra/scripts/template-from-docker.sh:871 —
    // `/sbin/pt-app </dev/null >/var/log/pt-app.log 2>&1 &`. Present on an
    // App deploy's VM (api/apps.ts reads the same file); a plain sandbox has
    // no such process, and the route answers exists:false rather than
    // inventing one.
    app: {
      path: APP_LOG,
      description: 'the app process started by pt-app (App deploys)',
    },
  },
};

// The first source listed for a runtime is what a caller gets without ?source=.
export const DEFAULT_TAIL = 200;
export const MAX_TAIL = 2000;

// A row with no runtime is a microVM — the same reading runtimeGate.ts gives it.
export function logSourcesFor(runtime: string | null | undefined): string[] {
  return Object.keys(LOG_SOURCES[runtime || DEFAULT_RUNTIME] ?? {});
}

type ResolvedLogSource =
  | { ok: true; runtime: string; source: string; path: string; sources: string[] }
  | { ok: false; runtime: string; reason: 'unsupported_runtime' | 'unknown_source'; sources: string[] };

export function resolveLogSource(runtimeKey: string | null | undefined, source: string | undefined): ResolvedLogSource {
  const runtime = runtimeKey || DEFAULT_RUNTIME;
  const sources = logSourcesFor(runtime);
  if (sources.length === 0) return { ok: false, runtime, reason: 'unsupported_runtime', sources };
  const name = source ?? sources[0];
  const def = (LOG_SOURCES[runtime] ?? {})[name];
  if (!def) return { ok: false, runtime, reason: 'unknown_source', sources };
  return { ok: true, runtime, source: name, path: def.path, sources };
}

// ?tail=N → N, or null when the value is not an integer in [1, MAX_TAIL].
export function parseTailQuery(raw: string | undefined): number | null {
  if (raw === undefined) return DEFAULT_TAIL;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (n < 1 || n > MAX_TAIL) return null;
  return n;
}

// A missing file is an ANSWER, not a transport failure — a plain sandbox has no
// pt-app.log, and a cell that has never restarted a node has a short boot log.
// `tail` on a missing path also exits 1, so the script tests first and exits
// with a code tail cannot produce.
export const LOG_MISSING_EXIT = 44;

// The argv handed to invm-agent's `exec` (no shell of its own — main.go doExec
// runs argv directly, so the shell is explicit here). The path and the count
// arrive as POSITIONAL PARAMETERS, not by interpolation: nothing user-controlled
// reaches this function, and keeping it that way means nothing needs quoting.
//
// tail is asked for ONE MORE line than the caller wants: if it arrives, the
// file has more than `n` lines and parseLogTail reports truncated:true.
export function tailArgv(path: string, n: number): string[] {
  return ['sh', '-c', `[ -e "$1" ] || exit ${LOG_MISSING_EXIT}; exec tail -n "$2" -- "$1"`, 'pt-logs', path, String(n + 1)];
}

// Split what tail returned into at most `n` lines. The trailing newline is not
// an empty line; a CR before it is not content.
export function parseLogTail(text: string, n: number): { lines: string[]; truncated: boolean } {
  if (text === '') return { lines: [], truncated: false };
  const all = text.split('\n');
  if (all[all.length - 1] === '') all.pop();
  const lines = all.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (lines.length <= n) return { lines, truncated: false };
  return { lines: lines.slice(-n), truncated: true };
}

// ── an app's log ────────────────────────────────────────────────────────────
//
// It can have a hole at its start: length without content. `tail` asked for more lines than there are after the hole
// goes on through it and prints it all as NULs, hundreds of MiB for one poll of a dashboard. So a file with a hole is
// read from its last LOG_WINDOW_BYTES and no further, and the script says so by how it exits. Any other file is read by
// `tail` as a cell's is.
export const LOG_WINDOW_BYTES = 4 * 1024 * 1024;
/** The script's own exits: read from the window only; what is at the path is no file. */
const LOG_WINDOW_EXIT = 46, LOG_NOT_A_FILE_EXIT = 45;

// $r is how the first tail of the pipe ended, which a shell without pipefail does not tell. A guest without `stat` is
// read whole.
const APP_TAIL = `[ -e "$1" ] || exit ${LOG_MISSING_EXIT}
[ -f "$1" ] || { echo "not a regular file" >&2; exit ${LOG_NOT_A_FILE_EXIT}; }
set -- "$1" "$2" "$3" $(stat -L -c '%s %b' -- "$1" 2>/dev/null)
if [ "\${4:-0}" -le "$3" ] || [ "$(( \${5:-0} * 512 ))" -ge "$4" ]; then exec tail -n "$2" -- "$1"; fi
exec 4>&1
r=$({ { tail -c "$3" -- "$1"; echo "$?" >&3; } | tail -n "$2" >&4; } 3>&1) || exit 1
[ "$r" = 0 ] || exit 1
exit ${LOG_WINDOW_EXIT}`;

/** As tailArgv, one line more than asked for included. */
export function appTailArgv(path: string, n: number): string[] {
  return ['sh', '-c', APP_TAIL, 'pt-logs', path, String(n + 1), String(LOG_WINDOW_BYTES)];
}

export interface AppLogEnd {
  /** At most the lines asked for, as printed. */
  text: string;
  /** The log has more than this: earlier lines, or bytes past the window. */
  truncated: boolean;
}

/** What appTailArgv's command answered; null = there is no log. Throws, with why, when it could not be read. */
export function appLogEnd(r: { exit_code?: number; stdout?: string; stderr?: string; error?: string }, n: number): AppLogEnd | null {
  if (r.exit_code === LOG_MISSING_EXIT) return null;
  const window = r.exit_code === LOG_WINDOW_EXIT;
  if (r.error || (!window && (r.exit_code ?? 0) !== 0)) {
    throw new Error(`could not read ${APP_LOG} in the guest (exit ${r.exit_code ?? '?'}): ${(r.stderr || r.error || '').trim().slice(0, 300)}`);
  }
  const text = r.stdout ?? '';
  const lines = text.split('\n');
  const count = lines.length - (lines.at(-1) === '' ? 1 : 0);
  if (count > n) return { text: lines.slice(count - n).join('\n'), truncated: true };
  if (!window) return { text, truncated: false };
  // Fewer lines than asked for: the first is from where the window starts, which can be the middle of one. When it is
  // the only one its end is kept, marked, from its first whole word on: half a secret is not found to be taken out.
  return { text: count > 1 ? lines.slice(1).join('\n') : `…${text.replace(/^\S*\s/, '')}`, truncated: true };
}
