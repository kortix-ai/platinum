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
// It can be hundreds of MiB with one line in it, or have a hole at its start: length without content, which `tail`
// reads as NULs. So no more than a window at its end is read, and no line but those asked for is sent: a reply has a
// limit, and what comes before them could fill it. The script says by how it exits whether that is all there is.

/** Longest window first. The first is as much as one reply holds; the last goes through whatever its bytes are, at six in a reply for each. */
export const LOG_WINDOWS = [16 * 1024 * 1024, 2.5 * 1024 * 1024];
/** The script's own exits: there is more before these lines; they start where the window does; what is at the path is no file. */
const LOG_MORE_EXIT = 46, LOG_WINDOW_EXIT = 47, LOG_NOT_A_FILE_EXIT = 45;

// tee sends the lines (4) and has them counted (5), which is a pipe where the reply itself can be a socket.
// $r: how the first three of the pipe ended, which a shell without pipefail does not tell, and how many bytes were sent.
// The size is taken after that, so a log that grew meanwhile has more. One byte before the window is read with it
// (appTailArgv): it tells whether the window starts where a line does.
const APP_TAIL = `[ -e "$1" ] || exit ${LOG_MISSING_EXIT}
[ -f "$1" ] || { echo "not a regular file" >&2; exit ${LOG_NOT_A_FILE_EXIT}; }
exec 4>&1
r=$({ { tail -c "$3" -- "$1"; echo "$?" >&3; } | { tail -n "$2"; echo "$?" >&3; } | { tee /dev/fd/5 5>&1 >&4; echo "$?" >&3; } | wc -c; } 3>&1)
set -- "$1" "$3" $r
[ "$3$4$5" = 000 ] || exit 1
s=$(stat -L -c %s -- "$1" 2>/dev/null || wc -c <"$1") || exit 1
[ "$6" -lt "$s" ] || exit 0
[ "$6" -lt "$2" ] || exit ${LOG_WINDOW_EXIT}
exit ${LOG_MORE_EXIT}`;

export function appTailArgv(path: string, n: number, window: number): string[] {
  return ['sh', '-c', APP_TAIL, 'pt-logs', path, String(n), String(window + 1)];
}

export interface AppLogEnd {
  /** At most the lines asked for, as printed. */
  text: string;
  /** The log has more than this: earlier lines, or the start of the first of these. */
  truncated: boolean;
}

/** What appTailArgv's command answered; null = there is no log. Throws, with why, when it could not be read. */
export function appLogEnd(r: { exit_code?: number; stdout?: string; stderr?: string; error?: string }): AppLogEnd | null {
  const exit = r.exit_code ?? 0, text = r.stdout ?? '';
  if (exit === LOG_MISSING_EXIT) return null;
  if (r.error || (exit !== 0 && exit !== LOG_MORE_EXIT && exit !== LOG_WINDOW_EXIT)) {
    throw new Error(`could not read ${APP_LOG} in the guest (exit ${r.exit_code ?? '?'}): ${(r.stderr || r.error || '').trim().slice(0, 300)}`);
  }
  if (exit !== LOG_WINDOW_EXIT) return { text, truncated: exit === LOG_MORE_EXIT };
  // Up to the first newline it is the rest of a line, or nothing at all when that newline is the byte before the window.
  const line = text.indexOf('\n');
  if (line >= 0 && line < text.length - 1) return { text: text.slice(line + 1), truncated: true };
  // The one line there is does not fit. Its end is kept, marked, from its first whole word on: half a secret is not
  // found to be taken out.
  const word = text.search(/\s/);
  return { text: `…${text.slice(word >= 0 && word < text.length - 1 ? word + 1 : 1)}`, truncated: true };
}
