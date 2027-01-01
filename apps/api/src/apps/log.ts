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
import { and, eq, sql } from 'drizzle-orm';
import { BUILD_LOG_CUT, BUILD_LOG_NOTE, BUILD_LOG_WINDOW } from '../buildRetry';
import { db } from '../db/client';
import { releaseSecrets } from './env';
import { overlap, redact, redactError } from './redact';
import { appDeploymentLogs } from './schema';

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Most of a build's output kept per release. */
export const BUILD_LOG_MAX = 256 * 1024;
/** Most of the release command's part kept, in bytes: the end of its output, which says why it failed. */
export const RELEASE_LOG_MAX = 64 * 1024;
/** The same of a health command that failed its release: some 2 KiB of output, beside the two below. */
export const HEALTH_LOG_MAX = 3 * 1024;
/** Most of a command, and of how it ended, shown in the log. */
const CMD_SHOWN_MAX = 500;
/** Most of the app's own log kept when its health check failed. */
export const APP_LOG_MAX = 32 * 1024;
const CUT = '\n… the rest of this log is not kept …\n';
/** Stands in a log where output may be missing before what follows, or be repeated in it. */
const GAP = '\n…\n';
/** Stands in a log for output that may hold a credential nobody can name any more. */
export const NOT_SHOWN = '[the output is not shown: a credential that may be in it could not be read]\n';

/** A line about a release as it may be stored: an error, a hint, what a check saw. Its health path or a VM's own words can hold a secret,
 *  and what Postgres refuses, which would undo the whole write: a NUL, and in jsonb the half of an emoji that a cut left. */
export function storable(said: string, d: Parameters<typeof releaseSecrets>[0]): string {
  const secrets = releaseSecrets(d);
  return secrets ? redact(said.replaceAll('\0', ''), secrets).toWellFormed() : NOT_SHOWN.trim();
}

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
 * An ended build's log without `secrets`. What the build printed and the line
 * added after it are taken one by one: a build that was stopped can end inside a
 * secret, and only at the end of a text is a part of one looked for. Only the last
 * such line was added; a build can print any number of the same kind.
 */
export function endedLog(window: string, secrets: string[]): string {
  const text = uncut(window);
  let note = text.length;
  for (const m of text.matchAll(BUILD_LOG_NOTE)) note = m.index;
  while (note > 0 && note < text.length && text[note - 1] === '\n') note--;
  return redact(text.slice(0, note), secrets) + redactError(text.slice(note), secrets);
}

/**
 * The same, to put in place of `window`: one that was cut still says so, and
 * after the mark comes the space that `uncut` looks for. So a release that is
 * closed again finds what it found, and adds nothing to its log.
 */
export const maskedLog = (window: string, secrets: string[]): string =>
  `${isCut(window) ? `${BUILD_LOG_CUT} ` : ''}${endedLog(window, secrets)}`;

/**
 * The headings of the summary a host sends when a build ends, in the order it
 * writes them, each once and before its phase, after an empty line when it is
 * not the first (host-agent templates.go). The stream has none of them.
 */
const HEADINGS = [/^---- git clone \(.*\) ----$/, /^---- nixpacks \(framework detect\) ----$/, /^---- railpack \(plan\) ----$/, /^---- railpack \(build\) ----$/, /^---- podman build ----$/, /^---- template-from-docker\.sh ----$/];
/** What the host says in the stream alone, about its own work on the Dockerfile. */
const STREAM_NOTES = /^\x1b\[36m▶\x1b\[0m (?:Expanded Dockerfile heredocs \(podman 4\.9 lacks native support\)|\d+ build variable\(s\) in the environment of \d+ RUN step\(s\))\n/gm;

/**
 * How much of a summary `have` covers from its beginning, or null. The two are
 * read together, a line at a time, and a heading is passed over only where one
 * can be and `have` goes on without it: what the stream had next to each other
 * had no line in between. A line like one that the build itself printed is
 * compared like any other, and one after the end of `have` is news like any other.
 */
function covered(have: string, summary: string): number | null {
  const kept = have.replace(STREAM_NOTES, '');
  let at = 0, next = 0;
  for (let h = 0; h < kept.length;) {
    const nl = kept.indexOf('\n', h), line = kept.slice(h, nl < 0 ? kept.length : nl + 1);
    const lead = at > 0 ? 1 : 0; // the empty line
    if (at === 0 || (summary[at - 1] === '\n' && summary[at] === '\n')) {
      const end = summary.indexOf('\n', at + lead);
      const found = end < 0 || !summary.startsWith('---- ', at + lead) ? -1 : HEADINGS.findIndex((r, i) => i >= next && r.test(summary.slice(at + lead, end)));
      if (found >= 0 && !kept.startsWith(summary.slice(at, end + 1), h)) { next = found + 1; at = end + 1; continue; }
    }
    if (!summary.startsWith(line, at)) return null;
    at += line.length;
    h += line.length;
  }
  return at;
}

/**
 * How much of the end of the log a summary that lost its beginning has to begin
 * with to be joined past a heading: 400 characters, some ten lines, more than one
 * step repeats of another. Shorter, and lines like "done" would do.
 */
const JOIN = 400;
/**
 * How much of a summary that lost its beginning is the end of `have`, or null.
 * All of it up to there is, but for the headings, and the last JOIN characters
 * of that are nowhere else in it. Without the first, a tail printed again later
 * would hide what came before it; without the second, one place is as good as
 * another.
 */
function joined(have: string, summary: string): number | null {
  const cuts: { from: number; to: number }[] = [];
  let next = 0;
  for (let p = summary.indexOf('\n---- '); p >= 0; p = summary.indexOf('\n---- ', p + 1)) {
    const end = summary.indexOf('\n', p + 1);
    if (end < 0) break;
    if (p > 0 && summary[p - 1] !== '\n') continue;
    const found = HEADINGS.findIndex((r, i) => i >= next && r.test(summary.slice(p + 1, end)));
    if (found >= 0) { cuts.push({ from: p, to: end + 1 }); next = found + 1; }
  }
  let plain = '', from = 0;
  for (const c of cuts) { plain += summary.slice(from, c.from); from = c.to; }
  plain += summary.slice(from);
  const kept = have.replace(STREAM_NOTES, '');
  const met = kept.endsWith(plain) ? plain.length : overlap(kept, plain);
  if (met < JOIN) return null;
  const tail = plain.slice(met - JOIN, met);
  if (plain.indexOf(tail) !== plain.lastIndexOf(tail)) return null;
  // Back to a place in the summary: past each heading that `met` is past.
  return cuts.reduce((at, c) => (c.from < at ? at + c.to - c.from : at), met);
}

/**
 * What to append to `have` so it also covers `next`: the output so far, its
 * newest tail when its beginning was `cut`, or the summary of an `ended` build.
 * Never lose, sometimes repeat: where the two are not seen to meet, all of
 * `next` follows, after a line that says so.
 *
 * The one thing it cannot tell is how often a text that repeats itself for
 * longer than the whole window was printed: the window looks the same each time.
 */
export function newLogText(have: string, next: string, ended = false, cut = false): string {
  if (!next || !have) return next;
  // What was kept, and what was kept since a gap: of a build that began again.
  const gap = have.lastIndexOf(GAP), kept = gap < 0 ? [have] : [have, have.slice(gap + GAP.length)];
  if (cut) {
    // The end of the output begins inside the log.
    const met = have.endsWith(next) ? next.length : overlap(have, next), at = ended ? joined(have, next) : null;
    if (at !== null && at > met) return next.slice(at);
    return met ? next.slice(met) : GAP + next;
  }
  for (const k of kept) if (k && next.startsWith(k)) return next.slice(k.length);
  // A failure's reason comes after the output less the space at its end.
  if (ended) for (const k of [...kept, ...kept.map((t) => t.trimEnd())]) {
    const at = k ? covered(k, next) : null;
    if (at !== null && (kept.includes(k) || next.startsWith('\n\n[build failed]', at))) return next.slice(at);
  }
  return GAP + next;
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
/** Whether a release's log has this text already. */
export async function logHas(tx: Tx, deploymentId: string, text: string): Promise<boolean> {
  return (await tx.select({ id: appDeploymentLogs.deploymentId }).from(appDeploymentLogs)
    .where(and(eq(appDeploymentLogs.deploymentId, deploymentId), sql`strpos(${appDeploymentLogs.buildLog}, ${text}) > 0`)).limit(1)).length > 0;
}

const isTail = (b: number) => (b & 0xc0) === 0x80; // inside a character
/** The first `max` bytes of a text as UTF-8, at a whole character. */
export function headBytes(text: string, max: number): string {
  const b = Buffer.from(text);
  let end = Math.min(max, b.length);
  while (end > 0 && end < b.length && isTail(b[end]!)) end--;
  return b.toString('utf8', 0, end);
}
/** The last `max` bytes of a text as UTF-8, at a whole character. */
export function tailBytes(text: string, max: number): string {
  const b = Buffer.from(text);
  let from = Math.max(0, b.length - max);
  while (from > 0 && from < b.length && isTail(b[from]!)) from++;
  return b.toString('utf8', from);
}

/** How a command of a release ended, as it is told: raw, with whatever secrets it printed. */
export type Ran = { cmd: string[]; stdout: string; stderr: string; how: string };
/**
 * The release command's part of the log: what ran, the end of what it printed,
 * how it ended. At most `max` bytes in all, on top of BUILD_LOG_MAX: the
 * build is over by then. `step`: whose command it is. `secrets` (null as below) are taken out first, of each
 * argument and each stream on its own: only the end of a whole one can be a cut
 * secret, and nothing said here may look like more of one.
 */
export function releaseLogText(ran: Ran, secrets: string[] | null, step: 'release' | 'health' = 'release', max = RELEASE_LOG_MAX): string {
  const clean = (text: string) => redact(text.replaceAll('\0', ''), secrets ?? []);
  const shown = secrets ? ran.cmd.map(clean).map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`)).join(' ') : NOT_SHOWN.trim();
  const how = secrets ? clean(ran.how) : NOT_SHOWN.trim();
  const head = `\n[${step}] $ ${headBytes(shown, CMD_SHOWN_MAX)}${Buffer.byteLength(shown) > CMD_SHOWN_MAX ? ' …' : ''}\n`;
  const foot = `[${step}] ${headBytes(how, CMD_SHOWN_MAX)}\n`;
  const lines = (text: string) => (text && !text.endsWith('\n') ? `${text}\n` : text);
  let body = secrets ? lines(clean(ran.stdout)) + lines(clean(ran.stderr)) : ran.stdout || ran.stderr ? NOT_SHOWN : '';
  const room = max - Buffer.byteLength(head + foot);
  if (Buffer.byteLength(body) > room) body = `…\n${tailBytes(body, room - Buffer.byteLength('…\n'))}`;
  return head + body + foot;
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
  let more = secrets ? newLogText(build, ended ? endedLog(output, secrets) : redact(uncut(output), secrets, true), ended, isCut(output)) : NOT_SHOWN;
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
