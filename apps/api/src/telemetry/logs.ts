// The log reader (logReader.ts) as a part of the telemetry process (process.ts):
// its clock, its place on disk, and the call by which the control plane tells it
// what to read (apps/logFeed.ts).
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { readPiece, readSmall } from './guestFile';
import { FEED_BYTES, LAST_BYTES } from './limits';
import { type FeedVm, LogReader, type Note, type Page, type Secrets } from './logReader';
import { progressOf, writeProgress } from './logStore';
import type { Telemetry } from './process';
import type { LogRow } from './rows';

/** What the control plane sends every few seconds, and what it is answered. A field that is not known is left alone: the two can be of two releases. */
export type LogFeed = { vms: FeedVm[]; secrets?: Secrets; page?: Page };
export type LogFeedAnswer = { need: string[] };
export const LOG_FEED = 'log-feed';
/** Sent as a VM is about to go for good, and answered once its last lines are read, or cannot be. */
export type LastLines = { vm: FeedVm; secrets: string[] | null; runs: boolean };
export const LAST_LINES = 'last-lines';

/** Every tick starts as many reads as there may be at once (READS_ALL), so this is also how many VMs are looked at in a
 *  second: 640. At four ticks a second 200 calm VMs took every place, and an app that printed a lot had none. */
const TICK_MS = 50, SAVE_MS = 5_000;
/** A stop waits this long for lines that are being read, and then for the store. The process has 8 s after it (STOP_MS), and the unit 15 for all. */
const STOP_READS_MS = 2_000, STOP_STORE_MS = 1_000;

/** Call it before the process listens: batches from before a restart are told to it as well. `taken` is given every line once it is safe here. */
export function startLogs(t: Pick<Telemetry, 'ship' | 'hurry' | 'leftOut' | 'onStored' | 'route' | 'reserve' | 'dayLeft' | 'stateDir'>, taken?: (rows: readonly LogRow[]) => void): { stop(): Promise<void>; status(): ReturnType<LogReader['status']> } {
  const file = join(t.stateDir, 'log-reader.json');
  let saved: string | null = null;
  // Not there on a first start. Without it the store is asked where to go on.
  try { saved = readFileSync(file, 'utf8'); } catch {}
  const reader = new LogReader({
    piece: readPiece, small: readSmall, progress: progressOf, tell: writeProgress, now: Date.now, sleep: Bun.sleep,
    // What the day has no room for is the end of them.
    ship: async (rows, note, since) => { const n = await t.ship('logs', rows, note, since); taken?.(n < rows.length ? rows.slice(0, n) : rows); return n; },
    hurry: () => t.hurry('logs'),
    leftOut: (org, app, reason, rows, bytes) => t.leftOut('logs', org, app, reason, rows, bytes),
    reserve: (bytes) => t.reserve(bytes),
    left: (org, app) => t.dayLeft('logs', org, app),
  }, saved);
  t.onStored('logs', (note) => { if (note) reader.confirmed(note as Note); });
  const said = <T>(bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as T;
  t.route(LOG_FEED, FEED_BYTES, ({ bytes }): LogFeedAnswer => { const f = said<LogFeed>(bytes); return { need: reader.feed(f.vms, f.secrets, f.page) }; });
  t.route(LAST_LINES, LAST_BYTES, async ({ bytes }) => { const l = said<LastLines>(bytes); return { read: await reader.last(l.vm, l.secrets, l.runs) }; });

  const save = () => {
    const text = reader.state();
    if (text === null) return;
    const fd = openSync(`${file}.tmp`, 'w', 0o600);
    try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(`${file}.tmp`, file);
  };
  let failed = '';
  // A full disk costs reading lines twice after a restart, and nothing now.
  const keep = () => { try { save(); failed = ''; } catch (e: any) { if (failed !== e?.code) console.warn(`[telemetry] the log reader's place cannot be written: ${failed = e?.code ?? 'error'}`); } };
  const settle = async (all = false) => { await reader.settle(all); keep(); };
  const ticks = setInterval(() => reader.tick(), TICK_MS), saves = setInterval(() => void settle(), SAVE_MS);
  return {
    /** Before the process itself stops. What is under way is waited for, or it would be read twice. */
    stop: async () => {
      clearInterval(ticks); clearInterval(saves);
      for (const end = Date.now() + STOP_READS_MS; reader.busy && Date.now() < end;) await Bun.sleep(50);
      keep();
      await Promise.race([settle(true), Bun.sleep(STOP_STORE_MS)]);
    },
    status: () => reader.status(),
  };
}
