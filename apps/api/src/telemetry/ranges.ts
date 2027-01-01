// Which bytes of a file are dealt with, as ranges [from, to): what is read out
// of order, by two readers, or again after a restart, adds up to the same.

export type Range = [from: number, to: number];

/** What was read and never confirmed, as of a batch that was lost, leaves a gap for good. The list is written to the disk every few seconds, so it has an end. */
const RANGES = 20;

/** `have` and `more` as one sorted list, with ranges that touch made one: the first of them, as only those say how far everything is dealt with. */
export function joined(have: readonly Range[], more: readonly Range[]): Range[] {
  const out: Range[] = [];
  for (const [from, to] of [...have, ...more].filter((r) => r[1] > r[0]).sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to); else out.push([from, to]);
  }
  return out.slice(0, RANGES);
}

/**
 * Up to where every byte from the first on is dealt with. Never the highest end
 * there is: before that something can be missing, which nobody would read again.
 */
export const doneTo = (ranges: readonly Range[]): number => (ranges[0]?.[0] === 0 ? ranges[0][1] : 0);
