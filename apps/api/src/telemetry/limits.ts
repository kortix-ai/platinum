// Every number that bounds telemetry, in one place. None of them is a setting: raise one here, with the measurement.
//
// A row's bytes are its JSON as it is sent, not only its text.
import type { Kind } from './rows';

export const KiB = 1024, MiB = 1024 * KiB, GiB = 1024 * MiB;

/** What waits on a box's disk is kept in three lanes, so a flood of one signal cannot push out another. */
export type Lane = 'logs' | 'spans' | 'metrics';
export const LANE: Record<Kind, Lane> = { logs: 'logs', spans: 'spans', requests: 'metrics', samples: 'metrics', usage: 'metrics' };

/**
 * The spool of one box: 2 GiB, gzipped. A lane that is full refuses new rows, so whoever reads a log can wait and read
 * on from there later; or drops its oldest, for counters nobody can read a second time.
 */
export const SPOOL: Record<Lane, { bytes: number; files: number; full: 'refuse' | 'drop_oldest' }> = {
  logs: { bytes: 1.25 * GiB, files: 20_000, full: 'refuse' },
  spans: { bytes: 0.25 * GiB, files: 20_000, full: 'refuse' },
  metrics: { bytes: 0.5 * GiB, files: 20_000, full: 'drop_oldest' },
};
/** The most of a lane that refuses which one org may hold, and one batch. */
export const ORG_SHARE = 0.25;
/** With less than this free on the disk, looked at before each batch, no lane grows past what it holds, or past
 *  LOW_DISK_LANE if it holds less: so the spool takes at most three times that of the last 5 GiB. */
export const MIN_FREE_BYTES = 5 * GiB, LOW_DISK_LANE = 32 * MiB;

/** What the process holds in memory for its callers: bodies being read, rows and notes waiting to be written. Beside it
 *  one call's rows are being written out and one batch is being packed, SHIP_BYTES each and their copies. */
export const MEMORY_BYTES = 64 * MiB;
/** A batch is written once it holds this much, or after LINGER_MS: LINGER_DOWN times that while the store takes nothing,
 *  so that a day without it is fewer files than a lane may hold. */
export const BATCH_BYTES = 8 * MiB, LINGER_MS = 1_000, LINGER_DOWN = 5;
/** A batch somebody waits for is written this soon: at most 20 a second. Once its lane holds half its files, only this
 *  share of them more, 1,000 for logs, and the next ones wait like any other until it holds less than half again. A day
 *  without the store is 17,280 files at LINGER_DOWN, so it fits beside those 1,000. */
export const HURRY_MS = 50, HURRY_SHARE = 1 / 20;
/** The most one ship() takes: twice a batch, so a reader's full batch of short lines fits with what is around them. */
export const SHIP_BYTES = 16 * MiB, SHIP_ROWS = 50_000;
/** What a caller may attach to a batch. */
export const NOTE_BYTES = 16 * KiB;

/** What one app and one org may store in a UTC day, in a region: whatever restarts, and however many control planes hand
 *  it over. A box hears what the others took within ten minutes, so two boxes can go over it by as much as that long. While
 *  the store does not say what was used, each of two boxes goes by its own count, so together they can store twice this
 *  in a day: of logs 4 GiB an app and 12 GiB an org. */
export type Allowance = { rows: number; bytes: number };
export const DAY: Record<Kind, { app: Allowance; org: Allowance }> = {
  // The log reader keeps inside this by itself, and thins an app's lines out as it comes near (TRICKLE_MS).
  logs: { app: { rows: 20_000_000, bytes: 2 * GiB }, org: { rows: 60_000_000, bytes: 6 * GiB } },
  spans: { app: { rows: 1_000_000, bytes: 256 * MiB }, org: { rows: 4_000_000, bytes: 1 * GiB } },
  requests: { app: { rows: 3_000_000, bytes: 1.5 * GiB }, org: { rows: 15_000_000, bytes: 6 * GiB } },
  samples: { app: { rows: 200_000, bytes: 100 * MiB }, org: { rows: 1_000_000, bytes: 500 * MiB } },
  // Rows a control plane hands over: which visits of a minute were not counted, one row every 15 s for an app, reason and
  // control plane. Past this the process adds them up, a row for each minute. Its own rows are bounded by TELL_MS.
  usage: { app: { rows: 50_000, bytes: 20 * MiB }, org: { rows: 250_000, bytes: 100 * MiB } },
};
/** Apps one box keeps a day's account for. Past it a new app's rows are left out. */
export const APPS_A_DAY = 20_000;

/** What one control-plane process holds before the telemetry process has it: 8 MiB of JSON as it is sent. */
export const OFFER: Record<Kind, number> = { requests: 3 * MiB, spans: 2 * MiB, samples: 1 * MiB, logs: 1 * MiB, usage: 1 * MiB };

/** How often the process tells the usage table what was left out, and in every fifth round the rest (rows.ts
 *  NOT_MISSING): one row an app, signal and reason each time. So an app has at most 288 rows a day, box and signal for
 *  what was stored. */
export const TELL_MS = 60_000, TELL_STORED_EVERY = 5;
/** A stop is over after this, whatever hangs. With what comes after it, it is inside the unit's TimeoutStopSec. */
export const STOP_MS = 8_000;
/** How often it says how far the store is, and how long a control plane goes by one answer to that. */
export const MARK_MS = 15_000, MARK_KEPT_MS = 5_000;

// ── the log reader (logReader.ts) ──
/** Most of one line kept, and what a line counts as beside its text: its row says where, when and whose it is. */
export const LINE_MAX = 16 * KiB, LINE_COST = 320;
/** The most and the least one read of a log takes. A line longer than the most is taken in parts. */
export const READ_MAX = MiB, READ_MIN = 4 * LINE_MAX;
/** Reads at once, and lines a second as they count: of one org, and of all of them on one box. */
export const READS_ORG = 4, READS_ALL = 32, RATE_ORG = MiB, RATE_ALL = 4 * MiB;
/**
 * An app whose day's allowance (DAY) is used up but for this much of every ten minutes that are left keeps that: the
 * last lines of each ten minutes, until midnight UTC. So it never goes over the allowance, and whoever looks later
 * still finds new lines.
 */
export const TRICKLE_MS = 10 * 60_000, TRICKLE_APP = MiB, TRICKLE_ORG = 3 * MiB;
/**
 * Of a log nobody has read: the end that is kept. Further behind than BEHIND, reading goes on at its last BEHIND_KEEP;
 * what came after the end it kept counts there as its lines do (LINE_COST), so BEHIND is time to read, not bytes.
 */
export const FIRST = 4 * MiB, BEHIND = 32 * MiB, BEHIND_KEEP = MiB;
/** The end of a log that is read before its VM goes, and how long that may take. Whoever waits for it waits no longer. */
export const LAST = 8 * MiB, LAST_MS = 3_000;
/** Most of the list of VMs that a control plane sends, with the secrets of the releases that are new to it. */
export const FEED_BYTES = 8 * MiB;
/** Most of what says that one VM is about to go, with its release's secrets. */
export const LAST_BYTES = 4 * MiB;

// ── logs that go to a place of the owner's (exportQueue.ts) ──
/** What waits for one target: this much gzipped, in so many files, for so long. Then the oldest goes. */
export const EXPORT_TARGET = { bytes: 64 * MiB, files: 2_000, ms: 24 * 3600_000 };
/** What waits for all targets of a box. Then the target with the most gives way. Under MIN_FREE_BYTES it grows no further than LOW_DISK_LANE. */
export const EXPORT_BOX = GiB;
/** Lines that are not on the disk yet, of all targets. */
export const EXPORT_MEMORY = 16 * MiB;
/** The most of one body before gzip: some services refuse one over 1 MB. */
export const EXPORT_BODY = 900_000;
/** How long lines are gathered for a body, and for how long a file that nobody has taken yet is added to: a target that is down gets a few large ones. */
export const EXPORT_LINGER_MS = 1_000, EXPORT_JOIN_MS = 10 * 60_000;
/** Requests at once, one for a target at most, and of them those to targets that took over EXPORT_SLOW_MS last time. */
export const EXPORT_AT_ONCE = 16, EXPORT_SLOW_AT_ONCE = 8, EXPORT_SLOW_MS = 2_000;
/** For one request: the name lookup, the body and the answer, of which no more is read than EXPORT_REPLY. */
export const EXPORT_REQUEST_MS = 10_000, EXPORT_REPLY = 4 * KiB;
/** The first and the longest wait before lines go again. */
export const EXPORT_RETRY_MS = 5_000, EXPORT_RETRY_MAX_MS = 5 * 60_000;
/** A target that took nothing for this long is not tried any more, until its owner changes it. */
export const EXPORT_OFF_MS = 3 * 24 * 3600_000;
/** Most of the list of targets a control plane sends every few seconds, and how long the process goes by one. */
export const EXPORT_LIST_BYTES = 8 * MiB, EXPORT_LIST_MS = 60_000;
