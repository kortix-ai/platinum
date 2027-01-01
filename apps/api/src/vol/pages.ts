// Fan-outs read their receivers a page at a time, in id order, until the
// read runs out. A bare LIMIT stopped at the first page: every receiver past
// it was never sent its command by that call, and with no ORDER BY the page
// was the same receivers each time.

/** Receivers read per statement by a fan-out: a page, never the whole answer. */
export const FAN_OUT_PAGE = 500;

/**
 * Every row of a keyset read, page by page, each page handed to `on` before
 * the next is read. `read(after)` returns at most FAN_OUT_PAGE rows with
 * id > after, ordered by id ('' starts at the first). Returns the rows read.
 */
export async function eachPage<R extends { id: string }>(read: (after: string) => Promise<R[]>, on: (rows: R[]) => Promise<void>): Promise<number> {
  let after = '';
  let n = 0;
  for (;;) {
    const rows = await read(after);
    if (rows.length) await on(rows);
    n += rows.length;
    if (rows.length < FAN_OUT_PAGE) return n;
    after = rows[rows.length - 1].id;
  }
}
