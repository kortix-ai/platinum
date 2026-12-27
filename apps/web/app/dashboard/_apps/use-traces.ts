'use client';

// How the trace pages read: a set number of times, further apart each time, and then only when someone asks.

import { useEffect, useRef, useState } from 'react';
import { problemOf, readSaved, type Problem } from '@/lib/appObserve';
import { ARRIVING, tracePage, tracesFiltered, tracesPath, withMoreTraces, type TracePage, type TracesQuery } from '@/lib/appTraces';
import { errText } from '@/lib/apps';
import { useApps } from './parts';

const TRIES = 5;
/** The wait before try `n` + 1: twice the last one, a minute at most, and never the same for two pages. Not less than the API named. */
const backOff = (n: number, named: number) => Math.max(named, Math.min(60_000, named * 2 ** (n - 1))) * (1 + Math.random() / 2);

export const pause = (ms: number, signal: AbortSignal) => new Promise<void>((go, no) => {
  const t = setTimeout(go, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); no(signal.reason); }, { once: true });
});

/** One read, in its turn. An API that is busy or down is asked again, TRIES times in all; `onWait` hears why. */
export async function readPatiently(api: any, path: string, signal: AbortSignal, onWait?: (p: Problem, n: number) => void): Promise<any> {
  for (let n = 1; ; n++) {
    while (document.hidden) await pause(1000, signal);
    try { return await readSaved(api, path, signal); } catch (e) {
      const p = problemOf(e);
      if (signal.aborted || n >= TRIES || (p.kind !== 'busy' && p.kind !== 'down')) throw e;
      onWait?.(p, n);
      await pause(backOff(n, p.again!), signal);
    }
  }
}
/** What to say once nobody asks again. */
export const gaveUp = (p: Problem): string => p.says.replace(/ Trying again…$/, '');

type Found = {
  key: string; page?: TracePage;
  problem: Problem | null; /** It is asked again by itself. */ waiting: boolean;
  asking: boolean; further: boolean;
};
/** After how long an answer with a partial trace is read again. Then no more: some are partial for good. */
export const PARTIAL = [15_000, 30_000, 60_000];

/** An app without traces is asked this seldom. */
const NONE = 300_000;

/** The requests that answer `q`; null: nothing is asked. What was found before stays while another question is asked
 *  (`current` is not set). With `every`, the first page is read again that often, until someone goes on under it. */
export function useTraces(app: string, q: TracesQuery | null, every?: number) {
  const { api, ui } = useApps();
  const key = JSON.stringify([app, q]);
  const [s, setS] = useState<Found>({ key, problem: null, waiting: false, asking: true, further: false });
  const reads = useRef<AbortController>(null);
  const first = useRef(true);   // only the first page is read again
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (!q) { setS({ key, problem: null, waiting: false, asking: true, further: false }); return; }
    const mine = (reads.current = new AbortController()), { signal } = mine;
    first.current = true;
    const read = async (f: TracesQuery['filter'], now: number) => tracePage(await readPatiently(api, tracesPath(app, f, { span: q.span, range: q.range, now }), signal, (problem, n) => {
      // An organization has two searches at a time, and one that was just left can still be running.
      if (n > 2 && first.current) setS((v) => ({ key, page: v.key === key ? v.page : undefined, problem, waiting: true, asking: false, further: false }));
    })) ?? undefined;
    (async () => {
      try {
        for (let n = 0; ; n++) {
          const now = Date.now();
          let page = await read(q.filter, now);
          // How long a partial one takes is not known, so the slowest are without them.
          if (page && !page.traces.length && q.filter.sort === 'slow' && !tracesFiltered(q.filter)) page = await read({ ...q.filter, sort: 'new' }, now);
          if (signal.aborted || !first.current) return;
          setS({ key, page, problem: null, waiting: false, asking: false, further: false });
          const arriving = page?.traces.some((t) => t.partial && t.t > Date.now() - ARRIVING) && PARTIAL[n];
          const usual = every && page && (page.traces.length ? Math.max(60_000, every) : page.sends ? NONE : null);
          if (!arriving && !usual) return;
          await pause(arriving || usual || 0, signal);
          if (!first.current) return;
        }
      } catch (e) {
        if (!signal.aborted && first.current) setS((v) => ({ key, page: v.key === key ? v.page : undefined, problem: problemOf(e), waiting: false, asking: false, further: false }));
      }
    })();
    setS((v) => ({ ...v, asking: true, further: false }));
    return () => mine.abort();
  }, [key, turn]);
  const more = async () => {
    if (!q || !s.page?.older || s.further || s.key !== key) return;
    const { signal } = reads.current!;
    first.current = false;
    setS((v) => ({ ...v, further: true }));
    try {
      const next = tracePage(await readPatiently(api, tracesPath(app, q.filter, { cursor: s.page.older }), signal));
      if (!signal.aborted) setS((v) => ({ ...v, page: v.page && withMoreTraces(v.page, next), further: false }));
    } catch (e) {
      if (signal.aborted) return;
      setS((v) => ({ ...v, further: false }));
      ui.toast.error(`Could not show more requests: ${errText(e)}`);
    }
  };
  return { ...s, current: s.key === key, asking: s.asking || s.key !== key, more, refresh: () => setTurn((n) => n + 1) };
}
export type Traced = ReturnType<typeof useTraces>;
