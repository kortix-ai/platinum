'use client';

// The requests an app sent traces of, in the time picked on the Observability page. A control plane that knows no
// traces shows nothing here. An app that never sent one is told how to.

import { useEffect, useRef, useState } from 'react';
import { Button, Segmented } from '@/components/ui/button';
import { CodeTabs, type CodeTab } from '@/components/ui/code-tabs';
import { Status } from '@/components/ui/feedback';
import { NativeSelect } from '@/components/ui/field';
import { fmtAt, fmtSpan, problemOf, rangeBackTo, RANGES, readSaved, vmName, type Problem, type Range, type Span } from '@/lib/appObserve';
import { ANY_TRACE, ARRIVING, fmtTook, SLOW_MS, tracePage, tracesFiltered, tracesPath, withMoreTraces, type Trace, type TraceFilter, type TracePage } from '@/lib/appTraces';
import { errText, type App } from '@/lib/apps';
import type { Dot } from './chart';
import { EVERY } from './observe-charts';
import { useApps } from './parts';
import { useSaved } from './use-saved';
import './traces.css';

type Found = { key: string; page?: TracePage; problem: Problem | null; asking: boolean; further: boolean; /** With nothing found: is any trace kept at all? */ ever?: boolean };

function useTraces(app: string, filter: TraceFilter, range: Range, span: Span | null) {
  const { api, ui } = useApps();
  const key = JSON.stringify([app, filter, range, span]);
  const [s, setS] = useState<Found>({ key, problem: null, asking: true, further: false });
  const reads = useRef<AbortController>(null);
  const first = useRef(true);   // only the first page is asked for again
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    const mine = (reads.current = new AbortController()), { signal } = mine;
    let timer: ReturnType<typeof setTimeout> | undefined, busy = 0;
    first.current = true;
    const ask = async () => {
      if (document.hidden) { timer = setTimeout(ask, 1000); return; }
      try {
        const during = { span, range, now: Date.now() };
        let page = tracePage(await readSaved(api, tracesPath(app, filter, during), signal)) ?? undefined;
        // How long a partial one takes is not known, so the slowest are without them.
        if (page && !page.traces.length && filter.sort === 'slow' && filter.show !== 'slow' && !filter.route) page = tracePage(await readSaved(api, tracesPath(app, { ...filter, sort: 'new' }, during), signal)) ?? undefined;
        // Nothing in this time, or nothing ever? Only the second is told how to begin.
        const ever = page && !page.traces.length && !tracesFiltered(filter)
          ? !!tracePage(await readSaved(api, tracesPath(app, { ...ANY_TRACE, sort: 'new' }, { span: null, range: '30d', now: Date.now() }, 1), signal))?.traces.length : undefined;
        if (signal.aborted || !first.current) return;
        setS({ key, page, problem: null, asking: false, further: false, ever });
        if (page?.traces.some((t) => t.partial && t.t > Date.now() - ARRIVING)) timer = setTimeout(ask, 15_000);
      } catch (e) {
        if (signal.aborted || !first.current) return;
        const problem = problemOf(e);
        // An organization has two searches at a time, and one that was just left can still be running.
        if (problem.kind === 'busy' && ++busy < 3) { timer = setTimeout(ask, problem.again!); return; }
        setS((v) => ({ key, page: v.key === key ? v.page : undefined, problem, asking: false, further: false }));
        if (problem.again != null) timer = setTimeout(ask, problem.again);
      }
    };
    setS((v) => ({ ...v, asking: true, further: false }));
    ask();
    return () => { mine.abort(); clearTimeout(timer); };
  }, [key, turn]);
  const more = async () => {
    if (!s.page?.older || s.further || s.key !== key) return;
    const { signal } = reads.current!;
    first.current = false;
    setS((v) => ({ ...v, further: true }));
    try {
      const next = tracePage(await readSaved(api, tracesPath(app, filter, { cursor: s.page.older }), signal, 5));
      if (!signal.aborted) setS((v) => ({ ...v, page: v.page && withMoreTraces(v.page, next), further: false }));
    } catch (e) {
      if (signal.aborted) return;
      setS((v) => ({ ...v, further: false }));
      ui.toast.error(`Could not show more requests: ${errText(e)}`);
    }
  };
  return { ...s, asking: s.asking || s.key !== key, more, retry: () => setTurn((n) => n + 1) };
}

/** The slowest requests of a range, for the latency chart; the list has them too, under `Over 1 s`. None is no fault: the
 *  list says what is wrong. An app without any is asked seldom. */
export function useSlow(app: string, range: Range, vm: string, on: boolean, onOpen: (t: Trace) => void): Dot[] {
  const { data } = useSaved(JSON.stringify(['slow', app, range, vm]), on ? () => tracesPath(app, { ...ANY_TRACE, show: 'slow', vm }, { span: null, range, now: Date.now() }, 50) : null,
    (raw) => tracePage(raw)?.traces, (d) => d ? (d.length ? EVERY[range] : 300_000) : null);
  // The slowest is the last: on top.
  return (data ?? []).flatMap((t) => (t.ms == null ? [] : [{ key: t.key, t: t.t, v: t.ms, label: `${t.title || 'Unknown request'}, ${fmtTook(t.ms)} at ${fmtAt(t.t, Date.now(), true)}`, onOpen: () => onOpen(t) }])).reverse();
}

export function Traces({ app, range, span, vm, onRange, onOpen }: { app: App; range: Range; span: Span | null; vm: string; onRange: (r: Range) => void; onOpen: (t: Trace) => void }) {
  const [filter, setFilter] = useState<TraceFilter>(ANY_TRACE), asked = { ...filter, vm };
  const { page, problem, asking, further, ever, more, retry } = useTraces(app.id, asked, range, span);
  const set = (f: Partial<TraceFilter>) => setFilter({ ...filter, ...f });
  if (!page && (asking ? !tracesFiltered(filter) : !problem || problem.kind === 'off')) return null;

  const now = Date.now(), from = span ? span[0] : now - RANGES[range], traces = page?.traces ?? [], longest = Math.max(1, ...traces.map((t) => t.ms ?? 0));
  if (ever === false) return <section className="tr"><div className="ap-hrow"><h2 className="ap-h">Requests</h2></div><Setup port={app.port} /></section>;
  const routes = [...new Set([...(page?.routes ?? []), filter.route])].filter(Boolean).sort();
  const all = rangeBackTo(page?.keptSince ?? null, now);
  return (
    <section className="tr">
      <div className="ap-hrow tr-head"><h2 className="ap-h">Requests</h2>
        <div className="tr-tools">
          <Segmented name="traces-show" label="Show requests" value={filter.show} onChange={(v) => set({ show: v as TraceFilter['show'] })}
            options={[{ value: 'all', label: 'All' }, { value: 'slow', label: `Over ${SLOW_MS / 1000} s` }, { value: 'errors', label: 'Errors' }]} />
          {routes.length > 0 && <NativeSelect aria-label="Route" value={filter.route} onChange={(e) => set({ route: e.target.value })}>
            <option value="">All routes</option>
            {routes.map((r) => <option key={r} value={r}>{r}</option>)}
          </NativeSelect>}
          <NativeSelect aria-label="Sort requests" value={filter.sort} onChange={(e) => set({ sort: e.target.value as TraceFilter['sort'] })}>
            <option value="slow">Slowest first</option>
            <option value="new">Newest first</option>
          </NativeSelect>
        </div>
      </div>
      {(problem || page?.capped || (page?.keptSince != null && page.keptSince > from && traces.length > 0)) && <p className="tr-note tabular-nums" role="status">
        {problem ? <span>{problem.again != null ? problem.says : <>The requests could not be loaded: {problem.says} <button type="button" className="ap-link hit-area-y-3" onClick={retry}>Try again</button></>}</span> : page?.capped && <span>Only some requests are kept {page.capped.until == null ? `since ${fmtAt(page.capped.since, now)}` : `from ${fmtSpan([page.capped.since, page.capped.until], now)}`}</span>}
        {page?.keptSince != null && page.keptSince > from && <span>Kept since {fmtAt(page.keptSince, now)}</span>}
      </p>}
      {traces.length > 0 && <ul className="ap-rows" aria-busy={asking} data-days={now - from > 20 * 3_600_000 || undefined}>
        {traces.map((t) => <Row key={t.key} t={t} now={now} longest={longest} onOpen={onOpen} />)}
      </ul>}
      {!traces.length && page && !asking && <div className="ob-none tr-none">
        <p>{tracesFiltered(filter) ? 'No requests match.' : 'No requests in this time.'}</p>
        {tracesFiltered(filter) ? <Button size="sm" onClick={() => set({ show: 'all', route: '' })}>Clear filters</Button>
          : (span || RANGES[all] > RANGES[range]) && <Button size="sm" onClick={() => onRange(all)}>Show everything kept</Button>}
      </div>}
      {traces.length > 0 && page?.older && <Button size="sm" className="tr-more" loading={further} onClick={more}>Show more</Button>}
    </section>
  );
}

function Row({ t, now, longest, onOpen }: { t: Trace; now: number; longest: number; onOpen: (t: Trace) => void }) {
  return (
    <li className="ap-row tr-row">
      <span className="tr-time tabular-nums">{fmtAt(t.t, now, true)}</span>
      <button type="button" className="tr-title ap-row-link" aria-haspopup="dialog" onClick={() => onOpen(t)}>{t.title || 'Unknown request'}</button>
      <span className="tr-status tabular-nums" data-bad={t.error || undefined}>{t.partial ? <Status>Partial</Status> : t.status ?? (t.error ? 'Failed' : '')}</span>
      <span className="tr-took tabular-nums">{t.ms != null && <><i data-slow={t.ms >= SLOW_MS || undefined} style={{ width: `${(t.ms / longest) * 60}%` }} aria-hidden />{fmtTook(t.ms)}</>}</span>
      <span className="tr-vm" title={t.vm}>{t.vm && vmName(t.vm)}</span>
    </li>
  );
}

/** How an app begins to send traces, with the SDK's own packages: where to send them is already set in its VM. */
function Setup({ port }: { port: number }) {
  const tabs: CodeTab[] = [
    { id: 'node', label: 'Node', lang: 'bash', code: 'npm install @opentelemetry/api @opentelemetry/auto-instrumentations-node\n\nnode --require @opentelemetry/auto-instrumentations-node/register server.js' },
    { id: 'python', label: 'Python', lang: 'bash', code: 'pip install opentelemetry-distro opentelemetry-exporter-otlp\nopentelemetry-bootstrap -a install\n\nopentelemetry-instrument python app.py' },
    // No Go grammar is loaded; this one colours it well enough.
    { id: 'go', label: 'Go', lang: 'typescript', code: `import (
  "go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
  "go.opentelemetry.io/otel"
  "go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
  sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

exp, err := otlptracehttp.New(ctx)
if err != nil {
  log.Fatal(err)
}
tp := sdktrace.NewTracerProvider(sdktrace.WithBatcher(exp))
defer tp.Shutdown(ctx)
otel.SetTracerProvider(tp)
http.ListenAndServe(":${port}", otelhttp.NewHandler(mux, "server"))` },
  ];
  return <><p className="tr-setup">Add OpenTelemetry and deploy to see each request, step by step.</p><CodeTabs tabs={tabs} label="Language" /></>;
}
