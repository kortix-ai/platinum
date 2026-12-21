// What a release printed, as one text a client can follow with a cursor.
//
// The build host streams into templates.build_logs, which is a window: the last
// 32 KiB while the build runs, then rewritten as a trimmed summary when it ends.
// A cursor into that jumps. So the worker copies what is new into the release's
// own log, which only ever grows, up to a bound.
//
// Credentials are taken out here, before anything is stored (redact.ts), and only
// here: a stored log is shown as it is, so a cursor is a place in text that never
// changes. Every write is part of the transaction that holds the release
// (worker.ts Claim.write).
import { eq, sql } from 'drizzle-orm';
import { BUILD_LOG_CUT, BUILD_LOG_WINDOW } from '../buildRetry';
import { db } from '../db/client';
import { overlap, redact } from './redact';
import { appDeploymentLogs } from './schema';

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Most of a build's output kept per release. */
export const BUILD_LOG_MAX = 256 * 1024;
/** Most of the app's own log kept when its health check failed. */
export const APP_LOG_MAX = 32 * 1024;
const CUT = '\n… the rest of this log is not kept …\n';
/** Stands in a log where output may be missing before what follows, or be repeated in it. */
const GAP = '\n…\n';
/** Stands in a log for output that may hold a credential nobody can name any more. */
export const NOT_SHOWN = '[the output is not shown: a credential that may be in it could not be read]\n';

/**
 * Whether a window has lost its beginning: whoever cut it says so, or it is as
 * long as the longest kept while a build runs (in characters, as Postgres counts).
 */
export const isCut = (window: string): boolean => window.startsWith(BUILD_LOG_CUT)
  || (window.length >= BUILD_LOG_WINDOW && [...window].length >= BUILD_LOG_WINDOW);
/** No credential in a URL is taken to be longer than this. */
const HEAD_MAX = 1024;
/**
 * A window without the word it was cut in: what is left of a URL there no
 * longer says that it holds a credential. A whole one is returned as it is.
 */
export function uncut(window: string): string {
  if (!isCut(window)) return window;
  const text = window.startsWith(BUILD_LOG_CUT) ? window.slice(BUILD_LOG_CUT.length) : window;
  const at = text.slice(0, HEAD_MAX).search(/\s/);
  return text.slice(at < 0 ? HEAD_MAX : at + 1);
}

/**
 * What only one of the two forms of a build's output has. The host writes a
 * heading before each phase in the summary it sends at the end, on a line of its
 * own (templates.go); in the stream alone it says, after a ▶, what it did itself.
 */
const HOST_LINES = /\n?---- (?:git clone \([^\n]*\)|nixpacks \(framework detect\)|podman build|template-from-docker\.sh) ----\n|\x1b\[36m▶\x1b\[0m [^\n]*(?:\n|$)/g;
/** `text` without those lines, and where in `text` a place in that is. `cut`: it may open with what is left of a heading. */
function plainOutput(text: string, cut = false): { text: string; at: (i: number) => number } {
  const parts: { from: number; start: number }[] = [];
  let out = '', from = (cut && /^[^\n]*(?:\)|build|\.sh) ----\n/.exec(text)?.[0].length) || 0;
  const take = (to: number) => { if (to > from) { parts.push({ from, start: out.length }); out += text.slice(from, to); } };
  for (const m of text.matchAll(HOST_LINES)) if (m.index >= from) { take(m.index); from = m.index + m[0].length; }
  take(text.length);
  return { text: out, at: (i) => { const p = parts.findLast((q) => q.start < i); return p ? p.from + i - p.start : 0; } };
}

/**
 * What to append to `have` so it also covers `next`: the output so far, its
 * newest tail when its beginning was `cut`, or the summary of an ended build.
 * Never lose, sometimes repeat: where the two are not seen to meet, all of
 * `next` follows, after a line that says so.
 *
 * The one thing it cannot tell is how often a text that repeats itself for
 * longer than the whole window was printed: the window looks the same each time.
 */
export function newLogText(have: string, next: string, cut = false): string {
  if (!next || !have) return next;
  const now = plainOutput(next, cut), gap = have.lastIndexOf(GAP);
  // What was kept, and what was kept since a gap: a build that began again.
  const kept = [have, ...(gap < 0 ? [] : [have.slice(gap + GAP.length)])].map((t) => plainOutput(t).text);
  // The whole output goes on exactly where the log ends. A failure's reason comes after the output less the space at its end.
  if (!cut) for (const k of [...kept, ...kept.map((t) => `${t.trimEnd()}\n\n[build failed]`)]) {
    if (k && now.text.startsWith(k)) return next.slice(now.at(k.length - (kept.includes(k) ? 0 : '\n\n[build failed]'.length)));
  }
  // The end of it begins inside the log.
  if (cut) {
    const all = kept[0]!;
    const met = all.endsWith(now.text) ? now.text.length : overlap(all, now.text);
    if (met) return next.slice(now.at(met));
  }
  return GAP + next;
}

export async function readLog(deploymentId: string): Promise<{ build: string; app: string | null }> {
  const [l] = await db.select().from(appDeploymentLogs).where(eq(appDeploymentLogs.deploymentId, deploymentId)).limit(1);
  return { build: l?.buildLog ?? '', app: l?.appLog ?? null };
}

/**
 * Append what a look at a build's output adds to a release's log, up to
 * BUILD_LOG_MAX, without `secrets`: all the build was given, the same at every
 * look. null: they cannot be told, so one line says that nothing is shown.
 */
export async function followBuildLog(tx: Tx, deploymentId: string, window: string, ended: boolean, secrets: string[] | null): Promise<void> {
  const [l] = await tx.select({ build: appDeploymentLogs.buildLog }).from(appDeploymentLogs).where(eq(appDeploymentLogs.deploymentId, deploymentId)).limit(1);
  const build = l?.build ?? '';
  if (build.endsWith(CUT) || build.endsWith(NOT_SHOWN)) return;
  const output = window.replaceAll('\0', ''); // the one character Postgres text cannot hold
  let more = secrets ? newLogText(build, redact(uncut(output), secrets, !ended), isCut(output)) : NOT_SHOWN;
  if (!more) return;
  if (build.length + more.length > BUILD_LOG_MAX) more = more.slice(0, Math.max(0, BUILD_LOG_MAX - build.length)) + CUT;
  await tx.insert(appDeploymentLogs).values({ deploymentId, buildLog: more })
    .onConflictDoUpdate({ target: appDeploymentLogs.deploymentId, set: { buildLog: sql`${appDeploymentLogs.buildLog} || excluded.build_log` } });
}

/** Keep the end of what the app itself printed, without `secrets` (null as above). */
export async function saveAppLog(tx: Tx, deploymentId: string, text: string, secrets: string[] | null): Promise<void> {
  if (!text.trim()) return;
  const appLog = secrets ? redact(text.replaceAll('\0', ''), secrets).slice(-APP_LOG_MAX) : NOT_SHOWN;
  await tx.insert(appDeploymentLogs).values({ deploymentId, appLog })
    .onConflictDoUpdate({ target: appDeploymentLogs.deploymentId, set: { appLog } });
}

/** The whole log: the build's, then the app's own when there is one. It only ever grows. */
export const logText = (l: { build: string; app: string | null }): string =>
  l.app === null ? l.build : `${l.build}${l.build && !l.build.endsWith('\n') ? '\n' : ''}---- app log ----\n${l.app}`;

/** The text after `cursor`, and the cursor to ask with next. */
export function logPage(text: string, cursor: number): { text: string; cursor: number } {
  const from = Math.min(Math.max(0, Math.trunc(cursor) || 0), text.length);
  return { text: text.slice(from), cursor: text.length };
}
