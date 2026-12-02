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
