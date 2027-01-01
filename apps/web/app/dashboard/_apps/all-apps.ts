import type { App } from '@/lib/apps';

/** Every app of the organization, newest first: the API gives at most 200 at a time. */
export async function allApps(api: { get: (path: string, opts?: any) => Promise<any> }): Promise<App[]> {
  const all: App[] = [];
  for (let cursor = ''; ;) {
    const page = await api.get(`/v1/apps?limit=200${cursor && `&cursor=${encodeURIComponent(cursor)}`}`, { quiet: true });
    // An API from before the list had pages answers with the newest 200.
    if (Array.isArray(page)) return page;
    all.push(...(page?.apps ?? []));
    if (!page?.next_cursor) return all;
    cursor = page.next_cursor;
  }
}
