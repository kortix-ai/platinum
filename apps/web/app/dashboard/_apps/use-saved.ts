'use client';

import { useEffect, useRef } from 'react';
import { nextIn, problemOf, readSaved, type Problem } from '@/lib/appObserve';
import { useApps, useLive } from './parts';

/**
 * One read of saved data, asked for now and again after `every(data)` ms (null: no more), in its turn with the page's
 * others. Another `key` ends the read before it and its answer goes: it is of another question. A new read of the same
 * one leaves the answer there, with the `problem` beside it when it fails. What failed is asked again as its problem says,
 * ever more rarely until it can be read.
 */
export function useSaved<T>(key: string, path: () => string, read: (raw: any) => T, every: (data: T | undefined) => number | null) {
  const { api } = useApps();
  const mine = useRef<AbortController>(null), failed = useRef<Problem>(null), failures = useRef(0);
  const { data, error, reload } = useLive<T>(key, async () => {
    const { signal } = (mine.current = new AbortController());
    try {
      const got = read(await readSaved(api, path(), signal));
      if (!signal.aborted) { failed.current = null; failures.current = 0; }
      return got;
    } catch (e) { if (!signal.aborted) { failed.current = problemOf(e); failures.current++; } throw e; }
  }, (d) => (failed.current ? nextIn(failed.current, failures.current) : every(d)));
  useEffect(() => () => mine.current?.abort(), [key]);
  return { data, asking: !data && !error, problem: error ? problemOf(error) : null, reload };
}
