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

/** What the image's own command prints, both streams, opened anew at each boot (infra/scripts/template-from-docker.sh pt-app-launch). */
export const APP_LOG = '/var/log/pt-app.log';

interface LogSource {
  path: string;
  description: string;
}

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
// The start of the file can be a hole, gigabytes of zeros that take no disk
// (apps/logTrim.ts). `tail -n` alone reads back through it when the lines after
// it are too few, so it is given only the last LOG_READ_BYTES, without the NULs.
// When the file is longer than that, CUT on stderr says so.
const LOG_READ_BYTES = 4 * 1024 * 1024;
const CUT = 'pt-logs: cut';
const TAIL = `[ -e "$1" ] || exit ${LOG_MISSING_EXIT}
[ -z "$(find -L "$1" -size +${LOG_READ_BYTES}c 2>/dev/null)" ] || echo '${CUT}' >&2
tail -c ${LOG_READ_BYTES} -- "$1" | LC_ALL=C tr -d '\\000' | tail -n "$2"`;
/** The last `lines` lines of the file. */
export function tailArgv(path: string, lines: number): string[] {
  return ['sh', '-c', TAIL, 'pt-logs', path, String(lines)];
}

// Split what tail returned into at most `n` lines. The trailing newline is not
// an empty line; a CR before it is not content. Asked for one line more than
// `n`, a file that has more is truncated:true; so is one of which only the end
// was read, said on stderr.
export function parseLogTail(text: string, n: number, stderr = ''): { lines: string[]; truncated: boolean } {
  if (text === '') return { lines: [], truncated: stderr.includes(CUT) };
  const all = text.split('\n');
  if (all[all.length - 1] === '') all.pop();
  const lines = all.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (lines.length <= n) return { lines, truncated: stderr.includes(CUT) };
  return { lines: lines.slice(-n), truncated: true };
}
