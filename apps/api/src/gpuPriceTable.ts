// The dated GPU price tables of config.ts BILLING_POLICY, checked when they are read. Pure: config.ts imports it.

/** `from` is a full UTC instant, so that no control plane reads it in its own time zone. */
const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;

/**
 * The tables as they are, oldest first. Throws on a `from` that is not a UTC instant or not later than the one before:
 * leaving such a table out would charge at the wrong price and say nothing.
 */
export function checkedGpuPrices<T extends { from: string }>(tables: readonly T[]): readonly T[] {
  let last = -Infinity;
  for (const { from } of tables) {
    const ms = UTC.test(from) ? Date.parse(from) : NaN;
    // The second half: Date.parse may turn a day that does not exist into the next month.
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== from.slice(0, 19)) {
      throw new Error(`pricing.gpu_hour_micros: from ${JSON.stringify(from)} is not a UTC instant like 2026-01-31T00:00:00Z`);
    }
    if (ms <= last) throw new Error(`pricing.gpu_hour_micros: from ${from} is not later than the table before it`);
    last = ms;
  }
  return tables;
}
