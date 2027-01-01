// The browsers table's paging, kept free of React so it can be tested.
//
// GET /v1/browsers answers one page of at most 200 rows with { rows, total, has_more }.
// The table asks for the newest `want` rows: as many pages as that takes, never past the
// last one, so a list longer than one page says how much it is not showing instead of
// stopping at the first page without a word.

export const PAGE_MAX = 200;
export const PAGE_STEP = 100;

export type Page<T> = { rows?: T[]; total?: number; has_more?: boolean };
export type Loaded<T> = { rows: T[]; total: number; more: boolean };

/** Reads pages from `path` until `want` rows are in or the list ends. */
export async function fetchUpTo<T>(
  get: (url: string) => Promise<Page<T> | null | undefined>, path: string, want: number,
): Promise<Loaded<T>> {
  const rows: T[] = [];
  let total = 0;
  let more = true;
  while (rows.length < want && more) {
    const limit = Math.min(PAGE_MAX, want - rows.length);
    const sep = path.includes('?') ? '&' : '?';
    const page = await get(`${path}${sep}limit=${limit}&offset=${rows.length}`);
    const got = page?.rows ?? [];
    rows.push(...got);
    total = Math.max(page?.total ?? 0, rows.length);
    // An empty page ends it even if the server says there is more: a list that shrank
    // between two pages must not loop.
    more = !!page?.has_more && got.length > 0;
  }
  return { rows, total, more };
}

/** The footer under a list that does not show everything; '' when it does. */
export function moreLabel(shown: number, total: number): string {
  if (shown >= total) return '';
  return `Showing ${shown} of ${total}`;
}

/** How many more rows the next step asks for. */
export const nextStep = (shown: number, total: number): number => Math.max(0, Math.min(PAGE_STEP, total - shown));

/** A browser's start as the dashboard shows it: tenths of a second ("1.3 s"), or an em dash while it
 *  has none (still starting, or never ready). From the API's started_in_ms. */
export function startLabel(ms: number | null | undefined): string {
  return typeof ms === 'number' && ms >= 0 ? `${(ms / 1000).toFixed(1)} s` : '—';
}

/** The median start of the browsers that have one, and how many that is; null when none has. */
export function medianStart(rows: Array<{ started_in_ms?: number | null }>): { ms: number; n: number } | null {
  const v = rows.map((r) => r.started_in_ms).filter((x): x is number => typeof x === 'number' && x >= 0).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = v.length >> 1;
  return { ms: v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2), n: v.length };
}
