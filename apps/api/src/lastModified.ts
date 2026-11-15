// Kept apart from s3.ts so suites that stub that module with a partial fake
// still load the modules that compare LastModified.

/**
 * Whether two readings of one object's LastModified, in epoch ms, name the
 * same write. A listing and a HEAD need not share a precision: some stores
 * list milliseconds and answer HEAD in whole seconds (an HTTP date has no
 * finer field), so an exact match fails for every object that was not written
 * on a whole second. Readings less than a second apart are the same write.
 *
 * Callers use this to see a claim (a dedup refresh or a re-upload) that landed
 * between a listing and a move. That stays sound at this precision because
 * they only ever ask it of objects listed as older than their trash window
 * (48 h at least): a claim stamps the time it is made, so it moves
 * LastModified by at least that window, never by under a second.
 */
export function sameLastModified(a: number, b: number): boolean {
  return Math.abs(a - b) < 1000;
}
