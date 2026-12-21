// What a release printed, as one text a client can follow with a cursor.
//
// The build host streams into templates.build_logs, which is a window: the last
// 32 KiB while the build runs, then rewritten as a trimmed summary when it ends.
// A cursor into that jumps. So the worker copies what is new into the release's
// own log, which only ever grows, up to a bound. What is copied has its
// credentials taken out first, and stops short of one the window ends inside of:
// the next look has it whole, and continues from exactly what was kept.
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { redact } from './redact';
import { appDeploymentLogs } from './schema';

/** Most of a build's output kept per release. */
export const BUILD_LOG_MAX = 256 * 1024;
/** Most of the app's own log kept when its health check failed. */
export const APP_LOG_MAX = 32 * 1024;
const CUT = '\n… the rest of this log is not kept …\n';
/** Long enough to be unique in build output, short enough to survive a chunk edge. */
const OVERLAP = 400;

/**
 * What to append to `have` so it also covers `window`, the newest tail of the
 * same output. `ended`: the window is the finished build's rewritten summary,
 * of which only the failure line is news once the build was followed.
 */
export function newLogText(have: string, window: string, ended = false): string {
  if (!window) return '';
  if (!have) return window;
  const tail = have.slice(-OVERLAP);
  const at = window.lastIndexOf(tail);
  if (at >= 0) return window.slice(at + tail.length);
  if (ended) {
    const why = window.lastIndexOf('[build failed]');
    // Once: the step that reads an ended build can run again.
    return why >= 0 && !have.includes(window.slice(why)) ? `\n${window.slice(why)}\n` : '';
  }
  // More than a window went by between two looks.
  return `\n…\n${window}`;
}

export async function readLog(deploymentId: string): Promise<{ build: string; app: string | null }> {
  const [l] = await db.select().from(appDeploymentLogs).where(eq(appDeploymentLogs.deploymentId, deploymentId)).limit(1);
  return { build: l?.buildLog ?? '', app: l?.appLog ?? null };
}

/** Below what either end keeps of a longer log (32 KiB), less the space trimmed off its end. */
const WINDOW_CUT = 30 * 1024;

/**
 * A window without its first line when that may be the rest of a cut one: what
 * is left of a URL there no longer says that it holds a credential.
 */
export function wholeLines(window: string): string {
  if (Buffer.byteLength(window) < WINDOW_CUT) return window;
  const text = window.replace(/^…\(truncated\)…\n/, '');
  const at = text.search(/[\r\n]/);
  return at < 0 ? '' : text.slice(at + 1);
}

/** Append to a release's build log, up to BUILD_LOG_MAX, without `secrets` (redact.ts). */
export async function followBuildLog(deploymentId: string, window: string, ended = false, secrets: Iterable<string> = []): Promise<void> {
  const { build } = await readLog(deploymentId);
  if (build.endsWith(CUT)) return;
  // NUL is the one character Postgres text cannot hold.
  let more = newLogText(build, redact(wholeLines(window.replaceAll('\0', '')), secrets, !ended), ended);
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
