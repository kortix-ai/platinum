'use client';

// An app's saved log lines, newest first: search them, read further back, open one to see where it came from, and
// download what matches. A read that fails leaves what is shown, says so, and asks again.

import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowsIn, ArrowsOut, CopySimple, DownloadSimple, MagnifyingGlass, Pause, Play, Terminal, X } from '@phosphor-icons/react';
import { Button, Segmented } from '@/components/ui/button';
import { Alert } from '@/components/ui/feedback';
import { NativeSelect } from '@/components/ui/field';
import {
  barSpan, cappedAt, countsPath, DOWNLOAD, filtered, fmtAt, fmtBytes, fmtSpan, holds, linesIn, logCounts, logPage, logText, mayBeLow, newLines, nextIn, NO_FILTER, problemOf, rangeBackTo, RANGES, readBack, readSaved, rowOf, searchPath, vmName, vmRuns, withAgain, withNewer, withOlder, withWaiting, type LogBar, type LogCounts, type LogFilter, type LogLine, type LogPage, type Problem, type Range, type Span,
} from '@/lib/appObserve';
import { appsHref, errText, isAsleep, type App } from '@/lib/apps';
import { LinkButton, useApps } from './parts';
import { useSaved } from './use-saved';

/* ── the search ───────────────────────────────────────────────────────────── */

type Found = { key: string; /** counts the searches answered */ n: number; /** what its lines are of, whatever their level, and up to when */ about: string; at: number; /** that goes on */ on: boolean; page?: LogPage; fresh: LogLine[]; /** following fell too far behind, and went on from now */ skipped: boolean; problem: Problem | null; asking: boolean; further: boolean };
export type LogSearch = Omit<Found, 'key' | 'n' | 'about' | 'at' | 'on'> & { /** the time its lines are of; null: up to now */ during: [from: number, to: number | null]; more: () => void; take: () => void; retry: () => void };

/** Asked for by hand, a read that meets a busy API waits for it this many times. */
const TRIES = 5;
/** After this long the last hour is another one. */
const AGED_MS = 60_000;
/** A line can be printed this long after a search was asked for, and still be in its answer. */
const READ_MS = 10_000;
/** How often a followed log is asked for more; while there is more at once, the shorter one. */
const LIVE_MS = 2000, MORE_MS = 250;
/** How often a time that is not over yet is read again, until it is. */
const END_MS = 15_000;

/** The newest lines that match, and more of them on request. While another search is on its way, the last one's lines
 *  stay (`asking`); should it fail they go, for they answer another question. With `live`, what comes in after them waits
 *  in `fresh` until it is taken up. */
export function useLogSearch(app: string, filter: LogFilter, range: Range, span: Span | null, live = false): LogSearch {
  const { api, ui } = useApps();
  const key = JSON.stringify([app, filter, range, span]), about = JSON.stringify([app, { ...filter, level: '' }, range, span]);
  const [s, setS] = useState<Found>({ key, n: 0, about, at: 0, on: false, fresh: [], skipped: false, problem: null, asking: true, further: false });
  const [again, setAgain] = useState(0);
  const reads = useRef<AbortController>(null), failures = useRef(0), renewed = useRef(false);
  /** someone reads further back */
  const reading = useRef<object>(null), shown = useRef(0);
  shown.current = s.fresh.length + (s.page?.lines.length ?? 0);
  // Another level is looked for in the same time, so that the counts, which are of every level, stay.
  const opened = useMemo(() => (s.about === about && Date.now() - s.at < AGED_MS ? s.at : Date.now()), [key]), began = useRef('');
  useEffect(() => {
    // A new question ends the reads of the last one, so that they do not take its place at the API.
    const mine = (reads.current = new AbortController()), { signal } = mine;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async (now: number) => {
      if (document.hidden) { timer = setTimeout(() => ask(Date.now()), 1000); return; }
      try {
        const from = span ? span[0] : now - RANGES[range];
        const page = { ...logPage(await readSaved(api, searchPath(app, filter, { span, range, now }), signal)), from };
        if (signal.aborted) return;
        failures.current = 0;
        setS((v) => ({ key, n: v.n + 1, about, at: now, on: live, page, fresh: [], skipped: v.key === key && v.skipped, problem: null, asking: false, further: false }));
      } catch (e) {
        if (signal.aborted) return;
        const problem = problemOf(e), wait = nextIn(problem, ++failures.current);
        setS((v) => ({ ...v, key, page: v.key === key ? v.page : undefined, problem, asking: false, further: false }));
        if (wait != null) timer = setTimeout(() => ask(Date.now()), wait);
      }
    };
    setS((v) => ({ ...v, asking: true, further: false }));
    ask(began.current === key ? Date.now() : opened);
    began.current = key;
    return () => { mine.abort(); clearTimeout(timer); };
  }, [key, again]);

  const was = useRef(live), ready = s.key === key && !s.asking, tail = s.page?.tail;
  // Lines that came in before it was turned on are part of the search: so it starts with a new one.
  useEffect(() => { if (live && !was.current) { setS((v) => ({ ...v, skipped: false })); setAgain((n) => n + 1); } was.current = live; }, [live]);
  useEffect(() => {
    if (!live || !ready || !tail) return;
    const mine = new AbortController(), { signal } = mine;
    let at = tail, timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      if (document.hidden) { timer = setTimeout(ask, 1000); return; }
      const now = Date.now();
      let wait = LIVE_MS;
      try {
        const r = await readSaved(api, searchPath(app, filter, { tail: at }), signal);
        if (signal.aborted) return;
        failures.current = 0; renewed.current = false;
        // A new search in place of a hole in the log: what was skipped is then further back, where it can be read.
        if (r?.skipped) { setS((v) => ({ ...v, skipped: true })); setAgain((n) => n + 1); return; }
        at = r?.tail || at;
        if (r?.more) wait = MORE_MS;
        // Who reads one line for long misses some as well: what no longer fits is further back, and is said the same way.
        setS((v) => { const { fresh, over } = withWaiting(v.fresh, newLines(r, [...v.fresh, ...(v.page?.lines ?? [])])); return { ...v, at: now, problem: null, fresh, skipped: v.skipped || over }; });
      } catch (e) {
        if (signal.aborted) return;
        const problem = problemOf(e);
        // The API does not take that place any more: a new search gives another, and one is enough to know.
        if (problem.kind === 'failed' && (e as any)?.status === 400 && !renewed.current) { renewed.current = true; setAgain((n) => n + 1); return; }
        const later = nextIn(problem, ++failures.current);
        setS((v) => ({ ...v, problem }));
        if (later == null) return;
        wait = later;
      }
      timer = setTimeout(ask, wait);
    };
    timer = setTimeout(ask, LIVE_MS);
    return () => { mine.abort(); clearTimeout(timer); };
  }, [live, ready, s.n]);

  // A release that has just ended is still printing: its last lines come in after its log was read.
  const until = span?.[1] ?? 0;
  useEffect(() => {
    if (live || !ready || until <= s.at) return;
    const mine = new AbortController(), { signal } = mine;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      if (document.hidden || reading.current) { timer = setTimeout(ask, 1000); return; }
      const now = Date.now();
      let wait: number | null = now < until ? END_MS : null;
      try {
        // As far back as the page goes, and some more, for a line can come late.
        const next = logPage(await readSaved(api, searchPath(app, filter, { span, range, now, limit: Math.min(1000, shown.current + 200) }), signal));
        if (signal.aborted) return;
        failures.current = 0;
        // Someone reads further back from where this answer would move it.
        if (reading.current) { timer = setTimeout(ask, 1000); return; }
        setS((v) => { if (!v.page) return v; const { over, ...is } = withAgain(v.page, v.fresh, next); return { ...v, ...is, at: now, problem: null, skipped: v.skipped || over }; });
      } catch (e) {
        if (signal.aborted) return;
        const problem = problemOf(e);
        setS((v) => ({ ...v, problem }));
        wait = nextIn(problem, ++failures.current);
      }
      if (wait != null) timer = setTimeout(ask, wait);
    };
    timer = setTimeout(ask, END_MS);
    return () => { mine.abort(); clearTimeout(timer); };
  }, [live, ready, s.n, until]);
  const take = () => setS((v) => (v.page && v.fresh.length ? { ...v, page: withNewer(v.page, v.fresh), fresh: [] } : v));

  const more = async () => {
    if (!(s.page?.older || s.page?.cutAt) || s.further || s.key !== key) return;
    const { signal } = reads.current!, me = (reading.current = {}), { cutAt, older } = s.page, have = holds(s.page.lines);
    setS((v) => ({ ...v, further: true }));
    try {
      let next = logPage(await readSaved(api, searchPath(app, filter, cutAt ? { span: [s.page.from!, cutAt], range, now: 0 } : { cursor: older! }), signal, TRIES));
      // It can go on above the last line shown, where some may have come late. Nothing new there: on to what is below.
      while (next.older && next.lines.length && next.lines.every(have.has)) next = logPage(await readSaved(api, searchPath(app, filter, { cursor: next.older, limit: 1000 }), signal, TRIES));
      if (!signal.aborted) setS((v) => ({ ...v, page: v.page && (v.page.cutAt === cutAt && v.page.older === older ? withOlder(v.page, next) : v.page), further: false }));
    } catch (e) {
      if (signal.aborted) return;
      setS((v) => ({ ...v, further: false }));
      ui.toast.error(`Could not look further back: ${errText(e)}`);
    } finally { if (reading.current === me) reading.current = null; }
  };
  const page = s.key === key ? s.page : undefined, from = page?.from ?? (span ? span[0] : opened - RANGES[range]);
  // This clock can be behind the one its lines were stamped with. Some seconds are the time it took to read them.
  const newest = page?.lines[0]?.t ?? 0, to = !page ? opened : newest > s.at + READ_MS ? newest : s.at;
  return { during: [from, live && (!page || s.on) ? null : span ? Math.min(span[1], to) : to], page: s.page, fresh: s.fresh, take, skipped: s.skipped && s.key === key, problem: s.problem, asking: s.asking || s.key !== key, further: s.further, more, retry: () => setAgain((n) => n + 1) };
}

/** How many lines match, by level, over the time the lines are of: when that moves, they are counted anew. No count is
 *  no reason to hold back the lines: they are asked for apart, and where there is none the page goes without. */
function useLogCounts(app: string, filter: LogFilter, range: Range, span: Span | null, [from, to]: LogSearch['during']) {
  const asked = useRef({ from, to, during: [from, from] as Span, at: 0 });
  const { data: counts, asking, problem, reload } = useSaved(JSON.stringify(['counts', app, { ...filter, level: '' }, range, span]), () => {
    const at = Date.now(), during: Span = [Math.max(from, at - RANGES['30d']), to ?? at];
    asked.current = { from, to, during, at };
    return countsPath(app, filter, during[0], to);
  }, (r) => ({ ...logCounts(r, asked.current.during), at: asked.current.at }), () => (to == null ? 10_000 : null));
  useEffect(() => { if (asked.current.from !== from || asked.current.to !== to) reload(); }, [from, to, reload]);
  return { counts, counting: asking, /** they could not be read again: they are of `at` */ stale: !!problem && !!counts };
}

/* ── the list ─────────────────────────────────────────────────────────────── */

export function ObserveLogs({ app, only, noted, title, filter, settled, onFilter, range, span, picked, onSpan, search, live, onLive, onRange, onAround, onVmLog }: {
  app: App; /** by itself on the page */ only?: boolean; /** the charts beside it say that counts before this may be too low */ noted?: number | null; /** in place of the heading, where the log is one release's */ title?: ReactNode; filter: LogFilter; /** what is searched for: the filter once the typing stops */ settled: LogFilter; onFilter: (f: LogFilter) => void;
  range: Range; span: Span | null; /** the time was chosen by hand */ picked: boolean; onSpan: (s: Span) => void; search: LogSearch; live: boolean; onLive: (on: boolean) => void;
  onRange: (r: Range) => void; onAround: (l: LogLine) => void; onVmLog?: () => void;
}) {
  const { api, ui } = useApps();
  const [open, setOpen] = useState('');
  const [saving, setSaving] = useState(false);
  const { page, problem, asking, fresh, take } = search;
  const { counts, counting, stale } = useLogCounts(app.id, settled, range, span, search.during);
  const [tip, setTip] = useState('');
  // Whether a search by text is counted goes by the app, so while the next one is asked it is what the last one was.
  const text = settled.q.trim(), said = useRef<string | null>(null);
  if (counts && text) said.current = counts.none;
  const none = counts ? counts.none : text ? said.current : null;
  const matching = counts && !stale && !none ? linesIn(counts.bars, filter.level) : null;
  const box = useRef<HTMLDivElement>(null);
  // Who reads further down, or has a line open, keeps it where it is: the new lines wait.
  const catchUp = () => { if (fresh.length && !open && (box.current?.scrollTop ?? 0) < 8) take(); };
  useEffect(catchUp, [fresh, open]);
  const [from, to] = search.during;
  // Who comes back to it later finds the last hour as it is now, unless they are still at a line of the one before.
  useEffect(() => {
    const back = () => { if (!document.hidden && !span && to != null && Date.now() - to > AGED_MS && !open && (box.current?.scrollTop ?? 0) < 8) search.retry(); };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  });
  const now = Date.now(), lines = page?.lines ?? [], leftOut = (page?.capped ?? []).reduce((n, c) => n + c.bytes, 0);
  // It looked past the last line it found, and ran out of time before the range ended.
  const lookedTo = page?.searchedTo != null && !page.cutAt && lines.length > 0 && page.searchedTo < lines[lines.length - 1].t - 1000 ? page.searchedTo : null;
  const set = (f: Partial<LogFilter>) => { setOpen(''); onFilter({ ...filter, ...f }); };

  // Every VM that was seen here stays to pick, whatever the filter leaves of them.
  const seen = useRef(new Map<string, number | null>()).current;
  for (const v of [...(counts?.vms ?? []), ...lines.map((l) => ({ id: l.vm, release: l.release }))]) if (v.id) seen.set(v.id, v.release ?? seen.get(v.id) ?? null);
  const running = (app.vms ?? []).map((v) => v.id).filter((v) => !title || seen.has(v)), retired = [...seen.keys()].filter((v) => !running.includes(v)).slice(0, 50);
  const vmOption = (v: string) => <option key={v} value={v}>{vmName(v)}{seen.get(v) != null && ` (#${seen.get(v)})`}</option>;
  const up = !!app.currentDeploymentId && app.state !== 'stopped' && !isAsleep(app);

  const saves = useRef<AbortController>(null);
  useEffect(() => () => saves.current?.abort(), []);
  const download = async () => {
    setSaving(true);
    try {
      const { signal } = (saves.current = new AbortController()), during = { span, range, now: Date.now() };
      const all = await readBack(async (cursor, limit) => logPage(await readSaved(api, searchPath(app.id, filter, cursor ? { cursor, limit } : { ...during, limit }), signal, TRIES)));
      const url = URL.createObjectURL(new Blob([logText(all.lines)], { type: 'text/plain' }));
      Object.assign(document.createElement('a'), { href: url, download: `${app.slug}.log` }).click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      if (all.cut) ui.toast.info(`There are more lines than a file holds: it has the newest ${all.lines.length.toLocaleString()}${all.cut === 'bytes' ? `, ${fmtBytes(DOWNLOAD.bytes)}` : ''}.`);
    } catch (e) { if (!saves.current?.signal.aborted) ui.toast.error(`Could not download the logs: ${errText(e)}`); }
    setSaving(false);
  };
  const copy = async (l: LogLine) => {
    try { await navigator.clipboard.writeText(l.text); ui.toast.success('Line copied'); } catch { ui.toast.error('Could not copy the line. Select it and copy it yourself.'); }
  };

  return (
    <section>
      <div className="ap-hrow">{title ?? <h2 className="ap-h">Logs</h2>}<div className="flex items-center gap-1">
        {up && onVmLog && <Button variant="ghost" size="sm" onClick={onVmLog}><Terminal aria-hidden />The VM’s own log</Button>}
        {page?.tail && <Button variant="ghost" size="sm" aria-pressed={live} title="Show new lines as they come in" onClick={() => onLive(!live)}>{live ? <Pause aria-hidden /> : <Play aria-hidden />}{live ? 'Pause' : 'Live'}</Button>}
        {!title && <LinkButton variant="ghost" size="sm" href={appsHref({ page: 'app', id: app.id, tab: only ? 'observability' : 'logs' })} aria-label={only ? 'Show the charts too' : 'Show only the logs'} title={only ? 'Show the charts too' : 'Show only the logs'}>{only ? <ArrowsIn aria-hidden /> : <ArrowsOut aria-hidden />}</LinkButton>}
        <Button icon variant="ghost" aria-label="Download these logs" title="Download these logs" loading={saving} disabled={!lines.length} onClick={download}><DownloadSimple aria-hidden /></Button>
      </div></div>
      {problem?.kind === 'down' ? <Alert className="mb-3" variant="warning" title="Saved logs are not available right now" actions={<Button size="sm" onClick={search.retry}>Try again</Button>}>Trying again…</Alert>
        : problem?.kind === 'failed' ? <Alert className="mb-3" variant="warning" title="The saved logs could not be loaded" actions={<Button size="sm" onClick={search.retry}>Try again</Button>}>{problem.says}</Alert>
        : !!page?.capped.length && <Alert className="mb-3" variant="warning" title={`Only part of the log is kept ${cappedAt(page.capped, now)}`}>{leftOut > 0 && `${fmtBytes(leftOut)} left out.`}</Alert>}
      <div className="ap-log">
        <div className="ap-log-bar ob-log-bar">
          <div className="ap-log-find">
            <MagnifyingGlass size={14} aria-hidden />
            <input value={filter.q} maxLength={256} placeholder="Search logs, VM or trace" aria-label="Search logs" spellCheck={false} autoComplete="off" onChange={(e) => set({ q: e.target.value })}
              onKeyDown={(e) => { if (e.key === 'Escape' && filter.q) { e.stopPropagation(); set({ q: '' }); } }} />
            {filter.q && <button type="button" aria-label="Clear search" onClick={() => set({ q: '' })}><X size={14} aria-hidden /></button>}
          </div>
          {filter.trace && <span className="ob-chip"><code>trace {filter.trace.slice(0, 8)}</code><button type="button" aria-label="Show every trace" onClick={() => set({ trace: '' })}><X size={14} aria-hidden /></button></span>}
          <Segmented name="observe-level" label="Log level" value={filter.level || 'all'} onChange={(v) => set({ level: v === 'all' ? '' : (v as LogFilter['level']) })}
            options={[{ value: 'all', label: 'All' }, { value: 'warn', label: 'Warnings' }, { value: 'error', label: 'Errors' }]} />
          {(running.length > 1 || retired.length > 0) && (
            <NativeSelect className="ob-vm" aria-label="VM" value={filter.vm} onChange={(e) => set({ vm: e.target.value })}>
              <option value="">All VMs</option>
              {running.length > 0 && <optgroup label="Running">{running.map(vmOption)}</optgroup>}
              {retired.length > 0 && <optgroup label="Retired">{retired.map(vmOption)}</optgroup>}
            </NativeSelect>
          )}
        </div>
        {page && none && <p className="ob-uncounted">{none}</p>}
        {page && !none && (counting || (!!counts && (linesIn(counts.bars, '') > 0 || counts.bars.some((b) => b.part)))) && <Bars counts={counts} counting={counting} stale={stale} now={now} onTip={setTip} onPick={(b) => { setTip(''); setOpen(''); onSpan(barSpan(counts!, b)); }} />}
        {(page || !['down', 'failed'].includes(problem?.kind ?? '')) && <div className="ob-count tabular-nums" role="status">
          <span>{problem && !['down', 'failed'].includes(problem.kind) && page ? problem.says : tip || (asking ? 'Searching…' : !page || (!lines.length && (page.older || none) && !matching) ? '' : matching == null && lines.length > 0 && (page.older || page.cutAt) ? `Newest ${count(lines.length)}` : `${count(Math.max(lines.length, matching ?? 0))}${lines.length > 1 ? ', newest first' : ''}`)}</span>
          {counts?.unsure != null && counts.unsure > (noted ?? 0) + 60_000 && <span>{mayBeLow(counts.unsure, now)}</span>}
          {title && span && !picked && span[1] > now && <span>This release has ended. Its last lines may still come in.</span>}
          {stale && !none && <span>Counted at {fmtAt(counts!.at, now)}</span>}
          {search.skipped && <span className="ob-skipped">Fell behind and skipped to now. The lines between are further back.</span>}
          {fresh.length > 0 && <button type="button" className="ap-link" onClick={() => { setOpen(''); box.current?.scrollTo(0, 0); take(); }}>{fresh.length.toLocaleString()} new</button>}
          {page?.keptSince != null && page.keptSince > from && <span>Kept since {fmtAt(page.keptSince, now)}</span>}
        </div>}
        {(page || !['down', 'failed'].includes(problem?.kind ?? '')) && <div ref={box} className="ap-log-box ob-box" onScroll={catchUp} tabIndex={0} role="log" aria-live="off" aria-label="Saved logs" aria-busy={asking} data-empty={!lines.length || undefined} data-days={now - from > 20 * 3_600_000 || undefined}>
          {lines.map((l) => (
            <Line key={rowOf(l)} l={l} q={filter.q.trim().toLowerCase()} now={now} open={open === rowOf(l)} onToggle={setOpen}>
              {open === rowOf(l) && (
                <div className="ob-detail">
                  <dl>
                    <div><dt>Time</dt><dd className="tabular-nums">{fmtAt(l.t, 0, true)}.{String(l.t % 1000).padStart(3, '0')}</dd></div>
                    {l.vm && <div><dt>VM</dt><dd><code>{l.vm}</code> {vmRuns(app, l.vm) ? 'running' : 'retired'}</dd></div>}
                    {l.release != null && <div><dt>Release</dt><dd><Release app={app} n={l.release} /></dd></div>}
                    {l.trace && <div><dt>Trace</dt><dd><code>{l.trace}</code></dd></div>}
                  </dl>
                  <div className="flex flex-wrap gap-2">
                    {l.trace && <Button size="sm" onClick={() => set({ ...NO_FILTER, trace: l.trace! })}>Only this trace</Button>}
                    <Button size="sm" onClick={() => { setOpen(''); onAround(l); }}>30 seconds around it</Button>
                    <Button size="sm" onClick={() => copy(l)}><CopySimple aria-hidden />Copy</Button>
                  </div>
                </div>
              )}
            </Line>
          ))}
          {!lines.length && !asking && <Nothing {...{ app, release: !!title, filter, range, picked, search, from, now, onRange, onVmLog: up ? onVmLog : undefined }} onClear={() => set(NO_FILTER)} />}
          {lines.length > 0 && (page?.older || page?.cutAt) && (
            <Button size="sm" className="ob-more" loading={search.further} onClick={search.more}>
              {lookedTo != null ? `Search before ${fmtAt(lookedTo, now)}` : 'Show earlier lines'}
            </Button>
          )}
        </div>}
      </div>
    </section>
  );
}

const count = (n: number) => `${n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} M` : n.toLocaleString()} ${n === 1 ? 'line' : 'lines'}`;

/** The lines over time, by level. A bar says its time and counts, and picks that time. The arrow keys go along them. */
function Bars({ counts, counting, stale, now, onTip, onPick }: { counts?: LogCounts; counting: boolean; stale: boolean; now: number; onTip: (s: string) => void; onPick: (b: LogBar) => void }) {
  const [on, setOn] = useState(0);
  const bars = counts?.bars ?? [], most = Math.max(1, ...bars.map((b) => linesIn([b], '')));
  const says = (b: LogBar) => `${fmtSpan([b.t, b.t + counts!.step], now)}: ${count(linesIn([b], ''))}, ${b.warn} ${b.warn === 1 ? 'warning' : 'warnings'}, ${b.error} ${b.error === 1 ? 'error' : 'errors'}${b.part ? ', some lines were left out' : ''}`;
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const to = { ArrowLeft: on - 1, ArrowRight: on + 1, Home: 0, End: bars.length - 1 }[e.key], bar = to == null ? null : e.currentTarget.children[to];
    if (bar) { e.preventDefault(); (bar as HTMLElement).focus(); }
  };
  return (
    <div className="ob-bars" role="group" aria-label="Lines over time" aria-busy={counting} data-stale={stale || undefined} onKeyDown={key} onPointerLeave={() => onTip('')} onBlur={() => onTip('')}>
      {bars.map((b, i) => (
        <button key={b.t} type="button" data-part={b.part || undefined} tabIndex={i === Math.min(on, bars.length - 1) ? 0 : -1} aria-label={says(b)} onFocus={() => { setOn(i); onTip(says(b)); }} onPointerEnter={() => onTip(says(b))} onClick={() => onPick(b)}>
          {(['info', 'warn', 'error'] as const).map((l) => b[l] > 0 && <i key={l} data-level={l} style={{ height: `${(b[l] / most) * 100}%` }} />)}
        </button>
      ))}
    </div>
  );
}

function Release({ app, n }: { app: App; n: number }) {
  const d = app.deployments?.find((x) => x.seq === n);
  return d ? <a className="ap-link" href={appsHref({ page: 'deployment', id: app.id, deployment: d.id })}>#{n}</a> : <>#{n}</>;
}

/** Why there is no line to show, and the way to one. */
function Nothing({ app, release, filter, range, picked, search: { page, problem, further, more }, from, now, onRange, onClear, onVmLog }: {
  app: App; release: boolean; filter: LogFilter; range: Range; picked: boolean; search: LogSearch; from: number; now: number; onRange: (r: Range) => void; onClear: () => void; onVmLog?: () => void;
}) {
  const say = (text: string, ...acts: ReactNode[]) => <div className="ob-none"><p>{text}</p>{acts.some(Boolean) && <div className="flex justify-center gap-2">{acts}</div>}</div>;
  const vm = onVmLog && <Button key="vm" size="sm" onClick={onVmLog}><Terminal aria-hidden />The VM’s own log</Button>;
  if (!page) return say(problem?.says ?? '');
  if (page.older) return say(page.searchedTo == null ? 'Nothing yet.' : `Nothing back to ${fmtAt(page.searchedTo, now)}.`, <Button key="more" size="sm" loading={further} onClick={more}>Keep searching</Button>);
  // A release's log is asked for over all of its time already, but for a time picked in it.
  const all = rangeBackTo(page.keptSince, now), wider = (picked || (!release && RANGES[all] > RANGES[range])) && <Button key="all" size="sm" onClick={() => onRange(all)}>Search everything kept</Button>;
  if (filtered(filter)) return say('No lines match.', <Button key="clear" size="sm" onClick={onClear}>Clear filters</Button>, wider);
  if (release) return say('Nothing is kept that this release printed.');
  return app.createdAt && Date.parse(app.createdAt) < from ? say('No output in this time.', wider) : say('No output yet.', vm);
}

const Line = memo(function Line({ l, q, now, open, onToggle, children }: { l: LogLine; q: string; now: number; open: boolean; onToggle: (row: string) => void; children: ReactNode }) {
  // The whole row opens it, except to who is selecting its text; the time is the button that says so.
  const press = () => { if (!window.getSelection()?.toString()) onToggle(open ? '' : rowOf(l)); };
  return (
    <>
      <div className="ob-line" data-level={l.level} data-platform={l.platform || undefined} data-open={open || undefined} onClick={press}>
        <button type="button" className="tabular-nums" aria-expanded={open} onClick={(e) => { e.stopPropagation(); onToggle(open ? '' : rowOf(l)); }}>{fmtAt(l.t, now, true)}</button>
        <span className="ob-level">{l.level}</span>
        <span className="ob-line-vm" title={l.vm}>{l.vm ? vmName(l.vm) : ''}</span>
        <span className="ob-text">{marked(l.text, q)}{l.cut > 0 && <small> … {fmtBytes(l.cut)} cut</small>}</span>
      </div>
      {children}
    </>
  );
}, (a, b) => a.l === b.l && a.q === b.q && !a.open && !b.open);

function marked(text: string, q: string): ReactNode {
  if (!q) return text;
  const parts: ReactNode[] = [], low = text.toLowerCase();
  let at = 0;
  for (let i = low.indexOf(q); i >= 0; i = low.indexOf(q, i + q.length)) { parts.push(text.slice(at, i), <mark key={i}>{text.slice(i, i + q.length)}</mark>); at = i + q.length; }
  return [...parts, text.slice(at)];
}
