// Object storage in memory, for tests of static sites: pages of 1000 keys as a
// bucket lists them, and a hook that runs inside each call.
import type postgres from 'postgres';
import { isDisposableTestDatabaseUrl } from '../test/integration';
import type { ByteRange, SiteStorage } from './siteStore';

export function memoryStorage() {
  const objects = new Map<string, Buffer>();
  const s = {
    objects,
    /** Keys read, and written, since the reset; and writes that have begun and not ended. */
    gets: [] as string[],
    puts: [] as string[],
    writing: 0,
    /** `read` may answer with bytes of its own, `get` with a stream. */
    during: {} as { read?: (key: string, range: ByteRange, signal?: AbortSignal) => Promise<Uint8Array | void>; get?: (key: string) => Promise<ReadableStream<Uint8Array> | void>; put?: (key: string, signal?: AbortSignal) => Promise<void>; list?: (prefix: string) => Promise<unknown>; delete?: (key: string) => Promise<void> },
    reset() { objects.clear(); s.gets = []; s.puts = []; s.during = {}; },
    async get(key: string) {
      s.gets.push(key);
      const own = await s.during.get?.(key);
      if (own) return own;
      const b = objects.get(key);
      return b ? new Blob([b]).stream() as ReadableStream<Uint8Array> : null;
    },
    async read(key: string, range: ByteRange, signal?: AbortSignal) {
      s.gets.push(key);
      const own = await s.during.read?.(key, range, signal);
      if (own) return own;
      const b = objects.get(key);
      return b ? new Uint8Array(b.subarray(range.start, range.end)) : null;
    },
    async put(key: string, bytes: Uint8Array, _type: string, signal?: AbortSignal) {
      s.puts.push(key); s.writing++;
      try { await s.during.put?.(key, signal); objects.set(key, Buffer.from(bytes)); } finally { s.writing--; }
    },
    async list(prefix: string, o: { folders?: boolean; after?: string } = {}) {
      await s.during.list?.(prefix);
      const under = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const slash = (k: string) => (o.folders ? k.indexOf('/', prefix.length) : -1);
      const all = [...new Set(under.map((k) => (slash(k) < 0 ? k : k.slice(0, slash(k) + 1))))].filter((k) => !o.after || k > o.after);
      const page = all.slice(0, 1000);
      return { keys: page.filter((k) => slash(k) < 0), folders: page.filter((k) => slash(k) >= 0), next: all.length > page.length ? page.at(-1) : undefined };
    },
    async delete(key: string) { await s.during.delete?.(key); objects.delete(key); },
  };
  return s satisfies SiteStorage & Record<string, unknown>;
}

/**
 * For tests that sweep, or give the installation another id: both reach every
 * site in the database, so only a throwaway one that has no sites will do.
 * Returns what puts the installation's id back as it was.
 */
export async function onlyWithoutSites(pg: postgres.Sql): Promise<() => Promise<void>> {
  if (!isDisposableTestDatabaseUrl(process.env.DATABASE_URL ?? '')) throw new Error('these tests sweep static sites: refusing a database that is not plainly a throwaway one');
  const [sites] = await pg`SELECT count(*)::int AS n FROM app_sites`;
  if (sites!.n) throw new Error(`these tests sweep static sites: refusing a database that has ${sites!.n}`);
  const HOME = 'static_sites.installation', was = await pg`SELECT key, value, updated_by FROM region_state WHERE key = ${HOME}`;
  return async () => {
    await pg`DELETE FROM region_state WHERE key = ${HOME}`;
    if (was[0]) await pg`INSERT INTO region_state ${pg(was)}`;
  };
}
