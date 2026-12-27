'use client';

// The requests an app sent traces of, in the time picked on the Observability page. A control plane that knows no
// traces shows nothing here. An app that never sent one is told how to, once it can.

import { useState } from 'react';
import { ArrowClockwise, CircleDashed } from '@phosphor-icons/react';
import { Button, Segmented } from '@/components/ui/button';
import { CodeTabs, type CodeTab } from '@/components/ui/code-tabs';
import { Skeleton, Status } from '@/components/ui/feedback';
import { NativeSelect } from '@/components/ui/field';
import { cappedAt, fmtAt, rangeBackTo, RANGES, vmName, type Range, type Span } from '@/lib/appObserve';
import { ANY_TRACE, fmtTook, INCOMPLETE, sampledAt, SLOW_MS, tracesFiltered, type Trace, type TraceFilter } from '@/lib/appTraces';
import type { App } from '@/lib/apps';
import type { Dot } from './chart';
import { gaveUp, useTraces, type Traced } from './use-traces';
import './traces.css';

/** Rows at first, and with each Show more. The first are few: the logs are under them. */
const ROWS = 10, MORE = 25;

/** Dots at most; the list goes on under Show more. */
const DOTS = 50;

/** The slow ones of the `slowest`, for the latency chart. Those of another app, time or VM are gone at once. */
export function slowDots({ page }: Traced, onOpen: (t: Trace) => void): Dot[] {
  const slow = page?.traces.filter((t) => t.ms != null && t.ms >= SLOW_MS).slice(0, DOTS) ?? [];
  // The slowest is the last: on top.
  return slow.map((t) => ({ key: t.key, t: t.t, v: t.ms!, label: `${fmtTook(t.ms!)}, ${t.title || 'Unknown request'}, ${fmtAt(t.t, Date.now(), true)}`, onOpen: () => onOpen(t) })).reverse();
}

/** `slowest` is what the list shows until it is asked for something else: the page has read it once, for the chart too. */
export function Traces({ app, slowest, range, span, vm, onRange, onOpen }: { app: App; slowest: Traced; range: Range; span: Span | null; vm: string; onRange: (r: Range) => void; onOpen: (t: Trace) => void }) {
  const [filter, setFilter] = useState<TraceFilter>(ANY_TRACE);
  const other = !!span || tracesFiltered(filter) || filter.sort !== ANY_TRACE.sort, asked = useTraces(app.id, other ? { filter: { ...filter, vm }, range, span } : null);
  const { key, page, problem, waiting, asking, further, more, refresh } = other ? asked : slowest;
  const [grown, setGrown] = useState({ key, rows: ROWS }), rows = grown.key === key ? grown.rows : ROWS;
  const set = (f: Partial<TraceFilter>) => setFilter({ ...filter, ...f });
  // The last answer, until the next is here: how long the list was, and the routes there are to pick from.
  const [last, setLast] = useState(page), known = page ?? last;
  if (page && page !== last) setLast(page);
  if (!page && (problem ? problem.kind === 'off' : !asking || !last)) return null;

  const now = Date.now(), from = span ? span[0] : now - RANGES[range], found = page?.traces ?? [], traces = found.slice(0, rows), longest = Math.max(1, ...traces.map((t) => t.ms ?? 0));
  const routes = [...new Set([...(known?.routes ?? []), filter.route])].filter(Boolean).sort();
  const all = rangeBackTo(page?.keptSince ?? null, now);
  const early = !!traces.length && page?.keptSince != null && page.keptSince > from;
  // Is all there can be in this time? Then none means that the app never sent one.
  const never = !!page && !span && !tracesFiltered(filter) && !vm && from <= Math.max(page.keptSince ?? 0, Date.parse(app.createdAt ?? '') || 0);
  const nothing = !!known && !known.sends && !known.traces.length && !tracesFiltered(filter);   // so nothing to pick from
  return (
    <section className="tr">
      <div className="ap-hrow tr-head"><h2 className="ap-h">Requests</h2>
        <div className="tr-tools">
          {!nothing && <><Segmented name="traces-show" label="Show requests" value={filter.show} onChange={(v) => set({ show: v as TraceFilter['show'] })}
            options={[{ value: 'all', label: 'All' }, { value: 'slow', label: `Over ${SLOW_MS / 1000} s` }, { value: 'errors', label: 'Errors' }]} />
          {routes.length > 0 && <NativeSelect aria-label="Route" value={filter.route} onChange={(e) => set({ route: e.target.value })}>
            <option value="">All routes</option>
            {routes.map((r) => <option key={r} value={r}>{r}</option>)}
          </NativeSelect>}
          <NativeSelect aria-label="Sort requests" value={filter.sort} onChange={(e) => set({ sort: e.target.value as TraceFilter['sort'] })}>
            <option value="slow">Slowest first</option>
            <option value="new">Newest first</option>
          </NativeSelect></>}
          <Button size="sm" icon aria-label="Refresh the requests" title="Refresh" onClick={refresh}><ArrowClockwise aria-hidden /></Button>
        </div>
      </div>
      {problem && <p className="tr-note" role="status">{waiting ? problem.says : <>The requests could not be loaded: {gaveUp(problem)} <button type="button" className="ap-link hit-area-y-3" onClick={refresh}>Try again</button></>}</p>}
      {!!page?.capped.length && <p className="tr-note ob-skipped tabular-nums">The daily limit was used up {cappedAt(page.capped, now)}. Requests of that time can be missing.</p>}
      {(!!page?.sampled.length || early) && <p className="tr-note tabular-nums">{page!.sampled.length > 0 && <span>{sampledAt(page!.sampled, now)}</span>}{early && <span>Kept since {fmtAt(page!.keptSince!, now)}</span>}</p>}
      {traces.length > 0 && <ul className="ap-rows" aria-busy={asking} data-days={now - from > 20 * 3_600_000 || undefined}>
        {traces.map((t) => <Row key={t.key} t={t} now={now} longest={longest} onOpen={onOpen} />)}
      </ul>}
      {!page && asking && !problem && <ul className="ap-rows" aria-busy aria-label="Loading the requests">{Array.from({ length: Math.min(ROWS, last?.traces.length || 1) }, (_, i) => <li key={i} className="ap-row tr-wait"><Skeleton height={12} width={`${64 - (i % 4) * 11}%`} /></li>)}</ul>}
      {!traces.length && page && !asking && (page.sends && never ? <Setup port={app.port} /> : <div className="ob-none tr-none">
        <p>{tracesFiltered(filter) ? 'No requests match.' : page.sends ? 'No requests in this time.' : 'No traces received.'}</p>
        {tracesFiltered(filter) ? <Button size="sm" onClick={() => set({ show: 'all', route: '' })}>Clear filters</Button>
          : page.sends && (span || RANGES[all] > RANGES[range]) && <Button size="sm" onClick={() => onRange(all)}>Show everything kept</Button>}
      </div>)}
      {(found.length > rows || (traces.length > 0 && page?.older)) && <Button size="sm" className="tr-more" loading={further} disabled={asking || waiting} onClick={() => { setGrown({ key, rows: rows + MORE }); if (rows + MORE > found.length) more(); }}>Show more</Button>}
    </section>
  );
}

function Row({ t, now, longest, onOpen }: { t: Trace; now: number; longest: number; onOpen: (t: Trace) => void }) {
  return (
    <li className="ap-row tr-row">
      <span className="tr-time tabular-nums">{fmtAt(t.t, now, true)}</span>
      <button type="button" className="tr-title ap-row-link" title={t.incomplete ? INCOMPLETE : undefined} aria-haspopup="dialog" onClick={() => onOpen(t)}><span>{t.title || 'Unknown request'}</span>{t.incomplete && <CircleDashed size={13} alt={INCOMPLETE} />}</button>
      <span className="tr-status tabular-nums" data-bad={t.error || undefined}>{t.partial ? <Status>Partial</Status> : t.status ?? (t.error ? 'Failed' : '')}</span>
      <span className="tr-took tabular-nums">{t.ms != null && <><i data-slow={t.ms >= SLOW_MS || undefined} style={{ width: `${(t.ms / longest) * 60}%` }} aria-hidden />{fmtTook(t.ms)}</>}</span>
      <span className="tr-vm" title={t.vm}>{t.vm && vmName(t.vm)}</span>
    </li>
  );
}

/** How an app begins to send traces, with the SDK's own packages. Only for one that `sends`: where to is set in its VM. */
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
