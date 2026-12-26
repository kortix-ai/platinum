'use client';

import { useEffect, useRef } from 'react';
import { problemOf, readSaved, type Problem } from '@/lib/appObserve';
import { useApps, useLive } from './parts';

/**
 * One read of saved data, asked for now and again after `every(data)` ms (null: no more), in its turn with the page's
 * others. Another `key` ends the read before it; the last answer stays meanwhile (`asking`) and goes only if the new
 * read fails. What failed is asked again as its problem says. With no `path` nothing is asked.
 */
export function useSaved<T>(key: string, path: (() => string) | null, read: (raw: any) => T, every: (data: T | undefined) => number | null) {
  const { api } = useApps();
  const last = useRef<T>(undefined), mine = useRef<AbortController>(null), failed = useRef<Problem>(null);
  const { data, error, reload } = useLive<T | undefined>(path ? key : '', async () => {
    if (!path) return undefined;
    const { signal } = (mine.current = new AbortController());
    try {
      const got = read(await readSaved(api, path(), signal));
      if (!signal.aborted) failed.current = null;
      return got;
    } catch (e) { if (!signal.aborted) failed.current = problemOf(e); throw e; }
  }, (d) => (!path ? null : failed.current ? failed.current.again : every(d)));
  useEffect(() => () => mine.current?.abort(), [key, !path]);
  if (data) last.current = data;
  return { data: data ?? (error ? undefined : last.current), asking: !data && !error, problem: error ? problemOf(error) : null, reload };
}
