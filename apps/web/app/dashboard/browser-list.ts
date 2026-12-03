// The browsers table's paging and filter, kept free of React so they can be tested.
//
// GET /v1/browsers answers keyset pages of at most 100 rows: { rows, has_more, next_cursor,
// total }. The table asks for the newest `want` rows of a filter: as many pages as that takes,
// each from the last one's cursor, never past the last page, so a list longer than one page says
// how much it is not showing instead of stopping at the first page without a word. A cursor page
// never repeats or skips a row while browsers are being created, as an offset did.

export const PAGE_MAX = 100;
export const PAGE_STEP = 100;

/** The status filter's choices: the API's `status` values, live browsers first (its default). */
export const STATUS_FILTERS = [
  { value: 'active', label: 'Active' },
  { value: 'running', label: 'Running' },
  { value: 'paused', label: 'Paused' },
  { value: 'ended', label: 'Ended' },
  { value: 'all', label: 'All' },
] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number]['value'];

/** The list's path for a filter. The API counts ended browsers only when asked, and the footer
 *  needs the count, so a filter that reaches into them asks for it. */
export function listPath(filter: StatusFilter): string {
  const history = filter === 'ended' || filter === 'all';
  return `/v1/browsers?status=${filter}${history ? '&include=total' : ''}`;
}

export type Page<T> = { rows?: T[]; total?: number; has_more?: boolean; next_cursor?: string | null };
export type Loaded<T> = { rows: T[]; total: number; more: boolean };

/** Reads pages from `path` until `want` rows are in or the list ends. */
export async function fetchUpTo<T>(
  get: (url: string) => Promise<Page<T> | null | undefined>, path: string, want: number,
): Promise<Loaded<T>> {
  const rows: T[] = [];
  let total = 0;
  let more = true;
  let cursor: string | null = null;
  while (rows.length < want && more) {
    const limit = Math.min(PAGE_MAX, want - rows.length);
    const sep = path.includes('?') ? '&' : '?';
    const page = await get(`${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    const got = page?.rows ?? [];
    rows.push(...got);
    total = Math.max(page?.total ?? 0, rows.length);
    cursor = page?.next_cursor ?? null;
    // An empty page, or one with no cursor, ends it even if the server says there is more: a
    // list that shrank between two pages must not loop.
    more = !!page?.has_more && got.length > 0 && !!cursor;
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
