// A volume's files as S3 keys, in S3's order, from directory listings.
//
// S3 lists keys sorted by their UTF-8 bytes, and clients depend on it: a sync
// walks the bucket listing and the local tree side by side and copies or
// deletes on every mismatch. A volume lists one directory at a time, its
// children in name order. The two orders differ only at a folder: its keys
// (`a/…`) sort after a sibling that extends its name with a byte below '/'
// (`a.txt`, `a-2`), though the folder's name sorts first. So a folder seen in
// a listing is held until the listing passes its key, then walked (or, with a
// delimiter, answered as a common prefix).
//
// A page resumes after the last key it gave: no state but that key. A
// resume needs the folders whose keys follow the key though their names come
// before it; those are the key's own prefixes that end before a byte below
// '/', at most a few per level, and each is asked about directly.
//
// A page reads at most LIST_CALLS_MAX folder listings: a folder holding no
// file costs a listing and yields nothing, so a tree of a million empty
// folders was a million listings (database queries) for one request. Past
// the cap a page ends, truncated, wherever the walk is (a position, not
// necessarily a key: the next page resumes after it like after any key), but
// only once the walk has moved past where the page started, so every page
// makes progress.
//
// Folders are not keys here: a folder appears only through the files under it
// (and, with a delimiter, as a common prefix). Symlinks and other non-files are
// left out.

export type DirEntry = { name: string; type: string; size: number; mtime: number };

/** How the walk reads a volume. `dir` is "" (the root) or a path ending in "/". */
export type Lister = {
  list(dir: string, after: string | undefined, limit: number): Promise<{ entries: DirEntry[]; more: boolean }>;
  /** Is `path` (no trailing "/") a folder? */
  isDir(path: string): Promise<boolean>;
  /** The folders the walk will list next, before any it named earlier (readAhead). */
  ahead?(dirs: string[]): void;
};

export type ListItem = { key: string; entry: DirEntry } | { key: string; entry: null };

export type ListQuery = {
  prefix: string;
  /** Group by "/" (the only delimiter served). */
  delimiter: boolean;
  /** Keys strictly after this one (a continuation, StartAfter or Marker). */
  after?: string;
  max: number;
  /** Folder listings this page may read (LIST_CALLS_MAX). */
  calls?: number;
};

/** A page, and when truncated, where the next one starts (keys after it). */
export type ListPage = { items: ListItem[]; truncated: boolean; next?: string };

const PAGE = 1000;
const SLASH = 0x2f;
/** The longest name a folder can have, in UTF-8 bytes. */
const NAME_MAX = 255;
export const LIST_CALLS_MAX = 1000;

/** Folder listings read ahead at once, and kept unread a folder of the walk. */
export const LIST_AHEAD = 8;
/** Listings read ahead and not yet asked for, at most, whatever the depth. */
const LIST_AHEAD_HELD_MAX = 64;

/**
 * `l`, reading folders ahead of the walk. A recursive listing lists one folder
 * after another, so a tree of small folders waits one round trip a folder;
 * here up to LIST_AHEAD of the folders the walk comes to next are listed
 * beside the one it waits for, the nearest first. Which folders are listed,
 * and the order they are given in, stay the walk's: a listing read ahead is
 * an answer kept until it is asked for. How far it reads ahead starts at one
 * and doubles as folders are taken, so a page that ends early (max-keys=1)
 * has read little for nothing. `l` must read one state: the first listing,
 * which pins it (a commit or stamp), is never read ahead.
 */
export function readAhead(l: Lister, width = LIST_AHEAD): Lister {
  type Page = ReturnType<Lister['list']>;
  // One group of folders to come per listing the walk took them from, the nearest first.
  let groups: Array<{ dirs: string[]; kept: number }> = [];
  const held = new Map<string, { page: Page; group: { kept: number } }>();
  let window = 0, inFlight = 0;
  const fill = () => {
    for (const g of groups) {
      while (g.dirs.length && g.kept < window && inFlight < width && held.size < LIST_AHEAD_HELD_MAX) {
        const dir = g.dirs.shift()!;
        g.kept++; inFlight++;
        const page = l.list(dir, undefined, PAGE);
        held.set(dir, { page, group: g });
        page.catch(() => {}).finally(() => { inFlight--; fill(); }); // a failure is thrown where the walk asks for it
      }
    }
  };
  return {
    ...l,
    list(dir, after, limit) {
      if (after !== undefined || limit !== PAGE) return l.list(dir, after, limit);
      const h = held.get(dir);
      if (h) { held.delete(dir); h.group.kept--; }
      else for (const g of groups) { const i = g.dirs.indexOf(dir); if (i >= 0) { g.dirs.splice(i, 1); break; } }
      groups = groups.filter((g) => g.dirs.length || g.kept);
      const page = h ? h.page : l.list(dir, after, limit);
      window = Math.min(width, Math.max(1, window * 2));
      fill();
      return page;
    },
    ahead(dirs) { groups.unshift({ dirs, kept: 0 }); fill(); },
  };
}

/** S3's order: the UTF-8 bytes. JS string order is UTF-16 units, which differs past U+D7FF. */
export function keyCmp(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

type Level = { pre: string; after: string | undefined; held: string[]; buf: DirEntry[]; done: boolean; tail: string; floor?: string };
/** The listings a page has left, and where its walk stopped when they ran out. */
type Budget = { left: number; stop?: string };

const level = (pre: string, tail = '', after?: string): Level => ({ pre, after: after || undefined, held: [], buf: [], done: false, tail });
const keyOf = (e: DirEntry) => (e.type === 'dir' ? `${e.name}/` : e.name);

/**
 * One page: up to `max` keys and common prefixes, in order, and whether more
 * follow (read ahead by one, so a full last page is never followed by an empty one).
 */
export async function listKeys(l: Lister, q: ListQuery): Promise<ListPage> {
  const items: ListItem[] = [];
  if (q.max <= 0) return { items, truncated: false };
  const budget: Budget = { left: Math.max(1, q.calls ?? LIST_CALLS_MAX) };
  const it = walk(l, q, budget);
  for (;;) {
    const r = await it.next();
    if (r.done) {
      if (budget.stop === undefined) return { items, truncated: false };
      const last = items.length ? items[items.length - 1]!.key : q.after;
      return { items, truncated: true, next: last !== undefined && keyCmp(last, budget.stop) > 0 ? last : budget.stop };
    }
    if (items.length === q.max) { await it.return(undefined); return { items, truncated: true, next: items[items.length - 1]!.key }; }
    items.push(r.value);
  }
}

async function* walk(l: Lister, q: ListQuery, budget: Budget): AsyncGenerator<ListItem> {
  const cut = q.prefix.lastIndexOf('/') + 1;
  const dir = q.prefix.slice(0, cut);
  const tail = q.prefix.slice(cut);
  const stack: Level[] = [];
  let resume = q.after;
  // Names before the tail cannot match it: start just short of it.
  let start = tail.slice(0, -1);
  if (resume !== undefined && !resume.startsWith(q.prefix)) {
    if (keyCmp(resume, q.prefix) > 0) return;   // past every key under the prefix
    // Before them all; a resume at a name of this folder before the tail (a
    // page that stopped while passing them) starts after it.
    const rest = resume.startsWith(dir) ? resume.slice(dir.length) : '';
    if (!rest.includes('/') && keyCmp(rest, start) > 0) start = rest;
    resume = undefined;
  }
  if (resume === undefined) {
    stack.push(level(dir, tail, start));
  } else {
    await reopen(l, dir, resume.slice(dir.length), tail, q.delimiter, stack);
  }
  let moved = false;
  while (stack.length) {
    const L = stack[stack.length - 1]!;
    if (!L.buf.length && !L.done) {
      if (budget.left <= 0) {
        // Everything before this level's position is given or passed, and
        // everything still to come is after it.
        const at = L.pre + (L.after ?? '');
        if (moved || q.after === undefined || keyCmp(at, q.after) > 0) { budget.stop = at; return; }
      }
      budget.left--;
      const r = await l.list(L.pre, L.after, PAGE);
      L.buf = r.entries;
      if (!r.more || !r.entries.length) L.done = true;
      if (l.ahead && !q.delimiter) {
        const dirs = r.entries.filter((e) => e.type === 'dir' && e.name.startsWith(L.tail) && (L.floor === undefined || keyCmp(keyOf(e), L.floor) > 0));
        if (dirs.length) l.ahead(dirs.map((e) => `${L.pre}${e.name}/`));
      }
    }
    let c: DirEntry | undefined = L.buf[0];
    if (c && L.tail && !c.name.startsWith(L.tail)) {
      if (keyCmp(c.name, L.tail) > 0) { L.buf = []; L.done = true; c = undefined; }
      else { L.buf.shift(); L.after = c.name; continue; }
    }
    // A resumed level: names after the resume point's own name whose keys
    // still sort before it (`a.txt` after resuming at `a/b`).
    if (c && L.floor !== undefined && keyCmp(keyOf(c), L.floor) <= 0) { L.buf.shift(); L.after = c.name; continue; }
    const h = L.held[L.held.length - 1];
    if (h !== undefined && (!c || keyCmp(keyOf(c), `${h}/`) > 0)) {
      L.held.pop();
      if (q.delimiter) { moved = true; yield { key: `${L.pre}${h}/`, entry: null }; }
      else stack.push(level(`${L.pre}${h}/`));
      continue;
    }
    if (!c) { stack.pop(); continue; }
    L.buf.shift();
    L.after = c.name;
    if (c.type === 'dir') L.held.push(c.name);
    else if (c.type === 'file') { moved = true; yield { key: L.pre + c.name, entry: c }; }
  }
}

/**
 * The levels a walk resumes in after `rel` (a key relative to `pre`): this
 * folder's listing from just after rel's first name, the folders held from
 * before it, and the partly walked folder rel goes on into.
 */
async function reopen(l: Lister, pre: string, rel: string, tail: string, delimiter: boolean, stack: Level[]): Promise<void> {
  const slash = rel.indexOf('/');
  const s = slash < 0 ? rel : rel.slice(0, slash);
  const L = level(pre, tail, s);
  L.floor = rel;
  if (s) {
    // Folders named by a prefix of s that ends before a byte below '/': their
    // keys come after rel. And with no '/' in rel, a folder named rel itself.
    // No folder's name is longer than NAME_MAX: a longer prefix is never asked about.
    const cands: string[] = [];
    for (let i = 1; i < s.length && Buffer.byteLength(s.slice(0, i)) <= NAME_MAX; i++) if (s.charCodeAt(i) < SLASH) cands.push(s.slice(0, i));
    if (slash < 0 && Buffer.byteLength(s) <= NAME_MAX) cands.push(s);
    for (const name of cands) {
      if (name.startsWith(tail) && await l.isDir(pre + name)) L.held.push(name);
    }
  }
  stack.push(L);
  if (slash >= 0 && s && !delimiter && s.startsWith(tail) && await l.isDir(pre + s)) {
    await reopen(l, `${pre}${s}/`, rel.slice(slash + 1), '', delimiter, stack);
  }
}
