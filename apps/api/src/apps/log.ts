// What a release printed, as one text a client can follow with a cursor.
//
// The build host streams into templates.build_logs, which is a window: the last
// 32 KiB while the build runs, then rewritten as a trimmed summary when it ends.
// A cursor into that jumps. So the worker copies what is new into the release's
// own log, which only ever grows, up to a bound.
//
// Credentials are taken out before anything is kept (redact.ts), and the two
// are lined up as they are kept: redacted, with the same secrets every time.
// While the build runs only the settled part of a look is taken; the look at an
// ended build takes the rest.
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { BUILD_LOG_CUT, BUILD_LOG_WINDOW } from '../buildRetry';
import { overlap, redact } from './redact';
import { appDeploymentLogs } from './schema';

/** Most of a build's output kept per release. */
export const BUILD_LOG_MAX = 256 * 1024;
/** Most of the app's own log kept when its health check failed. */
export const APP_LOG_MAX = 32 * 1024;
const CUT = '\n… the rest of this log is not kept …\n';
/** What stands for output that was gone before it was looked at. */
const GAP = '\n…\n';
/** Long enough to be unique in build output, short enough to survive a chunk edge. */
const OVERLAP = 400;

/** Whether a window has lost its beginning: whoever cut it says so, or it is as long as the longest kept while a build runs. */
const isCut = (window: string): boolean => window.startsWith(BUILD_LOG_CUT)
  || (window.length >= BUILD_LOG_WINDOW && [...window].length >= BUILD_LOG_WINDOW); // counted as Postgres does

/**
 * A window without the word it was cut in: what is left of a URL there no
 * longer says that it holds a credential. A whole one is returned as it is.
 */
export function wholeWords(window: string): string {
  if (!isCut(window)) return window;
  const text = window.startsWith(BUILD_LOG_CUT) ? window.slice(BUILD_LOG_CUT.length) : window;
  const at = text.search(/\s/);
  return at < 0 ? '' : text.slice(at + 1);
}

/**
 * Where `next` goes on after `have`, or null when nothing says that they meet.
 * An exact continuation is looked for first, and a repeated line is never
 * mistaken for the end of what was kept.
 */
function continuesAt(have: string, next: string, whole: boolean, ended: boolean): number | null {
  if (whole) {
    // What was kept since a gap is the beginning of a build that began again.
    const gap = have.lastIndexOf(GAP), since = gap < 0 ? have : have.slice(gap + GAP.length);
    for (const s of [have, since]) if (s && next.startsWith(s)) return s.length;
    // An ended build's summary puts lines of its own first.
    const at = ended && since ? next.indexOf(since) : -1;
    if (at >= 0) return at + since.length;
  }
  if (have.endsWith(next)) return next.length;
  // The window slid: it begins inside what was kept.
  const slid = overlap(have, next);
  if (slid >= OVERLAP) return slid;
  const at = have.length >= OVERLAP ? next.lastIndexOf(have.slice(-OVERLAP)) : -1;
  return at < 0 ? null : at + OVERLAP;
}

/**
 * What to append to `have` so it also covers `window`, the output so far or its
 * newest tail, without `secrets`. `ended`: the window is the finished build's
 * rewritten summary, of which only the failure line is news when the rest does
 * not line up with what was kept.
 */
export function newLogText(have: string, window: string, ended = false, secrets: Iterable<string> = []): string {
  const next = redact(wholeWords(window), secrets, !ended);
  if (!next || !have) return next;
  const cut = isCut(window);
  const at = continuesAt(have, next, !cut, ended);
  if (at !== null) return next.slice(at);
  if (ended && !cut) {
    const why = next.lastIndexOf('[build failed]');
    // Once: the step that reads an ended build can run again.
    return why >= 0 && !have.includes(next.slice(why)) ? `\n${next.slice(why)}\n` : '';
  }
  // More than a window went by between two looks, or the build began again.
  return GAP + next;
}

export async function readLog(deploymentId: string): Promise<{ build: string; app: string | null }> {
  const [l] = await db.select().from(appDeploymentLogs).where(eq(appDeploymentLogs.deploymentId, deploymentId)).limit(1);
  return { build: l?.buildLog ?? '', app: l?.appLog ?? null };
}

/**
 * Append to a release's build log what a look at its output adds, up to
 * BUILD_LOG_MAX. `secrets` are the release's own, the same at every look.
 */
export async function followBuildLog(deploymentId: string, window: string, ended = false, secrets: Iterable<string> = []): Promise<void> {
  const { build } = await readLog(deploymentId);
  if (build.endsWith(CUT)) return;
  // NUL is the one character Postgres text cannot hold.
  let more = newLogText(build, window.replaceAll('\0', ''), ended, secrets);
  if (!more) return;
  if (build.length + more.length > BUILD_LOG_MAX) more = more.slice(0, Math.max(0, BUILD_LOG_MAX - build.length)) + CUT;
  await db.insert(appDeploymentLogs).values({ deploymentId, buildLog: more })
    .onConflictDoUpdate({ target: appDeploymentLogs.deploymentId, set: { buildLog: sql`${appDeploymentLogs.buildLog} || excluded.build_log` } });
}

export async function saveAppLog(deploymentId: string, text: string): Promise<void> {
  const appLog = text.replaceAll('\0', '').slice(-APP_LOG_MAX);
  if (!appLog.trim()) return;
  await db.insert(appDeploymentLogs).values({ deploymentId, appLog })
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
