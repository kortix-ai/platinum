// The repositories a GitHub connection can reach, for the picker: the first page at once, the rest as the list is
// scrolled or searched. The API searches, so a repository is found before its page is loaded.

import { useCallback, useEffect, useRef, useState } from 'react';
import { errText } from '@/lib/apps';
import { useApps } from './parts';

export type Repo = { full_name: string; private: boolean; default_branch?: string; clone_url?: string };
export const repoUrl = (r: Repo) => r.clone_url || `https://github.com/${r.full_name}`;
/** The same for every way a repository's address is written. */
export const repoKey = (url: string) => url.replace(/\.git$/, '').toLowerCase();

/** `more`: what is shown is not yet all there is for `q`, what is typed. */
type Shown = { of: string; q: string; rows: Repo[]; loaded: boolean; more: boolean; error?: string };
const TYPING_MS = 250;

/**
 * One request at a time, for what is typed now ('' is the plain list): typing, another connection and leaving the page
 * end it. Rows are only ever added at the end, so the highlighted one stays where it is; `picked` is the first when no
 * page has brought it yet. A failed page keeps the rows and is asked again when the list is next scrolled, typed in or opened.
 */
export function useRepos(connection: string, picked: string) {
  const { api } = useApps();
  const [shown, setShown] = useState<Shown | null>(null);
  const latest = useRef({ api, picked });
  latest.current = { api, picked };
  const list = useRef({ more: () => {}, search: (_: string) => {} });

  useEffect(() => {
    if (!connection) return;
    const rows = new Map<string, Repo>(), next = new Map<string, string | null>();   // where each search goes on; null: it is all here
    let q = '', listed: Repo[] = [], loaded = false, request: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    // All of a search is also all of any longer one that holds it, and all of the plain list is all there is.
    const all = () => [...next].some(([of, at]) => at === null && q.includes(of));
    const show = (error?: string) => setShown({ of: connection, q, rows: listed, loaded, more: !all(), error });
    const add = (found: Repo[]) => {
      const before = rows.size, pick = found.find((r) => repoKey(repoUrl(r)) === repoKey(latest.current.picked));
      if (pick && !rows.has(repoKey(repoUrl(pick)))) { const rest = [...rows]; rows.clear(); rows.set(repoKey(repoUrl(pick)), pick); rest.forEach(([k, r]) => rows.set(k, r)); }
      for (const r of found) rows.set(repoKey(repoUrl(r)), r);
      listed = [...rows.values()];
      return rows.size > before;
    };
    const more = async () => {
      if (request || timer || all()) return;
      const mine = request = new AbortController(), of = q;
      try {
        for (let added = false; !added && !all();) {
          const ask = new URLSearchParams({ ...(of && { q: of }), ...(next.get(of) && { cursor: next.get(of)! }) }).toString();
          const r = await latest.current.api.get(`/v1/apps/connections/${connection}/repos${ask && `?${ask}`}`, { quiet: true, signal: mine.signal });
          if (mine.signal.aborted) return;
          added = add(r?.repos ?? []);
          next.set(of, r?.next_cursor ?? null);
          loaded = true;
          show();
        }
        request = undefined;
      } catch (e) {
        if (mine.signal.aborted) return;
        request = undefined; loaded = true;
        show(errText(e));
      }
    };
    const stop = () => { clearTimeout(timer); timer = undefined; request?.abort(); request = undefined; };
    list.current = {
      more,
      search: (typed) => {
        const to = typed.trim().toLowerCase();
        if (to === q) return;
        stop();
        q = to;
        show();
        // The end of the list asks for the rest of the plain one; its first page has no list yet to ask for it.
        if (q || !next.has('')) timer = setTimeout(() => { timer = undefined; void more(); }, TYPING_MS);
      },
    };
    void more();
    return () => { stop(); list.current = { more: () => {}, search: () => {} }; };
  }, [connection]);

  return {
    ...(shown?.of === connection ? shown : { q: '', rows: [] as Repo[], loaded: false, more: true, error: undefined }),
    onEndReached: useCallback(() => { list.current.more(); }, []),
    search: useCallback((typed: string) => list.current.search(typed), []),
  };
}
