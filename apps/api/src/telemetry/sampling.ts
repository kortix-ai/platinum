// Which traces of a busy app are kept (pace.ts says how many), and how the usage table is told of the others. The answer
// is in a trace's id alone: every part of it, in any process and after any restart, gets the same one. And what is kept
// of 4 is kept of 2 as well, so a trace loses parts only where fewer are kept while it still comes in.

/** The strictest there is: one trace in so many. */
export const MOST = 128;

/** One in how many, at the most, this trace is still among: 1, 2, 4 … MOST. */
export const keptTo = (traceId: string): number => Math.min(MOST, 2 ** Math.clz32(Bun.hash.xxHash32(traceId)));

/** The usage table's `reason` for spans that were left out while one trace in `n` was kept. queries/traces.ts reads it. */
export const sampledOut = (n: number): string => `sampled_${n}`;
