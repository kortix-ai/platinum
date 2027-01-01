// Explicit exceptions for importing a small set of S3 objects with no
// filesystem spelling. The same file survives renames, snapshots and forks
// of the volume. The original key, never its backing name, is the S3 identity.
import { createHash } from 'node:crypto';
import { keyCmp, type DirEntry, type ListItem, type ListPage, type ListQuery } from './s3Listing';

export const mappedName = (key: string) => '.pt-s3-' + createHash('sha256').update(key).digest('hex');
// Reserve this exact root shape for scoped callers and imports even before
// registration. A write admitted before the config change could finish later.
export const isBackingPath = (key: string) => /^\.pt-s3-[a-f0-9]{64}(?:\/|$)/.test(key);
export const MAX_MAPPED_KEYS = 16;

export function mappable(key: string): boolean {
  if (Buffer.byteLength(key) > 1024 || Buffer.from(key).toString() !== key || /[\x00-\x1f\x7f]/.test(key)) return false;
  const parts = key.split('/');
  const leaf = parts.pop()!;
  if (parts[0] === 'lost+found' || parts[0]?.startsWith('.pt-s3-')) return false;
  return (leaf === '' || Buffer.byteLength(leaf) > 255) && (leaf !== '' || parts.length > 0)
    && parts.every(s => s !== '' && s !== '.' && s !== '..' && Buffer.byteLength(s) <= 255);
}

/** Merge the small overlay into a filesystem page. Never advance beyond a
 * truncated walk's frontier. A common prefix may come from both sources. */
export async function mergeMappedKeys(
  keys: string[], page: ListPage, q: ListQuery, lookup: (name: string) => Promise<DirEntry | null>,
): Promise<ListPage> {
  if (!q.max) return page;
  const items = new Map<string, ListItem>(page.items.map(it => [it.key, it]));
  for (const key of keys) {
    if (!key.startsWith(q.prefix)) continue;
    const slash = q.delimiter ? key.indexOf('/', q.prefix.length) : -1;
    const listed = slash < 0 ? key : key.slice(0, slash + 1);
    if ((q.after && keyCmp(listed, q.after) <= 0) || items.has(listed)) continue;
    if (page.truncated && page.next !== undefined && keyCmp(listed, page.next) > 0) continue;
    const entry = await lookup(mappedName(key));
    if (entry?.type === 'file') items.set(listed, { key: listed, entry: slash < 0 ? entry : null });
  }
  const sorted = [...items.values()].sort((a, b) => keyCmp(a.key, b.key));
  if (sorted.length <= q.max) return { ...page, items: sorted };
  return { items: sorted.slice(0, q.max), truncated: true, next: sorted[q.max - 1]!.key };
}
