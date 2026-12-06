// The limits on exec replies over 16 MiB (execReplyBudget.ts, api/execLargeReply.ts),
// read once from the environment. No imports.

function positiveInt(raw: string | undefined, dflt: number): number {
  if (raw === undefined || raw.trim() === '') return dflt;
  const v = Math.floor(Number(raw));
  return Number.isSafeInteger(v) && v >= 1 ? v : dflt;
}

/**
 * Large replies one control-plane process streams at once, all orgs together.
 * A slow stream costs a few MiB of RSS while it runs (the fetch's read-ahead,
 * the response's, chunks not yet collected): 24 slow 64 MiB reads at once
 * measured +101..127 MiB with their clients in the same process
 * (api/exec-largeOutput.memory.test.ts). PT_EXEC_LARGE_STREAMS_MAX, default 24.
 */
export const EXEC_REPLY_MAX_STREAMS = positiveInt(process.env.PT_EXEC_LARGE_STREAMS_MAX, 24);
/** Large replies one org streams at once through one control-plane process. PT_EXEC_LARGE_STREAMS_PER_ORG, default 8. */
export const EXEC_REPLY_ORG_STREAMS = positiveInt(process.env.PT_EXEC_LARGE_STREAMS_PER_ORG, 8);
/** The slowest a client may read a large reply. PT_EXEC_LARGE_REPLY_MIN_BPS, default 1 MiB/s. */
export const EXEC_REPLY_MIN_BYTES_PER_S = positiveInt(process.env.PT_EXEC_LARGE_REPLY_MIN_BPS, 1024 * 1024);
/** ...measured over this window. PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS, default 30 s. */
export const EXEC_REPLY_RATE_WINDOW_MS = positiveInt(process.env.PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS, 30_000);
