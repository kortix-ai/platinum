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
import { BUILD_LOG_CUT, BUILD_LOG_NOTE, BUILD_LOG_WINDOW } from '../buildRetry';
import { db } from '../db/client';
import { releaseSecrets } from './env';
import { redact } from './redact';
import { appDeploymentLogs } from './schema';

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Most of a build's output kept per release. */
export const BUILD_LOG_MAX = 256 * 1024;
/** Most of the app's own log kept when its health check failed. */
export const APP_LOG_MAX = 32 * 1024;
const CUT = '\n… the rest of this log is not kept …\n';
/** Long enough to be unique in build output, short enough to survive a chunk edge. */
const OVERLAP = 400;
/** Stands in a log for output that may hold a credential nobody can name any more. */
export const NOT_SHOWN = '[the output is not shown: a credential that may be in it could not be read]\n';

/** A line about a release as it may be stored: an error, a hint, what a check saw. Its health path or a VM's own words can hold a secret. */
export function storable(said: string, d: Parameters<typeof releaseSecrets>[0]): string {
  const secrets = releaseSecrets(d);
  return secrets ? redact(said, secrets) : NOT_SHOWN.trim();
}

/** No credential in a URL is taken to be longer than this. */
const HEAD_MAX = 1024;
/**
 * A window without the word it was cut in: what is left of a URL there no
 * longer says that it holds a credential. A whole one is returned as it is. It
 * was cut when whoever cut it says so, or when it is as long as the longest kept
 * while a build runs (counted in characters, as Postgres does).
 */
export function uncut(window: string): string {
  const said = window.startsWith(BUILD_LOG_CUT);
  if (!said && (window.length < BUILD_LOG_WINDOW || [...window].length < BUILD_LOG_WINDOW)) return window;
  const text = said ? window.slice(BUILD_LOG_CUT.length) : window;
  const at = text.slice(0, HEAD_MAX).search(/\s/);
  return text.slice(at < 0 ? HEAD_MAX : at + 1);
}

/**
 * An ended build's log without `secrets`. What the build printed and each line
 * added after it are taken one by one: a build that was stopped can end inside a
 * secret, and only at the end of a text is a part of one looked for.
 */
export const endedLog = (window: string, secrets: string[]): string =>
  uncut(window).split(BUILD_LOG_NOTE).map((part) => redact(part, secrets)).join('');

/**
 * What to append to `have` so it also covers `window`, the newest tail of the
 * same output. `ended`: the window is the finished build's rewritten summary,
 * of which only the failure line is news once the build was followed.
 */
export function newLogText(have: string, window: string, ended = false): string {
  if (!window) return '';
  // The whole output so far, and nothing repeated in it can be taken for its end.
  if (window.startsWith(have)) return window.slice(have.length);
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

/**
 * Add to the end of a release's log, before the app's own part. For what a later
 * step printed: its caller takes the secrets out of that, then adds what it says
 * about it, and bounds the whole. Nothing kept so far changes, so cursors stay right.
 */
export async function appendLog(tx: Tx, deploymentId: string, text: string): Promise<void> {
  await tx.insert(appDeploymentLogs).values({ deploymentId, buildLog: text })
    .onConflictDoUpdate({ target: appDeploymentLogs.deploymentId, set: { buildLog: sql`${appDeploymentLogs.buildLog} || excluded.build_log` } });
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
  let more = secrets ? newLogText(build, ended ? endedLog(output, secrets) : redact(uncut(output), secrets, true), ended) : NOT_SHOWN;
  if (!more) return;
  if (build.length + more.length > BUILD_LOG_MAX) more = more.slice(0, Math.max(0, BUILD_LOG_MAX - build.length)) + CUT;
  await appendLog(tx, deploymentId, more);
}

/** Keep the end of what the app itself printed, without `secrets` (null as above). It is the last thing in the log, and set once. */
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
